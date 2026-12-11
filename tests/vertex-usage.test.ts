import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { UsageLedger } from '../src/runtime/usage-ledger.js'
import { VertexUsageStore } from '../src/vertex/usage.js'

const model = 'gemini-3.7-flash'

describe('Vertex usage store', () => {
  it('does not open the ledger merely to construct the store or select a scope', () => {
    const ledger = new UsageLedger({ memoryOnly: true })
    const identity = vi.spyOn(ledger, 'identity')
    try {
      const store = new VertexUsageStore(Date.now, ledger)
      store.activate('old'); store.activate('new')
      expect(identity).not.toHaveBeenCalled()
      store.snapshot()
      store.finish(store.start(model))
      expect(identity).toHaveBeenCalledExactlyOnceWith('vertex', 'new')
    } finally { ledger.close() }
  })

  it('counts requests and tokens from usageMetadata, per model and in total', () => {
    const store = new VertexUsageStore(() => 0)
    store.activate('identity-a')
    const first = store.start(model)
    const second = store.start(model)
    // Host output includes thoughts, whereas pricing uses separate non-overlapping buckets.
    store.reportUsage(first, model, { inputTokens: 100, outputTokens: 25, cacheReadTokens: 10, reasoningTokens: 5, totalTokens: 143 })
    store.finish(first)
    store.finish(second)
    const expected = { requests: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 5, totalTokens: 143, reportedRequests: 1 }
    const snapshot = store.snapshot()
    expect(snapshot).toMatchObject({ storage: 'memory-only', today: expected, minute: expected })
    expect(snapshot.models).toEqual([{ model, today: expected, minute: expected }])
  })

  it('isolates in-flight receipts and errors across change-back while restoring daily totals', () => {
    const store = new VertexUsageStore(() => 0)
    store.activate('identity-a')
    const stale = store.start(model)
    store.activate('identity-b')
    store.reportUsage(stale, model, { inputTokens: 100, outputTokens: 20 })
    store.record429(stale, 'http', { retryAfterMs: 1000 })
    const snapshot = store.snapshot()
    expect(snapshot.today).toMatchObject({ requests: 0, inputTokens: 0, outputTokens: 0 })
    expect(snapshot.models).toHaveLength(0)
    expect(snapshot.last429).toBeUndefined()
    store.reportUsage(store.start(model), model, { inputTokens: 3, outputTokens: 2 })
    store.activate('identity-a')
    store.record429(stale, 'sse', { retryAfterMs: 1 })
    store.reportUsage(stale, model, { inputTokens: 8, outputTokens: 1 })
    expect(store.snapshot()).toMatchObject({ today: { requests: 1, reportedRequests: 0, totalTokens: 0 }, minute: { requests: 0 } })
    expect(store.snapshot().last429).toBeUndefined()
    store.activate('identity-b')
    expect(store.snapshot().today).toMatchObject({ requests: 1, reportedRequests: 1, totalTokens: 5 })
  })

  it('ignores repeated, mismatched, foreign and post-finish receipts without discarding known totals', () => {
    const store = new VertexUsageStore(() => 0)
    const other = new VertexUsageStore(() => 0)
    const attempt = store.start(model)
    const receipt = { inputTokens: 10, cacheReadTokens: 6, outputTokens: 5, reasoningTokens: 2 }
    store.reportUsage(attempt, 'another-model', receipt)
    other.reportUsage(attempt, model, receipt)
    other.finish(attempt)
    store.reportUsage(attempt, model, receipt)
    store.reportUsage(attempt, model, receipt)
    store.reportPartial(attempt, { totalTokenCount: 100 })
    const failed = store.start(model)
    store.finish(failed)
    store.reportUsage(failed, model, receipt)
    store.record429(failed, 'http', { quotaId: 'ignored' })
    store.finish(attempt)
    store.record429(attempt, 'sse', { quotaId: 'ignored' })
    expect(store.snapshot()).toMatchObject({ today: { requests: 2, reportedRequests: 1, inputTokens: 10, cacheReadTokens: 6,
      outputTokens: 3, reasoningTokens: 2, totalTokens: 21 } })
    expect(store.snapshot().last429).toBeUndefined()
    expect(other.snapshot().today.requests).toBe(0)
  })

  it('assigns delayed winter and summer receipts to dispatch day, not the new Pacific day', () => {
    for (const midnight of ['2026-11-28T08:00:00Z', '2026-07-28T07:00:00Z']) {
      let now = Date.parse(midnight) - 500
      const ledger = new UsageLedger({ memoryOnly: true, now: () => now })
      try {
        const store = new VertexUsageStore(() => now, ledger)
        store.activate('scope')
        const day = store.snapshot().pacificDay
        const first = store.start(model)
        now += 1000
        store.reportUsage(first, model, { inputTokens: 2, outputTokens: 3, reasoningTokens: 1, cacheReadTokens: 4 })
        store.finish(first)
        const snapshot = store.snapshot()
        expect(snapshot.pacificDay).not.toBe(day)
        const previous = { requests: 1, reportedRequests: 1, inputTokens: 2, outputTokens: 2, reasoningTokens: 1, cacheReadTokens: 4, totalTokens: 9 }
        expect(snapshot.today).toMatchObject({ requests: 0, reportedRequests: 0, totalTokens: 0 })
        expect(snapshot.minute).toEqual(previous)
        expect(snapshot.models[0]?.today).toEqual(snapshot.today)
        expect(ledger.readDay(ledger.identity('vertex', 'scope'), day)).toEqual([{ model, ...previous }])
        now += 60_000
        expect(store.snapshot().models).toEqual([])
      } finally { ledger.close() }
    }
  })

  it('reads the same local day across live instances and a reopen, but never restores minute or 429', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vertex-usage-'))
    const directory = join(root, 'ledger')
    if (process.platform === 'win32') vi.stubEnv('LOCALAPPDATA', root)
    const now = () => Date.parse('2026-11-29T12:34:00Z')
    const ledgers = new Set<UsageLedger>()
    const open = () => {
      const ledger = new UsageLedger({ directory, now }); ledgers.add(ledger)
      const store = new VertexUsageStore(now, ledger)
      store.activate('same-resolved-scope')
      return store
    }
    try {
      const a = open(), b = open()
      const first = a.start(model)
      a.record429(first, 'http', { quotaId: 'ONLY-LOCAL' })
      a.reportUsage(first, model, { inputTokens: 2, outputTokens: 3, cacheReadTokens: 4, reasoningTokens: 1 })
      a.finish(first)
      const second = b.start(model)
      b.reportPartial(second, { totalTokenCount: 7 })
      b.finish(second)
      const expected = { requests: 2, reportedRequests: 1, inputTokens: 2, outputTokens: 2, reasoningTokens: 1, cacheReadTokens: 4, totalTokens: 16 }
      for (const store of [a, b]) {
        expect(store.snapshot()).toMatchObject({ storage: 'persistent', today: expected, minute: { requests: 1 } })
      }
      expect(b.snapshot().last429).toBeUndefined()
      for (const ledger of ledgers) ledger.close()
      ledgers.clear()
      const reopened = open()
      expect(reopened.snapshot()).toMatchObject({ storage: 'persistent', today: expected, minute: { requests: 0 }, models: [{ model, today: expected }] })
      expect(reopened.snapshot().last429).toBeUndefined()
      reopened.activate('another-resolved-scope')
      expect(reopened.snapshot().today.requests).toBe(0)
      reopened.activate('same-resolved-scope')
      expect(reopened.snapshot().today).toEqual(expected)
    } finally {
      for (const ledger of ledgers) ledger.close()
      if (process.platform === 'win32') vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('marks unusable storage explicitly without losing this process’s dispatched request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vertex-storage-'))
    const file = join(directory, 'not-a-directory')
    try {
      await writeFile(file, '')
      const ledger = new UsageLedger({ directory: file })
      try {
        const store = new VertexUsageStore(Date.now, ledger)
        const failed = store.start(model)
        store.finish(failed)
        expect(store.snapshot()).toMatchObject({ storage: 'memory-only', today: { requests: 1, reportedRequests: 0 } })
      } finally { ledger.close() }
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('keeps overflow rows and their totals in a distinct, unpriced model bucket', () => {
    const store = new VertexUsageStore(() => 0)
    for (let i = 0; i < 145; i++) {
      const id = `gemini-fixture-${i}`
      const attempt = store.start(id)
      store.reportUsage(attempt, id, { inputTokens: 1, outputTokens: 2 })
      store.finish(attempt)
    }
    const snapshot = store.snapshot()
    expect(snapshot.models.length).toBeLessThanOrEqual(130)
    expect(snapshot.today).toMatchObject({ requests: 145, reportedRequests: 145, totalTokens: 435 })
    const overflow = snapshot.models.find(row => row.model === 'other-models')
    expect(overflow?.today).toMatchObject({ requests: 17, reportedRequests: 17, totalTokens: 51 })
    expect(overflow?.minute).toEqual(overflow?.today)
    expect(snapshot.models.reduce((sum, row) => sum + row.today.totalTokens, 0)).toBe(435)
    expect(snapshot.models.reduce((sum, row) => sum + row.minute.totalTokens, 0)).toBe(435)
  })

  it('keeps the latest structured 429 and rolls the Pacific day', () => {
    let now = new Date('2026-11-27T23:59:00Z').getTime() // Pacific 15:59 on 11/27
    const store = new VertexUsageStore(() => now)
    store.activate('identity-a')
    const first = store.start(model)
    now += 30_000
    const second = store.start(model)
    store.record429(first, 'http', { retryAfterMs: 1000, quotaId: 'GenerateRequestsPerDayPerProject' })
    now += 30_000
    store.record429(second, 'sse', { quotaMetric: 'aiplatform.googleapis.com/x', quotaId: 'RPM', quotaValue: '600' })
    expect(store.snapshot().last429).toMatchObject({ source: 'sse', quotaId: 'RPM', quotaValue: '600' })
    now = new Date('2026-11-28T08:01:00Z').getTime() // Pacific 00:01 on 11/28
    expect(store.snapshot().pacificDay).toBe('2026-11-28')
    expect(store.snapshot().today).toMatchObject({ requests: 0, inputTokens: 0 })
  })

  it('expires minute windows', () => {
    let now = 0
    const store = new VertexUsageStore(() => now)
    store.activate('identity-a')
    const attempt = store.start(model)
    store.reportUsage(attempt, model, { inputTokens: 10, outputTokens: 2 })
    expect(store.snapshot().minute.requests).toBe(1)
    now += 61_000
    expect(store.snapshot().minute.requests).toBe(0)
    expect(store.snapshot().today.requests).toBe(1)
  })
})

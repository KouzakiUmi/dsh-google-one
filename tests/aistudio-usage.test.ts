import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { AistudioAdapter } from '../src/aistudio/adapter.js'
import { AISTUDIO_MINUTE_CAP, AISTUDIO_MODEL_CAP, AistudioUsageStore } from '../src/aistudio/usage.js'
import type { AdapterRequestOptions } from '../src/adapter/request-options.js'
import { UsageLedger } from '../src/runtime/usage-ledger.js'
import { useIsolatedProfile } from './helpers/isolated-profile.js'

const model = 'aistudio-gemini-4-flash'
const wire = 'gemini-4-flash'
const options: AdapterRequestOptions = { provider: 'aistudio', model, messages: [createUserMessage({ content: [{ type: 'text', text: 'synthetic' }], source: { kind: 'user' } })] }
const snapshot = (usageMetadata: Record<string, number>) => ({ usageMetadata })
const stop = { candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }] }
const sse = (...frames: unknown[]) => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(''))
const collect = async (adapter: AistudioAdapter, input = options) => { for await (const _ of adapter.stream(input)) { /* consume */ } }
const limited = (message: string) => ({ code: 429, status: 'RESOURCE_EXHAUSTED', message, details: [
  { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: message, quotaDimensions: { secret: message } }] },
  { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1.250s' },
] })

useIsolatedProfile()
afterEach(() => vi.useRealTimers())

describe('AI Studio 的生成尝试、上游输入 token 和 429', () => {
  it('只计实际派发；按真实线模型投影；取最后一次已报告值而非累加帧', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [] })))
      .mockResolvedValueOnce(sse(snapshot({ promptTokenCount: 9 }), snapshot({ promptTokenCount: 12, cachedContentTokenCount: 4 }), stop, snapshot({ candidatesTokenCount: 5 })))
      .mockResolvedValueOnce(sse(stop, snapshot({ promptTokenCount: 0 })))
      .mockResolvedValueOnce(sse(stop, snapshot({ candidatesTokenCount: 2 })))
      .mockRejectedValueOnce(new Error('network failure'))
    const adapter = new AistudioAdapter({ credential: async () => 'mock-A', fetch, readSettings: () => ({ modelOverrides: { [model]: { target: 'gemini-4-flash-alias' } } }) })
    await adapter.discoverModels()
    const cancel = new AbortController()
    cancel.abort()
    await collect(adapter, { ...options, signal: cancel.signal })
    await expect(collect(adapter, { ...options, maxTokens: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await adapter.readUsage()).toMatchObject({ storage: 'memory-only', today: { requests: 0, inputTokens: null, reportedRequests: 0 } })
    await collect(adapter)
    await collect(adapter, { ...options, model: 'aistudio-gemini-4-pro' })
    await collect(adapter, { ...options, model: 'aistudio-gemini-4-ultra' })
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(await adapter.readUsage()).toMatchObject({
      minute: { requests: 4, inputTokens: 12, reportedRequests: 2 },
      today: { requests: 4, inputTokens: 12, reportedRequests: 2 },
      models: expect.arrayContaining([
        expect.objectContaining({ model: 'gemini-4-flash-alias', today: { requests: 2, inputTokens: 12, reportedRequests: 1 } }),
        expect.objectContaining({ model: 'gemini-4-pro', today: { requests: 1, inputTokens: 0, reportedRequests: 1 } }),
        expect.objectContaining({ model: 'gemini-4-ultra', today: { requests: 1, inputTokens: null, reportedRequests: 0 } }),
      ]),
    })
  })

  it('HTTP 和 SSE 429 保留时间与结构化提示，错误不回显认证文本', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const secret = 'long-synthetic-credential'
    const credentialError = `private ${secret} x-goog-api-key: OTHER-SECRET`
    const echoed = { ...limited(credentialError), details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [
        { quotaMetric: `quota/${secret}`, quotaId: `RPD-${secret}`, quotaValue: secret },
      ] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1.250s' },
    ] }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: echoed }), { status: 429, headers: { 'Retry-After': '3' } }))
      .mockResolvedValueOnce(sse(snapshot({ promptTokenCount: 8 }), { error: echoed }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: credentialError } }), { status: 403 }))
    const adapter = new AistudioAdapter({ credential: async () => secret, fetch })
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'))
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'RATE_LIMIT', message: 'AI Studio 上游错误（429）' })
    const httpUsage = await adapter.readUsage()
    expect(httpUsage).toMatchObject({ last429: { at: '2026-11-27T12:00:00.000Z', source: 'http', model: wire, retryAfterMs: 3000, quotaFailure: true } })
    expect(JSON.stringify(httpUsage)).not.toContain(secret)
    vi.setSystemTime(new Date('2026-11-27T12:00:01Z'))
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    expect(JSON.stringify(chunks)).not.toContain(secret)
    expect(JSON.stringify(chunks)).not.toContain('OTHER-SECRET')
    const usage = await adapter.readUsage()
    expect(usage).toMatchObject({
      last429: { at: '2026-11-27T12:00:01.000Z', source: 'sse', model: wire, retryAfterMs: 1250, quotaFailure: true },
      today: { requests: 2, inputTokens: 8, reportedRequests: 1 },
    })
    expect(JSON.stringify(usage)).not.toContain(secret)
    for (const result of [httpUsage, usage]) {
      for (const field of ['quotaMetric', 'quotaId', 'quotaValue']) expect(result).not.toHaveProperty(`last429.${field}`)
    }
    await expect(collect(adapter)).rejects.toMatchObject({ message: 'AI Studio 上游错误（403）：private *** x-goog-api-key: ***' })
  })

  it('同引用实际值更换、清空和回切时，旧在途 429/token 不污染新一代', async () => {
    let key: string | undefined = 'mock-A'
    let deliver!: (response: Response) => void
    let started!: () => void
    const pending = new Promise<Response>(resolve => { deliver = resolve })
    const present = new Promise<void>(resolve => { started = resolve })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(() => { started(); return pending })
      .mockResolvedValueOnce(sse(stop, snapshot({ promptTokenCount: 3 })))
    const adapter = new AistudioAdapter({ credential: async () => key, fetch })
    const prior = collect(adapter)
    await present
    expect(await adapter.readUsage()).toMatchObject({ today: { requests: 1 } })
    key = 'mock-B'
    expect(await adapter.readUsage()).toMatchObject({ today: { requests: 0 } })
    await collect(adapter)
    expect(await adapter.readUsage()).toMatchObject({ today: { requests: 1, inputTokens: 3, reportedRequests: 1 } })
    key = undefined
    expect(await adapter.readUsage()).toEqual({ status: 'unconfigured' })
    key = 'mock-A'
    expect(await adapter.readUsage()).toMatchObject({ minute: { requests: 0 }, today: { requests: 1 } })
    deliver(sse(snapshot({ promptTokenCount: 600 }), { error: limited('old') }))
    await prior
    const result = await adapter.readUsage()
    expect(result).toMatchObject({ today: { requests: 1, inputTokens: null, reportedRequests: 0 } })
    expect(result).not.toHaveProperty('last429')
  })

  it('实际 key 来回切换后，迟到的旧 resolve 不能变成同 key 的新派发', async () => {
    let key = 'mock-A'
    let release!: (key: string) => void
    const credential = vi.fn(async () => key)
    const fetch = vi.fn<typeof globalThis.fetch>()
    const adapter = new AistudioAdapter({ credential, fetch })
    await adapter.readUsage()
    credential.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const prior = collect(adapter)
    key = 'mock-B'
    await adapter.readUsage()
    key = 'mock-A'
    await adapter.readUsage()
    release(key)
    await prior
    expect(fetch).not.toHaveBeenCalled()
    expect(await adapter.readUsage()).toMatchObject({ today: { requests: 0 } })
  })

  it('凭据绑定变更时，即使新绑定解析到同一个 key 也不采纳旧流已缓冲的回执', async () => {
    const adapter = new AistudioAdapter({ credential: async () => 'mock-A', fetch: vi.fn().mockResolvedValue(sse(
      { ...stop, usageMetadata: { promptTokenCount: 4 } },
      snapshot({ promptTokenCount: 65 }), { error: limited('stale') },
    )) })
    const stream = adapter.stream(options)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toMatchObject({ type: 'block-start' })
    adapter.invalidateOperations()
    await adapter.readUsage()
    while (!(await stream.next()).done) { /* consume frames still buffered by the transport */ }
    const usage = await adapter.readUsage()
    expect(usage).toMatchObject({ today: { requests: 1, inputTokens: 4, reportedRequests: 1 } })
    expect(usage).not.toHaveProperty('last429')
  })

  it('代理本地准备失败不计，旧凭据冷准备后阻止调 HTTP 客户端', async () => {
    let notifyWaiting!: () => void
    let unblock!: () => void
    const waiting = new Promise<void>(resolve => { notifyWaiting = resolve })
    const ready = new Promise<void>(resolve => { unblock = resolve })
    const fetch = vi.fn<typeof globalThis.fetch>()
    let key = 'mock-A'
    const adapter = new AistudioAdapter({ credential: async () => key, fetch,
      dispatch: vi.fn<NonNullable<ConstructorParameters<typeof AistudioAdapter>[0]['dispatch']>>()
        .mockRejectedValueOnce(new Error('local init failed'))
        .mockImplementationOnce(async (input, init, onDispatch) => { notifyWaiting(); await ready; onDispatch(); return fetch(input, init) }),
    })
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(await adapter.readUsage()).toMatchObject({ today: { requests: 0 } })
    const prior = collect(adapter)
    await waiting
    key = 'mock-B'
    expect(await adapter.readUsage()).toMatchObject({ today: { requests: 0 } })
    unblock()
    await prior
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('AI Studio 私有日账本', () => {
  const now = () => Date.parse('2026-11-27T15:43:21Z')
  async function withLedger(run: (directory: string) => Promise<void>) {
    // On Windows useIsolatedProfile has already provided a private temporary LocalAppData.
    const parent = process.platform === 'win32' ? process.env.LOCALAPPDATA! : tmpdir()
    const root = await mkdtemp(join(parent, 'aistudio-usage-test-'))
    try { await run(join(root, 'ledger')) } finally { await rm(root, { recursive: true, force: true }) }
  }

  it('重启恢复同一实际 key 的太平洋日汇总；零、未报告与匿名模型分开，不落盘输入和 429', async () => {
    await withLedger(async directory => {
      const key = 'fixture-secret-key-2a8c'
      let ref = 'FIXTURE_PRIVATE_REFERENCE_827C'
      const firstRef = ref
      const prompt = 'fixture conversation content should never enter the ledger'
      const failure = 'fixture_429_marker_564'
      const messages = [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })]
      const open = (fetch: typeof globalThis.fetch) => {
        const ledger = new UsageLedger({ directory, now })
        const adapter = new AistudioAdapter({ now, usageLedger: ledger, credential: async () => key, credentialRef: () => ref, fetch })
        return { ledger, adapter, close() { adapter.dispose(); ledger.close() } }
      }
      const first = open(vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(sse(snapshot({ promptTokenCount: 9 }), snapshot({ promptTokenCount: 14, cachedContentTokenCount: 5 }), snapshot({ promptTokenCount: 14 }), snapshot({ promptTokenCount: 12 }), stop, snapshot({ candidatesTokenCount: 2 })))
        .mockResolvedValueOnce(sse(stop, snapshot({ promptTokenCount: 0 })))
        .mockResolvedValueOnce(sse(stop, snapshot({ totalTokenCount: 7 })))
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: limited(failure) }), { status: 429 }))
        .mockResolvedValueOnce(sse(stop)))
      try {
        await collect(first.adapter, { ...options, messages })
        await collect(first.adapter, { ...options, model: 'gemini-zero' })
        // A real model called 'other' cannot collide with a withheld model label.
        await collect(first.adapter, { ...options, model: 'other' })
        await expect(collect(first.adapter, { ...options, model: `gemini-${key}` })).rejects.toMatchObject({ code: 'RATE_LIMIT' })
        await collect(first.adapter, { ...options, model: `gemini-${ref}` })
        expect(await first.adapter.readUsage()).toMatchObject({ storage: 'persistent', pacificDay: '2026-11-27',
          minute: { requests: 5 }, today: { requests: 5, reportedRequests: 2, inputTokens: 12 },
          last429: { model: null, source: 'http', quotaId: failure, at: '2026-11-27T15:43:21.000Z' },
        })
      } finally { first.close() }
      ref = 'DIFFERENT_REF_SAME_ACTUAL_KEY'
      const fetch = vi.fn<typeof globalThis.fetch>()
      const second = open(fetch)
      try {
        const restored = await second.adapter.readUsage()
        expect(restored).toMatchObject({ storage: 'persistent', minute: { requests: 0, inputTokens: null },
          today: { requests: 5, inputTokens: 12, reportedRequests: 2 },
          models: expect.arrayContaining([
            expect.objectContaining({ model: wire, today: { requests: 1, reportedRequests: 1, inputTokens: 12 } }),
            expect.objectContaining({ model: 'gemini-zero', today: { requests: 1, reportedRequests: 1, inputTokens: 0 } }),
            expect.objectContaining({ model: 'other', today: { requests: 1, reportedRequests: 0, inputTokens: null } }),
            expect.objectContaining({ model: null, today: { requests: 2, reportedRequests: 0, inputTokens: null } }),
          ]),
        })
        expect(restored).not.toHaveProperty('last429')
        const other = new AistudioAdapter({ now, usageLedger: second.ledger, credentialRef: () => firstRef, credential: async () => 'fixture-different-key', fetch })
        try {
          expect(await other.readUsage()).toMatchObject({ today: { requests: 0, reportedRequests: 0, inputTokens: null }, models: [] })
        } finally { other.dispose() }
        expect(fetch).not.toHaveBeenCalled()
      } finally { second.close() }
      const entries = await readdir(directory, { withFileTypes: true })
      expect(entries.some(entry => entry.isFile())).toBe(true)
      for (const entry of entries) {
        expect(entry.isFile()).toBe(true)
        const bytes = await readFile(join(directory, entry.name))
        for (const secret of [key, firstRef, ref, prompt, failure, 'fixture-different-key']) {
          expect(entry.name).not.toContain(secret)
          expect(bytes.includes(secret)).toBe(false)
        }
      }
    })
  })

  it('目录不可用时不影响生成，快照明确仅在内存，仍可按同一 key 回切', async () => {
    await withLedger(async directory => {
      await writeFile(directory, 'not a directory')
      const ledger = new UsageLedger({ directory, now })
      let key = 'fixture-A'
      const adapter = new AistudioAdapter({ usageLedger: ledger, now, credential: async () => key,
        fetch: vi.fn().mockResolvedValue(sse(stop, snapshot({ promptTokenCount: 0 }))),
      })
      try {
        await collect(adapter)
        expect(await adapter.readUsage()).toMatchObject({ storage: 'memory-only', today: { requests: 1, inputTokens: 0, reportedRequests: 1 } })
        key = 'fixture-B'
        expect(await adapter.readUsage()).toMatchObject({ today: { requests: 0, inputTokens: null } })
        key = 'fixture-A'
        expect(await adapter.readUsage()).toMatchObject({ storage: 'memory-only', today: { requests: 1, inputTokens: 0 } })
      } finally { adapter.dispose(); ledger.close() }
      expect(await readFile(directory, 'utf8')).toBe('not a directory')
    })
  })
})

describe('AI Studio 本地统计窗口与上限', () => {
  it('按 Pacific 夏令时午夜分日，滚动一分钟保留前一日刚发出的请求', () => {
    let now = Date.parse('2026-07-01T06:59:55Z')
    const ledger = new UsageLedger({ memoryOnly: true, now: () => now })
    const store = new AistudioUsageStore(() => now, ledger)
    const digest = store.fingerprint('mock')
    store.activate(digest)
    const attempt = store.start(digest, wire)!
    expect(store.snapshot().pacificDay).toBe('2026-06-30')
    now += 5000
    store.reportInput(attempt, 0)
    expect(ledger.readDay(digest, '2026-06-30')).toMatchObject([{ model: wire, requests: 1, reportedRequests: 1, inputTokens: 0 }])
    expect(store.snapshot()).toMatchObject({ pacificDay: '2026-07-01', minute: { requests: 1, inputTokens: 0 }, today: { requests: 0, inputTokens: null } })
    now += 55000
    expect(store.snapshot()).toMatchObject({ minute: { requests: 0, inputTokens: null }, models: [] })
  })

  it('首次明确的 0 计为回执；重复值和非法值不多写账本，减少值只写差额', () => {
    const ledger = new UsageLedger({ memoryOnly: true })
    const write = vi.spyOn(ledger, 'add')
    const store = new AistudioUsageStore(undefined, ledger)
    const digest = store.fingerprint('mock')
    store.activate(digest)
    const attempt = store.start(digest, wire)!
    for (const input of [0, 0, NaN, 3.5, -1, 4, 1, 1]) store.reportInput(attempt, input)
    expect(write.mock.calls.map(([, , , delta]) => delta)).toEqual([
      { requests: 1 }, { reportedRequests: 1, inputTokens: 0 }, { reportedRequests: 0, inputTokens: 4 }, { reportedRequests: 0, inputTokens: -3 },
    ])
    expect(store.snapshot().today).toEqual({ requests: 1, reportedRequests: 1, inputTokens: 1 })
  })

  it('时钟回拨后，未来的记录不会挡住已过期的分钟记录', () => {
    let now = Date.parse('2026-11-27T12:00:00Z')
    const store = new AistudioUsageStore(() => now)
    const digest = store.fingerprint('mock')
    store.activate(digest)
    store.start(digest, wire)
    now -= 120_000
    store.start(digest, wire)
    expect(store.snapshot().minute.requests).toBe(1)
    now += 61_000
    expect(store.snapshot()).toMatchObject({ today: { requests: 2 }, minute: { requests: 0, inputTokens: null } })
  })

  it('高流量裁剪 minute 并保留 day 统计，模型超限归并，过期旧 request 不复活', () => {
    let now = Date.parse('2026-11-27T12:00:00Z')
    const store = new AistudioUsageStore(() => now)
    const digest = store.fingerprint('mock')
    store.activate(digest)
    const first = store.start(digest, wire)!
    for (let i = 0; i < AISTUDIO_MINUTE_CAP; i++) store.start(digest, `model-${i}`)
    store.reportInput(first, 17)
    const overflow = store.snapshot()
    expect(overflow).toMatchObject({ minuteTruncated: true, today: { requests: AISTUDIO_MINUTE_CAP + 1, inputTokens: 17 }, minute: { requests: AISTUDIO_MINUTE_CAP, inputTokens: null } })
    expect(overflow.models.length).toBeLessThanOrEqual(AISTUDIO_MODEL_CAP + 1)
    expect(overflow.models.some(row => row.model === null)).toBe(true)
    now += 48 * 60 * 60 * 1000
    store.activate(digest)
    store.record429(first, 'http', {})
    expect(store.snapshot()).toMatchObject({ minuteTruncated: false, today: { requests: 0 }, models: [] })
    expect(store.snapshot()).not.toHaveProperty('last429')
  })
})

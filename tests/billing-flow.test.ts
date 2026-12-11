import { expect, it, vi } from 'vitest'
import { UsageLedger } from '../src/runtime/usage-ledger.js'
import { VertexAdapter } from '../src/vertex/adapter.js'
import { estimateVertexCost } from '../src/vertex/pricing.js'
import { AGY_VERTEX_INVOCATIONS } from '../src/vertex/remote.js'
import { VertexUsageStore } from '../src/vertex/usage.js'
import { useIsolatedProfile } from './helpers/isolated-profile.js'

useIsolatedProfile()

it('retains the same partial cost from a split SSE receipt through remount and the settings wire', async () => {
  const model = 'gemini-4-hydrogen'
  const now = () => Date.parse('2026-12-08T12:00:00Z')
  const response = [
    { usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 4 } },
    { candidates: [{ content: { parts: [{ text: 'synthetic' }] }, finishReason: 'STOP' }] },
    { usageMetadata: { candidatesTokenCount: 2, thoughtsTokenCount: 8, totalTokenCount: 22 } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(response, { headers: { 'content-type': 'text/event-stream' } }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
  const settings = { enabled: () => true, models: () => [model], project: () => 'fixture-project', location: () => 'global',
    modelSettings: () => ({}), proxySettings: () => ({}), subscribe: () => () => {} }
  const mount = () => {
    const ledger = new UsageLedger({ now })
    const usage = new VertexUsageStore(now, ledger)
    const adapter = new VertexAdapter({ usage, settings, token: async () => 'fixture', fetch, usageIdentity: () => 'fixture-scope' })
    adapter.syncScope()
    return { usage, adapter, close: () => { adapter.dispose(); ledger.close() } }
  }
  const live = mount()
  try {
    const run = async () => {
      const usage = []
      for await (const chunk of live.adapter.stream({ provider: 'vertex-ai', model, messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] })) {
        if (chunk.type === 'usage') usage.push(chunk.usage)
      }
      return usage
    }
    await expect(run()).resolves.toEqual([{ inputTokens: 8, cacheReadTokens: 4, outputTokens: 10, reasoningTokens: 8, totalTokens: 22 }])
    await expect(run()).rejects.toMatchObject({ code: 'RATE_LIMIT' })
  } finally { live.close() }

  const reopened = mount()
  try {
    const snap = reopened.usage.snapshot()
    expect(snap).toMatchObject({ storage: 'persistent', minute: { requests: 0 },
      today: { requests: 2, reportedRequests: 1, inputTokens: 8, cacheReadTokens: 4, outputTokens: 2, reasoningTokens: 8, totalTokens: 22 } })
    const cost = estimateVertexCost({ status: 'ok', currency: 'USD', source: 'cache', fetchedAt: new Date(now()).toISOString(),
      models: { [`${model}|global`]: { inputPerMillion: 1, outputPerMillion: 2, thinkingOutputPerMillion: 3 } } }, snap, 'global')
    // 8 uncached input × 1 + 2 ordinary output × 2 + 8 thoughts × 3. The cache reads and the 429 are unpriced.
    expect(cost.total).toBeCloseTo(36 / 1e6, 9)
    expect(cost).toMatchObject({ missing: [model], unreportedRequests: 1, unpricedCacheTokens: 4 })
    const wire = AGY_VERTEX_INVOCATIONS.find(item => item.method === 'usage')!.result
    if (wire.mode !== 'strict') throw new Error('Expected a strict result codec')
    expect(wire.create().parse({ ...snap, cost })).toEqual({ ...snap, cost })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally { reopened.close() }
})

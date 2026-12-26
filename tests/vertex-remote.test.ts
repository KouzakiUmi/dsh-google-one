import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { llmError } from '../src/runtime/llm-error.js'
import { AgYVertexService, AGY_VERTEX_INVOCATIONS } from '../src/vertex/remote.js'
import type { VertexPricingResult } from '../src/vertex/pricing.js'
import type { VertexQuotaResult } from '../src/vertex/quota.js'
import type { VertexUsageResult } from '../src/vertex/usage.js'

describe('Vertex Typert catalog', () => {
  const scope = { project: '', location: '' }
  const authStatus = vi.fn(async (verify: boolean) => ({ mode: 'auto' as const, source: 'gcloud' as const, project: 'test-project', location: 'global', state: verify ? 'verified' as const : 'selected' as const }))
  const usage = (): VertexUsageResult => ({ status: 'ok', pacificDay: '2026-11-29', since: new Date(0).toISOString(),
    minute: { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0, reportedRequests: 0 },
    today: { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0, reportedRequests: 0 }, models: [] })
  const quotas = vi.fn(async (_request: unknown): Promise<VertexQuotaResult> => ({ status: 'ok', fetchedAt: new Date(0).toISOString(), metrics: [], usage: [] }))
  const pricing = vi.fn(async (_refresh: boolean): Promise<VertexPricingResult> => ({ status: 'error', message: 'not loaded' }))

  it('passes the strict gateway decoder output to quotas without losing the saved scope', async () => {
    const ctx = new Context()
    const descriptor = AGY_VERTEX_INVOCATIONS.find(item => item.method === 'quotas')!
    const codec = descriptor.parameters[0]!.codec
    if (codec.mode !== 'strict' || descriptor.result.mode !== 'strict') throw new Error('Expected strict codecs')
    const decode = codec.create().parse
    const models = ['gemini-helium']
    let saved = scope
    const read = vi.fn(quotas)
    await ctx.plugin(AgYVertexService, { savedScope: () => saved, catalog: () => undefined, usage, quotas: read, pricing, authStatus })
    try {
      const service = ctx.get('agyVertex') as AgYVertexService
      const result = await service.quotas(decode({ scope, models }))
      expect(read).toHaveBeenCalledWith({ ...scope, models })
      expect(descriptor.result.create().parse(result)).toEqual(result)
      expect(() => decode({ ...scope, models })).toThrow()
      expect(() => decode({ scope, models: [null] })).toThrow()
      saved = { project: 'fixture-project', location: 'global' }
      await expect(service.quotas(decode({ scope }))).resolves.toMatchObject({ status: 'error' })
      expect(read).toHaveBeenCalledOnce()
      const pending = service.quotas(decode({ scope: saved }))
      expect(read).toHaveBeenLastCalledWith(saved)
      saved = scope
      await expect(pending).resolves.toMatchObject({ status: 'error' })
    } finally { await ctx.fiber.dispose() }
  })

  it('reads the currently attached Host catalog and returns only validated IDs', async () => {
    const ctx = new Context()
    let catalog: Context['antigravityVertexCatalog']
    await ctx.plugin(AgYVertexService, { catalog: () => catalog, savedScope: () => scope, usage, quotas, pricing, authStatus })
    try {
      const service = ctx.get('agyVertex') as AgYVertexService
      await expect(service.authStatus({ verify: false })).resolves.toMatchObject({ state: 'selected', source: 'gcloud' })
      await expect(service.authStatus({ verify: true })).resolves.toMatchObject({ state: 'verified' })
      await expect(service.authStatus({ verify: 'yes' })).rejects.toThrow('AuthRequest')
      await expect(service.authStatus({ verify: true, token: 'invalid' })).rejects.toThrow('AuthRequest')
      await expect(service.models(scope)).resolves.toMatchObject({ status: 'error' })
      const models = vi.fn(async () => ['gemini-4-neon', 'gemini-4-neon'])
      catalog = { models }
      await expect(service.models(scope)).resolves.toEqual({ status: 'ok', ids: ['gemini-4-neon'] })
      expect(models).toHaveBeenCalledOnce()
      catalog = undefined
      await expect(service.models(scope)).resolves.toMatchObject({ status: 'error' })
    } finally { await ctx.fiber.dispose() }
  })

  it('maps an upstream error without returning its message or normalized request metadata', async () => {
    const ctx = new Context()
    await ctx.plugin(AgYVertexService, { savedScope: () => scope, catalog: () => ({ models: async () => { throw llmError('synthetic sensitive upstream data', 'FORBIDDEN') } }), usage, quotas, pricing, authStatus })
    try {
      const result = await (ctx.get('agyVertex') as AgYVertexService).models(scope)
      expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('serviceusage.services.use') })
      expect(JSON.stringify(result)).not.toContain('synthetic')
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects browser scope drift before sending and after a pending response', async () => {
    const ctx = new Context()
    const stale = { project: 'fixture-old', location: 'global' }
    const current = { project: 'fixture-new', location: 'global' }
    let saved = current
    let release!: (ids: string[]) => void
    const gate = new Promise<string[]>(resolve => { release = resolve })
    const models = vi.fn(() => gate)
    await ctx.plugin(AgYVertexService, { savedScope: () => saved, catalog: () => ({ models }), usage, quotas, pricing, authStatus })
    try {
      const service = ctx.get('agyVertex') as AgYVertexService
      const expected = { status: 'error', message: expect.stringContaining('配置已变更') }
      await expect(service.models(stale)).resolves.toMatchObject(expected)
      expect(models).not.toHaveBeenCalled()
      const pending = service.models(current)
      expect(models).toHaveBeenCalledOnce()
      saved = stale
      release(['gemini-4-neon'])
      await expect(pending).resolves.toMatchObject(expected)
    } finally { release([]); await ctx.fiber.dispose() }
  })

  it('registers a strictly validated remote contract', () => {
    const [invocation] = AGY_VERTEX_INVOCATIONS
    expect(invocation).toMatchObject({ namespace: 'agyVertex', method: 'models', parameters: [{ name: 'scope', source: 'json' }] })
    const result = invocation!.result
    if (result.mode !== 'strict') throw new Error('Expected strict codec')
    const schema = result.create()
    expect(() => schema.parse({ status: 'ok', ids: ['https://example.invalid'] })).toThrow(TypeError)
    expect(() => schema.parse({ status: 'ok', ids: ['gemini-4-image'] })).toThrow(TypeError)
    expect(() => schema.parse({ status: 'ok', ids: Array(513).fill('gemini-fixture') })).toThrow(TypeError)
  })

  it('preserves unknown vs zero, partial totals and storage status across the wire', () => {
    const result = AGY_VERTEX_INVOCATIONS.find(item => item.method === 'usage')!.result
    if (result.mode !== 'strict') throw new Error('Expected strict codec')
    const schema = result.create()
    const cost = { currency: 'USD', total: null, models: [], missing: ['gemini-demo'], unreportedRequests: 1, unpricedCacheTokens: 12 }
    const snapshot = { ...usage(), storage: 'memory-only', cost }
    expect(schema.parse(snapshot)).toEqual(snapshot)
    const partial = { ...snapshot, cost: { ...cost, total: 0.25, models: [{ model: 'gemini-demo', cost: 0.25 }] } }
    expect(schema.parse(partial)).toEqual(partial)
    expect(() => schema.parse({ ...snapshot, storage: 'saved-maybe' })).toThrow(TypeError)
    expect(() => schema.parse({ ...snapshot, cost: { ...cost, unreportedRequests: -1 } })).toThrow(TypeError)
    expect(() => schema.parse({ ...snapshot, cost: { ...cost, total: Number.NaN } })).toThrow(TypeError)
  })

  it('validates stale and write-failure flags without discarding the last good prices', () => {
    const result = AGY_VERTEX_INVOCATIONS.find(item => item.method === 'pricing')!.result
    if (result.mode !== 'strict') throw new Error('Expected strict codec')
    const schema = result.create()
    const value = { status: 'ok', source: 'cache', currency: 'USD', fetchedAt: new Date(0).toISOString(),
      models: { 'gemini-demo|global': { inputPerMillion: 1, outputPerMillion: 2 } }, stale: true, refreshError: 'offline', cacheWriteFailed: true }
    expect(schema.parse(value)).toEqual(value)
    const onePrice = { ...value, models: { 'gemini-demo|global': { inputPerMillion: 1 } } }
    expect(schema.parse(onePrice)).toEqual(onePrice)
    expect(() => schema.parse({ ...value, models: { model: {} } })).toThrow(TypeError)
    expect(() => schema.parse({ ...value, cacheWriteFailed: 1 })).toThrow(TypeError)
    expect(() => schema.parse({ ...value, models: { model: { inputPerMillion: -2, outputPerMillion: 1 } } })).toThrow(TypeError)
  })
})

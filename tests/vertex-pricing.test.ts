import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { estimateVertexCost, parseVertexSkus, pricingForModel, VertexPricingService } from '../src/vertex/pricing.js'
import type { VertexPricingSnapshot } from '../src/vertex/pricing.js'
import type { VertexUsageCounts, VertexUsageSnapshot } from '../src/vertex/usage.js'

// All SKUs, timestamps, requests, and prices below are synthetic. No real cache/catalog/credential is used.
const epoch = Date.UTC(2025, 0, 1)
const fetchedAt = new Date(epoch).toISOString()
const day = 24 * 60 * 60 * 1000
const model = 'gemini-3.7-flash'
const input = 'Gemini 3.7 Flash Global Text Input - Predictions'
const output = 'Gemini 3.7 Flash Global Text Output - Predictions'
const thinking = 'Gemini 3.7 Flash Global Thinking Text Output - Predictions'
const key = `${model}|global`
const sku = (description: string, nanos: number, currencyCode = 'USD') => ({
  description,
  category: { usageType: 'OnDemand' },
  pricingInfo: [{ pricingExpression: { usageUnit: 'count', displayQuantity: 1000000, tieredRates: [{ startUsageAmount: 0, unitPrice: { currencyCode, units: '0', nanos } }] } }],
})
const catalog = (models: VertexPricingSnapshot['models']): VertexPricingSnapshot => ({ status: 'ok', fetchedAt, currency: 'USD', source: 'catalog', models })
const counts = (overrides: Partial<VertexUsageCounts> = {}): VertexUsageCounts => ({
  requests: 0, reportedRequests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, ...overrides,
})
const usage = (today: VertexUsageCounts, id = model): VertexUsageSnapshot => ({
  status: 'ok', pacificDay: '2025-01-01', since: fetchedAt, minute: counts(), today,
  models: [{ model: id, minute: counts(), today }],
})

describe('Vertex pricing catalog parsing', () => {
  it('extracts only ordinary Gemini online text, keeping unquoted components absent', () => {
    const { models, currency } = parseVertexSkus([
      sku(input, 1500), sku(output, 7500), sku(thinking, 10000),
      sku('Gemini 2.5 Pro Thinking Text Output - Predictions', 8000),
      sku('Gemini 3.7 Flash Regional Text Input - Predictions', 1650),
      sku('Gemini 3.7 Flash Global Text Input - Batch Predictions', 750),
      sku('Gemini 3.7 Flash Global Text Input Caching', 150),
      sku('Gemini 3.7 Flash Global Text Input Priority - Predictions', 2700),
      sku('Gemini 3.7 Flash Global Text Output (Long) - Predictions', 3750),
      sku('Gemini 3.7 Flash Global Text Output (other context tier) - Predictions', 900),
      sku('Unrelated Model Global Text Output - Predictions', 1234),
      { ...sku(output, 20), category: { usageType: 'Commit1Yr' } },
    ])
    expect(currency).toBe('USD')
    expect(models).toEqual({
      [key]: { inputPerMillion: 1.5, outputPerMillion: 7.5, thinkingOutputPerMillion: 10 },
      [`${model}|regional`]: { inputPerMillion: 1.65 },
      'gemini-2.5-pro|none': { thinkingOutputPerMillion: 8 },
    })
  })

  it('uses the latest flat Money, rejects tier schedules, bad values and unrelated currencies', () => {
    const fresh = sku(input, 1500), old = sku(input, 900)
    const value = fresh.pricingInfo[0]!.pricingExpression.tieredRates[0]!
    const { models, currency } = parseVertexSkus([
      { ...fresh, pricingInfo: [...old.pricingInfo, ...fresh.pricingInfo] },
      { ...sku(output, 9000), pricingInfo: [{ pricingExpression: { usageUnit: 'count', tieredRates: [value, { ...value, startUsageAmount: 1000 }] } }] },
      { ...sku(output, 9000), pricingInfo: [{ pricingExpression: { usageUnit: 'count', tieredRates: [{ ...value, startUsageAmount: 3 }] } }] },
      { ...sku(output, 9000), pricingInfo: [{ pricingExpression: { usageUnit: 'h', tieredRates: [value] } }] },
      sku(output, 0), sku(output, -1), sku(output, 0.1), sku(output, 1e9), sku(output, 2000, 'EUR'),
    ])
    expect(currency).toBe('USD')
    expect(models).toEqual({ [key]: { inputPerMillion: 1.5 } })
  })

  it('does not resolve conflicting component prices by page order; other components survive', () => {
    const skus = [sku(input, 650), sku(output, 2000), sku(output, 3000), sku(output, 2000)]
    for (const values of [skus, skus.toReversed()]) expect(parseVertexSkus(values).models).toEqual({ [key]: { inputPerMillion: 0.65 } })
  })

  it('matches only the exact model and actual endpoint, not suffixes, family, or category-only regional pricing', () => {
    const regional = 'Gemini 3.7 Flash Regional Text Input - Predictions'
    const snap = catalog(parseVertexSkus([
      sku(input, 1500), sku(regional, 100),
      { ...sku(regional, 1650), geoTaxonomy: { type: 'REGIONAL', regions: ['us-central1'] } },
      { ...sku(regional, 1800), serviceRegions: ['us'] },
      { ...sku('Gemini 3.7 Flash Text Input - Predictions', 2000), serviceRegions: ['eu'] },
      { ...sku(output, 7500), serviceRegions: ['us-central1'] }, // Global description contradicts regional availability
      { ...sku(regional, 9990), geoTaxonomy: { type: 'REGIONAL', regions: ['us-west1'] }, serviceRegions: ['europe-west1'] },
      sku('Gemini 3.7 Flash Preview Global Text Output - Predictions', 5500),
      sku('Gemini 2.5 Pro Text Input - Predictions', 1230), // no location evidence
    ]).models)
    expect(pricingForModel(snap, model, 'global')).toEqual({ inputPerMillion: 1.5 })
    expect(pricingForModel(snap, model, 'us-central1')).toEqual({ inputPerMillion: 1.65 })
    expect(pricingForModel(snap, model, 'us')).toEqual({ inputPerMillion: 1.8 })
    expect(pricingForModel(snap, model, 'eu')).toEqual({ inputPerMillion: 2 })
    for (const location of ['us-west1', 'europe-west1', 'regional', 'none', '']) expect(pricingForModel(snap, model, location)).toBeUndefined()
    expect(pricingForModel(snap, 'gemini-3.7-flash-preview', 'global')).toEqual({ outputPerMillion: 5.5 })
    for (const id of ['gemini-3.7-flash-qcd', 'gemini-3.7-flash-latest', 'gemini-3.7-flash-001', 'gemini-2.5-pro', 'gemini-4-neon', 'other-models']) {
      expect(pricingForModel(snap, id, 'global')).toBeUndefined()
    }
  })

  it('uses only the explicitly located thinking SKU or an output SKU that explicitly includes thinking', () => {
    const snap = catalog(parseVertexSkus([
      sku(output, 5000), { ...sku('Gemini 3.7 Flash Regional Thinking Text Output - Predictions', 12000), serviceRegions: ['us-west1'] },
      sku('Gemini Fixture Global Text Output (including thinking tokens) - Predictions', 8000),
    ]).models)
    expect(pricingForModel(snap, model, 'global')).toEqual({ outputPerMillion: 5 })
    expect(pricingForModel(snap, model, 'us-west1')).toEqual({ thinkingOutputPerMillion: 12 })
    expect(pricingForModel(snap, 'gemini-fixture', 'global')).toEqual({ outputPerMillion: 8, thinkingOutputPerMillion: 8 })
  })
})

describe('Vertex known-cost subtotals', () => {
  const snap = catalog({ [key]: { inputPerMillion: 1.5, outputPerMillion: 7.5, thinkingOutputPerMillion: 10 } })
  const estimate = (overrides: Partial<VertexUsageCounts>, prices = snap) => estimateVertexCost(prices, usage(counts(overrides)), 'global', epoch)

  it('preserves a valid receipt even when another attempt of the same model failed or had no receipt', () => {
    expect(estimate({ requests: 2, reportedRequests: 1, inputTokens: 1_000_000, outputTokens: 500_000, reasoningTokens: 100_000, totalTokens: 1_600_000 }))
      .toMatchObject({ total: 6.25, models: [{ model, cost: 6.25 }], missing: [model], unreportedRequests: 1, unpricedCacheTokens: 0, catalogStale: false, pricingFetchedAt: fetchedAt })
  })

  it('adds disjoint normal output and thinking at their own rates exactly once', () => {
    expect(estimate({ requests: 1, reportedRequests: 1, inputTokens: 1_000_000, outputTokens: 500_000, reasoningTokens: 100_000, totalTokens: 1_600_000 }))
      .toMatchObject({ total: 6.25, models: [{ model, cost: 6.25 }], missing: [], unreportedRequests: 0 })
  })

  it('retains only positive known rates and known token components, even with zero complete receipts', () => {
    const partial = catalog({ [key]: { inputPerMillion: 2, outputPerMillion: 0 } }) // v1 missing-price sentinel
    expect(estimate({ requests: 1, reportedRequests: 0, inputTokens: 50_000, outputTokens: 100, reasoningTokens: 10, totalTokens: 50_110 }, partial))
      .toMatchObject({ total: 0.1, models: [{ model, cost: 0.1 }], missing: [model], unreportedRequests: 1 })
    // Normal output does not stand in for a missing thinking SKU.
    expect(estimate({ requests: 1, reportedRequests: 1, outputTokens: 100_000, reasoningTokens: 100_000, totalTokens: 200_000 }, catalog({ [key]: { outputPerMillion: 1 } })))
      .toMatchObject({ total: 0.1, missing: [model] })
    expect(estimate({ requests: 1, reportedRequests: 1, reasoningTokens: 100_000, totalTokens: 100_000 }, catalog({ [key]: { thinkingOutputPerMillion: 5 } })))
      .toMatchObject({ total: 0.5, missing: [] })
  })

  it('counts cache as unpriced, neither subtracting it twice nor billing it at the uncached rate', () => {
    const cost = estimate({ requests: 1, reportedRequests: 1, inputTokens: 100_000, cacheReadTokens: 400_000, totalTokens: 500_000 })
    expect(cost).toMatchObject({ models: [{ model }], missing: [model], unpricedCacheTokens: 400_000 })
    expect(cost.total).toBeCloseTo(0.15, 12)
    expect(cost.models[0]?.cost).toBeCloseTo(0.15, 12)
    expect(estimate({ requests: 1, reportedRequests: 1, cacheReadTokens: 123, totalTokens: 123 }))
      .toMatchObject({ total: null, models: [], missing: [model], unpricedCacheTokens: 123 })
  })

  it('keeps unclassified totals visible; all unknown is null, not a zero bill', () => {
    const cost = estimate({ requests: 1, reportedRequests: 1, inputTokens: 100_000, totalTokens: 200_000 })
    expect(cost.total).toBeCloseTo(0.15, 12)
    expect(cost.missing).toEqual([model])
    expect(estimate({ requests: 1, reportedRequests: 0, totalTokens: 100 })).toMatchObject({ total: null, models: [], missing: [model] })
    expect(estimate({ requests: 2 })).toMatchObject({ total: null, models: [], missing: [model], unreportedRequests: 2 })
    expect(estimate({ requests: 1, reportedRequests: 1, inputTokens: 100, totalTokens: 100 }, catalog({}))).toMatchObject({ total: null, models: [], missing: [model] })
  })

  it('returns an honest zero for no requests or fully reported zero use, even without a model price', () => {
    expect(estimate({}, catalog({}))).toMatchObject({ total: 0, models: [], missing: [] })
    expect(estimate({ requests: 1, reportedRequests: 1 }, catalog({}))).toMatchObject({ total: 0, models: [{ model, cost: 0 }], missing: [] })
  })
})

describe('Vertex pricing cache', () => {
  let dir: string, path: string, now: number
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-pricing-test-'))
    path = join(dir, 'pricing.json')
    now = epoch
    return () => rm(dir, { recursive: true, force: true })
  })
  const setup = () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error('unexpected outbound fetch') })
    const token = vi.fn(async () => 'fixture-token')
    return { fetch, token, service: new VertexPricingService({ token, fetch, project: () => 'fixture-project', now: () => now, cacheFile: path }) }
  }
  const disk = { version: 1, fetchedAt, currency: 'USD', models: { [key]: { inputPerMillion: 1.5, outputPerMillion: 0 } } }
  const known = usage(counts({ requests: 1, reportedRequests: 1, inputTokens: 1_000_000, totalTokens: 1_000_000 }))

  it('read-only mode never asks for a token or calls fetch, even with an empty or expired cache', async () => {
    const { service, fetch, token } = setup()
    expect(await service.load(false)).toMatchObject({ status: 'error' })
    expect(service.estimate(known, 'global')).toBeUndefined()
    await writeFile(path, JSON.stringify({ ...disk, models: { ...disk.models, [`${model}|regional`]: { inputPerMillion: 2, outputPerMillion: 0 } } }))
    now += day
    const restored = await service.load(false)
    expect(restored).toMatchObject({ status: 'ok', source: 'cache', stale: true, scopeLimited: true, fetchedAt, models: { [key]: { inputPerMillion: 1.5 } } })
    expect(service.estimate(known, 'global')).toMatchObject({ total: 1.5, catalogStale: true, pricingFetchedAt: fetchedAt })
    expect(service.estimate(known, 'us-central1')).toMatchObject({ total: null, missing: [model] })
    expect(token).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled()
  })

  it('forces through fresh disk and fresh memory; failed refresh keeps old time/price with an explicit error', async () => {
    await writeFile(path, JSON.stringify(disk))
    const { service, fetch, token } = setup()
    fetch.mockResolvedValueOnce(Response.json({ skus: [sku(input, 2300)] }))
    const oldInode = (await stat(path)).ino
    const first = await service.load(true)
    expect(first).toMatchObject({ status: 'ok', source: 'catalog', models: { [key]: { inputPerMillion: 2.3 } } })
    expect((await stat(path)).ino).not.toBe(oldInode) // atomic replacement, not truncation in place
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ version: 2, fetchedAt, currency: 'USD', models: { [key]: { inputPerMillion: 2.3 } } })

    now += 1000
    fetch.mockResolvedValueOnce(new Response('sensitive mock response', { status: 403 }))
    const failed = await service.load(true)
    expect(failed).toEqual({ ...first, refreshError: 'Billing Catalog HTTP 403' })
    expect(await service.load(false)).toEqual(failed)
    now += day
    expect(service.estimate(known, 'global')).toMatchObject({ total: 2.3, pricingFetchedAt: fetchedAt, catalogStale: true }) // without another load
    fetch.mockRejectedValueOnce(new Error('sensitive mock credential/network detail'))
    expect(await service.load(true)).toMatchObject({ status: 'ok', stale: true, fetchedAt, refreshError: '无法读取价格目录，请检查凭据和网络。' })
    fetch.mockResolvedValueOnce(Response.json({ skus: [sku(input, 2500)] }))
    const recovered = await service.load(true)
    expect(recovered).toEqual({ status: 'ok', source: 'catalog', currency: 'USD', fetchedAt: new Date(now).toISOString(), models: { [key]: { inputPerMillion: 2.5 } } })
    expect(service.estimate(known, 'global')).toMatchObject({ total: 2.5, catalogStale: false })
    expect(fetch).toHaveBeenCalledTimes(4); expect(token).toHaveBeenCalledTimes(4)
  })

  it('fails without inventing a cached result when no catalog is available', async () => {
    const { service, fetch } = setup()
    fetch.mockResolvedValueOnce(Response.json({ skus: [] }))
    expect(await service.load(true)).toMatchObject({ status: 'error' })
    expect(service.estimate(known, 'global')).toBeUndefined()
    expect(await readdir(dir)).toEqual([])
  })

  it('coalesces concurrent refreshes; read-only load sees the last good price without waiting on the network', async () => {
    await writeFile(path, JSON.stringify(disk))
    const { service, fetch, token } = setup()
    let resolveFetch!: (response: Response) => void, started!: () => void
    const invoked = new Promise<void>(resolve => { started = resolve })
    fetch.mockImplementationOnce(() => { started(); return new Promise(resolve => { resolveFetch = resolve }) })
    const one = service.load(true), two = service.load(true)
    await invoked
    expect(await service.load(false)).toMatchObject({ status: 'ok', source: 'cache', models: { [key]: { inputPerMillion: 1.5 } } })
    resolveFetch(Response.json({ skus: [sku(input, 890)] }))
    const [a, b] = await Promise.all([one, two])
    expect(a).toEqual(b); expect(a).toMatchObject({ status: 'ok', models: { [key]: { inputPerMillion: 0.89 } } })
    expect(token).toHaveBeenCalledTimes(1); expect(fetch).toHaveBeenCalledTimes(1)
    expect(await readdir(dir)).toEqual(['pricing.json'])
  })

  it('does not publish a partial catalog after pagination fails, including on a warm start', async () => {
    await writeFile(path, JSON.stringify(disk))
    const { service, fetch } = setup()
    fetch.mockImplementation(async () => Response.json({ skus: [sku(input, 9000)], nextPageToken: 'same' }))
    const [a, b] = await Promise.all([service.load(true), service.load(true)])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ status: 'ok', source: 'cache', refreshError: '价格目录返回了重复分页。', models: { [key]: { inputPerMillion: 1.5 } } })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(disk)
  })

  it('retains fresh in-memory prices and exposes write failure; cleans failed rename staging files', async () => {
    await mkdir(path) // force replacement to fail without depending on Unix uid/permissions
    const { service, fetch } = setup()
    fetch.mockResolvedValueOnce(Response.json({ skus: [sku(input, 420)] }))
    expect(await service.load(true)).toMatchObject({ status: 'ok', cacheWriteFailed: true, models: { [key]: { inputPerMillion: 0.42 } } })
    expect(await service.load(false)).toMatchObject({ status: 'ok', cacheWriteFailed: true })
    expect(service.estimate(known, 'global')).toMatchObject({ total: 0.42, catalogStale: false })
    expect(await readdir(dir)).toEqual(['pricing.json'])
    expect(await setup().service.load(false)).toMatchObject({ status: 'error' })
  })

  it('rejects malformed, empty, future-dated, out-of-range and overlarge files without fetching', async () => {
    const { service, fetch, token } = setup()
    const badFiles = [
      '{invalid', 'null', JSON.stringify({ ...disk, version: 99 }), JSON.stringify({ ...disk, currency: '' }),
      JSON.stringify({ ...disk, fetchedAt: new Date(now + 1000).toISOString() }), JSON.stringify({ ...disk, fetchedAt: '2024-02-31T00:00:00Z' }),
      JSON.stringify({ ...disk, models: {} }), JSON.stringify({ ...disk, models: { [key]: { inputPerMillion: -1 } } }),
      JSON.stringify({ ...disk, models: { [key]: { outputPerMillion: '0.5' } } }), JSON.stringify({ ...disk, models: { [key]: { inputPerMillion: 0 } } }),
      JSON.stringify({ ...disk, models: { [key]: { inputPerMillion: 1e200 } } }), JSON.stringify({ ...disk, models: { [`${key}|extra`]: { inputPerMillion: 1 } } }),
      JSON.stringify(disk) + ' '.repeat(2 * 1024 * 1024),
    ]
    for (const file of badFiles) {
      await writeFile(path, file)
      expect(await service.load(false)).toMatchObject({ status: 'error' })
    }
    expect(service.estimate(known, 'global')).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled(); expect(token).not.toHaveBeenCalled()
  })

  it('does not follow a symlink cache', async () => {
    const target = join(dir, 'other.json')
    await writeFile(target, JSON.stringify(disk)); await symlink(target, path)
    const { service, fetch } = setup()
    expect(await service.load(false)).toMatchObject({ status: 'error' })
    expect(fetch).not.toHaveBeenCalled()
  })
})

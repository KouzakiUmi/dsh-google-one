import { describe, expect, it, vi } from 'vitest'
import { fetchVertexQuota } from '../src/vertex/quota.js'

const scope = { project: 'fixture-project', location: 'global', token: 'synthetic', signal: new AbortController().signal }
const serviceUsage = (input: Parameters<typeof fetch>[0]) => new URL(String(input)).hostname === 'serviceusage.googleapis.com'
describe('Vertex quota diagnostics', () => {
  it('requests fully qualified metrics and separates token limits by unit, model and region', async () => {
    const name = 'aiplatform.googleapis.com/generate_content_input_tokens_per_minute_per_base_model'
    const unit = '1/min/{project}/{region}/{base_model}'
    const helium = { base_model: 'gemini-4-helium-qcd', region: 'us-central1' }
    const queries: URL[] = []
    const result = await fetchVertexQuota({ ...scope, location: helium.region, models: ['gemini-helium'], fetch: async input => {
      if (!serviceUsage(input)) return Response.json({ error: { message: 'This API requires billing to be enabled. PRIVATE' } }, { status: 403 })
      const url = new URL(String(input))
      queries.push(url)
      if (!url.pathname.endsWith('/' + encodeURIComponent(name))) return new Response(null, { status: 404 })
      return Response.json({ metric: name, displayName: 'Token limit', unit: '1', consumerQuotaLimits: [
        { unit, quotaBuckets: [
          ...Array(45).fill({ dimensions: { ...helium, region: 'asia-east1' }, effectiveLimit: '10' }),
          { dimensions: { ...helium, base_model: 'gemini-4-neon-qcd' }, effectiveLimit: '20' },
          { dimensions: helium, effectiveLimit: '0', defaultLimit: '100' },
          { dimensions: helium, effectiveLimit: '-2' }, {},
        ] },
        { unit: '1/d/{project}/{region}/{base_model}', quotaBuckets: [{ dimensions: helium, effectiveLimit: '-1', defaultLimit: '-1' }] },
      ] })
    } })
    expect(queries).toHaveLength(6)
    expect(queries.every(url => url.pathname.includes('/consumerQuotaMetrics/aiplatform.googleapis.com%2F') && url.searchParams.get('view') === 'FULL')).toBe(true)
    expect(result).toMatchObject({ status: 'ok', metrics: expect.arrayContaining([
      { metric: name, displayName: 'Token limit', unit, limits: [{ value: 0, dimensions: helium }] },
      { metric: name, displayName: 'Token limit', unit: unit.replace('/min/', '/d/'), limits: [{ value: -1, dimensions: helium }] },
    ]), monitoringMessage: expect.stringContaining('计费') })
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  })

  it('reports access denial instead of successful empty quotas', async () => {
    const result = await fetchVertexQuota({ ...scope, fetch: async (input) =>
      serviceUsage(input) ? new Response('{}', { status: 403 }) : Response.json({}) })
    expect(result).toEqual({ status: 'error', message: expect.stringContaining('403') })
  })

  it('uses the newest Monitoring point and treats an empty API page as normal', async () => {
    let monitoring = 0
    const result = await fetchVertexQuota({ ...scope, fetch: async (input) =>
      serviceUsage(input) ? new Response('{}', { status: 404 }) : Response.json(monitoring++ === 0 ? { timeSeries: [{
        metric: { labels: {} }, points: [
          { value: { int64Value: '100' }, interval: { endTime: '2026-11-29T12:00:00Z' } },
          { value: { int64Value: '10' }, interval: { endTime: '2026-11-29T11:05:00Z' } },
        ],
      }] } : {}) })
    expect(result).toMatchObject({ status: 'ok', metrics: [], usage: [{ value: 100, endTime: '2026-11-29T12:00:00Z' }] })
    expect(result).not.toHaveProperty('monitoringMessage')
  })

  it('keeps projects and sample locations identifiable, including global metrics and paginated results', async () => {
    const stamp = '2026-11-29T12:00:00Z'
    const point = (location: string, value: number) => ({
      resource: { labels: { location } }, metric: { labels: { base_model: 'gemini-4-hydrogen' } },
      points: [{ value: { int64Value: 'bad' }, interval: { endTime: stamp } },
        { value: { int64Value: String(value) }, interval: { endTime: stamp } }],
    })
    const queries: string[] = []
    const result = await fetchVertexQuota({ ...scope, location: 'us-central1', fetch: async input => {
      if (serviceUsage(input)) return new Response('{}', { status: 404 })
      const params = new URL(String(input)).searchParams
      const filter = params.get('filter') ?? ''
      queries.push(filter)
      if (filter.includes('global_generate_content_requests')) return Response.json({ timeSeries: [point('global', 8)] })
      if (filter.includes('/generate_content_requests')) {
        return Response.json(params.has('pageToken') ? { timeSeries: [point('us-central1', 12)] }
          : { timeSeries: [point('asia-east1', 97)], nextPageToken: 'more' })
      }
      return Response.json({})
    } })
    expect(queries).toHaveLength(5)
    expect(queries.every(query => query.includes('metric.type="aiplatform.googleapis.com/quota/') && query.includes('/usage"'))).toBe(true)
    expect(queries.every(query => query.includes('project = "fixture-project"'))).toBe(true)
    expect(result).toMatchObject({ status: 'ok', usage: [
      { value: 12, location: 'us-central1', endTime: stamp },
      { value: 97, location: 'asia-east1' },
      { value: 8, location: 'global' },
    ] })
  })

  it('preserves earlier samples and flags truncated pagination', async () => {
    const result = await fetchVertexQuota({ ...scope, fetch: async input => {
      if (serviceUsage(input)) return new Response('{}', { status: 404 })
      return Response.json({ nextPageToken: 'repeated' })
    } })
    expect(result).toMatchObject({ status: 'ok', monitoringMessage: expect.stringContaining('部分采样') })
  })
})

it.each(['global', 'us', 'eu', 'us-central1'])('selects matching quota resources for %s', async location => {
  const names: string[] = []
  const result = await fetchVertexQuota({ ...scope, location, fetch: async (input, init) => {
    if (!serviceUsage(input)) return Response.json({})
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    expect(headers.get('x-goog-user-project')).toBe(scope.project)
    expect(headers.get('authorization')).toBe('Bearer synthetic')
    const name = decodeURIComponent(url.pathname.split('/').pop()!)
    names.push(name)
    return Response.json({ metric: name, consumerQuotaLimits: [] })
  } })
  expect(result).toMatchObject({ status: 'ok', metrics: [] })
  const generate = location === 'us-central1' ? '' : 'global_'
  const predict = location === 'us' || location === 'eu' ? location + '_multi_region_' : generate
  expect(names.filter(n => n.startsWith('aiplatform.googleapis.com/' + generate + 'generate_content_'))).toHaveLength(3)
  expect(names.filter(n => n.startsWith('aiplatform.googleapis.com/' + predict + 'online_prediction_'))).toHaveLength(3)
})

it('retains limits and earlier samples when another Monitoring series times out', async () => {
  const timeout = new AbortController()
  const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(scope.signal).mockReturnValueOnce(timeout.signal)
  try {
    let series = 0
    const result = await fetchVertexQuota({ ...scope, fetch: async input => {
      if (serviceUsage(input)) return Response.json({ consumerQuotaLimits: [{ unit: '1/min/{project}', quotaBuckets: [{ effectiveLimit: '5' }] }] })
      if (series++ === 0) return Response.json({ timeSeries: [{ metric: {}, points: [
        { interval: { endTime: '2026-12-01T00:00:00Z' }, value: { int64Value: '2' } },
      ] }] })
      timeout.abort()
      throw new Error('private transport failure')
    } })
    expect(result).toMatchObject({ status: 'ok', metrics: expect.arrayContaining([expect.objectContaining({ limits: [{ value: 5 }] })]),
      usage: [{ value: 2 }], monitoringMessage: 'Cloud Monitoring 采样读取超时。' })
  } finally { clock.mockRestore() }
})

it('keeps HTTP errors distinct from an empty result and never forwards the error body', async () => {
  const result = await fetchVertexQuota({ ...scope, fetch: async () => new Response('private message', { status: 400 }) })
  expect(result).toEqual({ status: 'error', message: 'Service Usage HTTP 400' })
})

it.each([
  ['SERVICE_DISABLED', '未启用 Cloud Monitoring API'],
  ['BILLING_DISABLED', '启用计费'],
  ['IAM_PERMISSION_DENIED', 'monitoring.timeSeries.list'],
])('identifies %s without exposing Google error text', async (reason, expected) => {
  const result = await fetchVertexQuota({ ...scope, fetch: async input => serviceUsage(input)
    ? Response.json({ consumerQuotaLimits: [{ quotaBuckets: [{ effectiveLimit: '100' }] }] })
    : Response.json({ error: { message: 'private data', details: [{ reason }] } }, { status: 403 }) })
  expect(result).toMatchObject({ status: 'ok', monitoringMessage: expect.stringContaining(expected) })
  expect(JSON.stringify(result)).not.toContain('private data')
})

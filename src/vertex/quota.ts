const SERVICE_USAGE = 'https://serviceusage.googleapis.com/v1beta1'
const MONITORING = 'https://monitoring.googleapis.com/v3'
const SERVICE = 'aiplatform.googleapis.com'
const GENERATE_METRICS = [
  'generate_content_requests_per_minute_per_project_per_base_model',
  'generate_content_input_tokens_per_minute_per_base_model',
  'generate_content_output_tokens_per_minute_per_base_model',
]
// Monitoring time series have different names from Service Usage quota resources.
const MONITORED_METRICS = GENERATE_METRICS.slice(0, 2).flatMap(name => [
  `${SERVICE}/quota/${name}/usage`, `${SERVICE}/quota/global_${name}/usage`,
])
const MAX_MONITORING_PAGES = 3
// ADC can take 25 s of the Host's 60 s deadline. Bound each subsequent stage separately.
const QUOTA_STAGE_MS = 15_000

export interface VertexQuotaLimit {
  /** Service Usage reports -1 when this bucket has no fixed limit. */
  value: number
  dimensions?: Record<string, string>
}
export interface VertexQuotaMetric {
  metric: string
  displayName: string
  unit: string
  limits: VertexQuotaLimit[]
  truncated?: boolean
}
export interface VertexQuotaUsagePoint {
  metric: string
  location?: string
  dimensions: Record<string, string>
  value: number
  endTime: string
}
export interface VertexQuotaSnapshot {
  status: 'ok'
  fetchedAt: string
  metrics: VertexQuotaMetric[]
  usage: VertexQuotaUsagePoint[]
  monitoringMessage?: string
}
export interface VertexQuotaRequest {
  project: string
  location: string
  models?: string[]
}
export type VertexQuotaResult = VertexQuotaSnapshot | { status: 'error'; message: string }

function metricsForLocation(location: string): string[] {
  const generatePrefix = ['global', 'us', 'eu'].includes(location) ? 'global_' : ''
  const predictionPrefix = location === 'us' || location === 'eu' ? location + '_multi_region_' : generatePrefix
  return [
    ...GENERATE_METRICS.map(name => generatePrefix + name),
    predictionPrefix + 'online_prediction_requests_per_base_model',
    predictionPrefix + 'online_prediction_input_tokens_per_minute_per_base_model',
    predictionPrefix + 'online_prediction_output_tokens_per_minute_per_base_model',
  ].map(name => SERVICE + '/' + name)
}

/** 归一化模型 ID：去掉非计费维度的后缀（qcd / latest / preview / ga / exp 等）。 */
function normalizeModel(value: string): string {
  return value.toLowerCase().replace(/-(qcd|latest|preview|experimental|exp|ga)(?=-|$)/gu, '').replace(/-+/gu, '-')
    .replace(/^gemini-4-helium$/u, 'gemini-helium')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function limitValue(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^(?:-1|[0-9]+)$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

async function getJson(url: string, token: string, signal: AbortSignal, fetcher: typeof fetch, project: string): Promise<{ status: number; body: unknown }> {
  const response = await fetcher(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'x-goog-user-project': project }, signal, redirect: 'error' })
  const text = await response.text()
  let body: unknown
  try { body = JSON.parse(text) } catch { body = text }
  return { status: response.status, body }
}

function parseMetric(body: unknown, metric: string, location: string, wanted: Set<string> | undefined): VertexQuotaMetric[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.consumerQuotaLimits)) return undefined
  // A single metric can have both daily and per-minute limits. Its top-level unit is typically just "1".
  const byUnit = new Map<string, VertexQuotaMetric>()
  for (const limit of body.consumerQuotaLimits) {
    if (!isRecord(limit) || !Array.isArray(limit.quotaBuckets)) continue
    const unit = typeof limit.unit === 'string' ? limit.unit : typeof body.unit === 'string' ? body.unit : ''
    for (const bucket of limit.quotaBuckets) {
      if (!isRecord(bucket)) continue
      const value = limitValue(bucket.effectiveLimit ?? bucket.defaultLimit)
      if (value === undefined) continue
      const dimensions = isRecord(bucket.dimensions) ? bucket.dimensions : {}
      if (!Object.values(dimensions).every(dim => typeof dim === 'string')) continue
      const region = dimensions.region ?? dimensions.location
      if (region !== undefined && region !== location) continue
      const base = dimensions.base_model ?? dimensions.base_model_id_and_resolution
      if (typeof base === 'string' && wanted && !wanted.has(normalizeModel(base))) continue
      let group = byUnit.get(unit)
      if (!group) {
        group = { metric, displayName: typeof body.displayName === 'string' ? body.displayName : metric, unit, limits: [] }
        byUnit.set(unit, group)
      }
      if (group.limits.length >= 40) { group.truncated = true; break }
      group.limits.push(Object.keys(dimensions).length ? { value, dimensions: dimensions as Record<string, string> } : { value })
    }
  }
  return [...byUnit.values()]
}

function monitoringError(status: number, body: unknown): string {
  if (status !== 403) return 'Cloud Monitoring HTTP ' + status
  const error = isRecord(body) && isRecord(body.error) ? body.error : {}
  const reasons = Array.isArray(error.details) ? error.details.filter(isRecord).map(d => d.reason) : []
  if (reasons.includes('BILLING_DISABLED') || (typeof error.message === 'string' && /requires billing to be enabled/i.test(error.message))) {
    return 'Cloud Monitoring 需要项目启用计费才能读取采样（403）。'
  }
  if (reasons.includes('SERVICE_DISABLED')) return '项目未启用 Cloud Monitoring API（403）。'
  return 'Cloud Monitoring 拒绝读取采样（403），请检查 API 状态和 monitoring.timeSeries.list 权限。'
}

function latestPoint(series: unknown, metric: string): VertexQuotaUsagePoint | undefined {
  if (!isRecord(series) || !isRecord(series.metric) || !Array.isArray(series.points)) return undefined
  const labels = isRecord(series.metric.labels) ? series.metric.labels : {}
  const dimensions = Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  const resource = isRecord(series.resource) && isRecord(series.resource.labels) ? series.resource.labels : {}
  const location = typeof resource.location === 'string' && /^[a-z0-9-]{1,100}$/u.test(resource.location) ? resource.location : undefined
  // The API returns points newest first. Skip malformed points instead of inventing a timestamp.
  for (const point of series.points) {
    if (!isRecord(point) || !isRecord(point.value) || !isRecord(point.interval)) continue
    const raw = point.value.int64Value ?? point.value.doubleValue
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : typeof raw === 'number' ? raw : undefined
    const endTime = point.interval.endTime
    if (value === undefined || !Number.isFinite(value) || value < 0 || typeof endTime !== 'string' || !Number.isFinite(Date.parse(endTime))) continue
    return { metric, dimensions, value, endTime, ...(location ? { location } : {}) }
  }
  return undefined
}

async function fetchUsage(project: string, selectedLocation: string, token: string, signal: AbortSignal, fetcher: typeof fetch): Promise<{ points: VertexQuotaUsagePoint[]; message?: string }> {
  const endTime = new Date()
  const startTime = new Date(endTime.getTime() - 60 * 60_000)
  const monitoringSignal = AbortSignal.any([signal, AbortSignal.timeout(QUOTA_STAGE_MS)])
  const byMetric = await Promise.all(MONITORED_METRICS.map(async metric => {
    const points: VertexQuotaUsagePoint[] = []
    const params = new URLSearchParams({
      filter: `project = "${project}" AND metric.type="${metric}" AND resource.type="aiplatform.googleapis.com/Location"`,
      'interval.startTime': startTime.toISOString(),
      'interval.endTime': endTime.toISOString(),
      pageSize: '250',
    })
    const seen = new Set<string>()
    for (let page = 0; page < MAX_MONITORING_PAGES; page++) {
      let result: { status: number; body: unknown }
      try {
        result = await getJson(`${MONITORING}/projects/${encodeURIComponent(project)}/timeSeries?${params}`, token, monitoringSignal, fetcher, project)
      } catch {
        return { points, message: monitoringSignal.aborted ? 'Cloud Monitoring 采样读取超时。' : 'Cloud Monitoring 请求失败。' }
      }
      if (result.status === 404) break
      if (result.status !== 200) return { points, message: monitoringError(result.status, result.body) }
      if (!isRecord(result.body) || (result.body.timeSeries !== undefined && !Array.isArray(result.body.timeSeries))) {
        return { points, message: 'Cloud Monitoring 返回格式无效。' }
      }
      for (const series of Array.isArray(result.body.timeSeries) ? result.body.timeSeries : []) {
        const reading = latestPoint(series, metric)
        if (reading) points.push(reading)
      }
      const next = result.body.nextPageToken
      if (typeof next !== 'string' || next === '') break
      if (seen.has(next) || page === MAX_MONITORING_PAGES - 1) return { points, message: 'Cloud Monitoring 仅显示部分采样。' }
      seen.add(next)
      params.set('pageToken', next)
    }
    return { points }
  }))
  const all = byMetric.flatMap(result => result.points)
  all.sort((a, b) => Number(b.location === selectedLocation) - Number(a.location === selectedLocation)
    || Date.parse(b.endTime) - Date.parse(a.endTime) || (a.location ?? '').localeCompare(b.location ?? '') || a.metric.localeCompare(b.metric))
  const problems = [...new Set(byMetric.flatMap(result => result.message ? [result.message] : []))]
  if (all.length > 64 && !problems.includes('Cloud Monitoring 仅显示部分采样。')) problems.push('Cloud Monitoring 仅显示部分采样。')
  return { points: all.slice(0, 64), ...(problems.length > 0 ? { message: problems.join('；') } : {}) }
}

/**
 * 读取 Vertex AI 配额（限额）与 Cloud Monitoring 里的配额用量。
 *
 * 限额来自 Service Usage；Monitoring 展示项目内带区域标记的最新采样，不是窗口合计或剩余额度。
 */
export async function fetchVertexQuota(options: {
  project: string
  location: string
  token: string
  signal: AbortSignal
  fetch: typeof fetch
  models?: string[]
}): Promise<VertexQuotaResult> {
  const { project, location, token, signal, models, fetch: fetcher } = options
  const metricNames = metricsForLocation(location)
  const wanted = models?.length ? new Set(models.map(normalizeModel)) : undefined
  const metrics: VertexQuotaMetric[] = []
  const problems: string[] = []
  let denied = 0
  let readable = 0
  const limitsSignal = AbortSignal.any([signal, AbortSignal.timeout(QUOTA_STAGE_MS)])
  await Promise.all(metricNames.map(async (metricName) => {
    const url = `${SERVICE_USAGE}/projects/${encodeURIComponent(project)}/services/${SERVICE}/consumerQuotaMetrics/${encodeURIComponent(metricName)}?view=FULL`
    try {
      const result = await getJson(url, token, limitsSignal, fetcher, project)
      if (result.status === 401 || result.status === 403) { denied++; return }
      if (result.status === 404) return // 该指标不存在，不等同于无权限。
      if (result.status !== 200) {
        problems.push(`Service Usage HTTP ${result.status}`)
        return
      }
      const parsed = parseMetric(result.body, metricName, location, wanted)
      if (!parsed) { problems.push('Service Usage 配额返回格式无效。'); return }
      readable++
      metrics.push(...parsed)
    } catch {
      problems.push(limitsSignal.aborted ? 'Service Usage 配额读取超时。' : 'Service Usage 配额请求失败。')
    }
  }))
  if (signal.aborted) return { status: 'error', message: '配额读取已取消。' }
  if (readable === 0 && denied > 0) {
    return { status: 'error', message: 'Service Usage 拒绝读取配额（401/403），请检查凭据与项目权限。' }
  }
  if (readable === 0 && problems.length > 0) return { status: 'error', message: problems[0]! }
  if (denied > 0) problems.push('Service Usage 的部分配额指标无权读取（401/403）。')
  const usage = await fetchUsage(project, location, token, signal, fetcher)
  if (signal.aborted) return { status: 'error', message: '配额读取已取消。' }
  const message = [...new Set(problems), usage.message].filter(Boolean).join('；')
  return {
    status: 'ok',
    fetchedAt: new Date().toISOString(),
    metrics: metrics.sort((a, b) => a.metric.localeCompare(b.metric)),
    usage: usage.points,
    ...(message === '' ? {} : { monitoringMessage: message.slice(0, 300) }),
  }
}

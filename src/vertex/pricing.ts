import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { VertexUsageCost, VertexUsageSnapshot } from './usage.js'

const CATALOG_URL = 'https://cloudbilling.googleapis.com/v1/services/C7E2-9256-1C43/skus'
const PAGE_SIZE = 500
const MAX_PAGES = 80
const CATALOG_TIMEOUT_MS = 165_000
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CACHE_VERSION = 2
const MAX_CACHE_BYTES = 2 * 1024 * 1024
const MAX_MODEL_SCOPES = 8192
const CURRENCY = 'USD' // 请求显式指定币种，绝不合并不同货币的价格。

export interface VertexModelPricing {
  /** 缺省代表没有可靠单价。旧缓存的 0 也代表缺价，不代表免费。 */
  inputPerMillion?: number
  outputPerMillion?: number
  thinkingOutputPerMillion?: number
}
export interface VertexPricingSnapshot {
  status: 'ok'
  fetchedAt: string
  currency: string
  source: 'catalog' | 'cache'
  /** 键为精确模型 ID|位置；regional/none 仅保留目录概况，不能给具体位置计价。 */
  models: Record<string, VertexModelPricing>
  stale?: boolean
  refreshError?: string
  cacheWriteFailed?: boolean
  scopeLimited?: boolean
}
export type VertexPricingResult = VertexPricingSnapshot | { status: 'error'; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const modelIdPattern = /^gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/u
const endpointPattern = /^(?:global|us|eu|[a-z]+(?:-[a-z]+)+[0-9]+)$/u
const standardTextSku = /^(Gemini[ -][a-z0-9]+(?:[ .-][a-z0-9]+)*?)(?: (Global|Regional))? (Text Input|Thinking Text Output|Text Output)( \(including thinking tokens\))? - Predictions$/iu
const nonstandardModelPart = /(?:^|-)(?:batch|cach\w*|priority|flex|deferred|off-peak|storage|long|global|regional|thinking)(?:-|$)/u
const fields = ['inputPerMillion', 'outputPerMillion', 'thinkingOutputPerMillion'] as const
type PriceField = typeof fields[number]
const validPrice = (x: unknown): x is number => typeof x === 'number' && x > 0 && x <= Number.MAX_SAFE_INTEGER

/** 只认按 count 的单一 USD 费率；displayQuantity 仅用于展示。 */
function pricePerMillion(raw: Record<string, unknown>): number | undefined {
  const info = Array.isArray(raw.pricingInfo) ? raw.pricingInfo.at(-1) : undefined // chronological, latest last
  const expr = isRecord(info) ? info.pricingExpression : undefined
  if (!isRecord(expr) || expr.usageUnit !== 'count' || !Array.isArray(expr.tieredRates) || expr.tieredRates.length !== 1) return undefined
  const rate = expr.tieredRates[0]
  if (!isRecord(rate) || (rate.startUsageAmount !== undefined && rate.startUsageAmount !== 0) || !isRecord(rate.unitPrice)) return undefined
  const money = rate.unitPrice
  if (money.currencyCode !== CURRENCY) return undefined
  if (typeof money.units === 'string' && !/^\d{1,16}$/u.test(money.units)) return undefined
  const units = typeof money.units === 'string' ? Number(money.units) : money.units === undefined ? 0 : money.units
  const nanos = money.nanos === undefined ? 0 : money.nanos
  if (typeof units !== 'number' || !Number.isSafeInteger(units) || units < 0
    || typeof nanos !== 'number' || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return undefined
  const result = units * 1e6 + nanos / 1e3
  return validPrice(result) ? result : undefined
}

function regionList(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 256
    || !value.every((x): x is string => typeof x === 'string' && x.length <= 40 && endpointPattern.test(x))) return undefined
  return value
}

/** 两种地域证据取交集；Global 端点 SKU 不能转作 us/eu 端点的价格。 */
function skuScopes(raw: Record<string, unknown>, variant: string | undefined): string[] {
  const geo = raw.geoTaxonomy
  if (geo !== undefined && !isRecord(geo)) return []
  const offered = regionList(raw.serviceRegions)
  const specified = regionList(geo?.regions)
  if (!offered || !specified || (geo?.type === 'GLOBAL' && specified.length)
    || ((geo?.type === 'REGIONAL' || geo?.type === 'MULTI_REGIONAL') && !specified.length)) return []
  if (variant === 'global') {
    if (specified.some(x => x !== 'global') || (offered.length && !offered.includes('global'))) return []
    return ['global']
  }
  const named = offered.filter(x => x !== 'global')
  const exact = named.length ? named.filter(x => !specified.length || specified.includes(x)) : specified
  if (exact.length) return [...new Set(exact.filter(x => x !== 'global' || !variant))]
  if (specified.length || named.length) return [] // contradictory geography
  if (!variant && (geo?.type === 'GLOBAL' || offered.includes('global'))) return ['global']
  // 保留尚未能定位的目录项，但永不用于估算某个具体端点。
  return [variant === 'regional' ? 'regional' : 'none']
}

function hasLimitedScopes(models: Record<string, VertexModelPricing>): boolean {
  return Object.keys(models).some(key => key.endsWith('|regional') || key.endsWith('|none'))
}

/** 只认标准在线文本价；模型拼写（含后缀）、端点和分项必须相符。 */
export function parseVertexSkus(skus: unknown[]): { models: Record<string, VertexModelPricing>; currency: string } {
  const models: Record<string, VertexModelPricing> = {}
  const conflicts = new Set<string>()
  for (const raw of skus) {
    if (!isRecord(raw) || typeof raw.description !== 'string' || raw.description.length > 256) continue
    if (raw.category !== undefined && (!isRecord(raw.category) || raw.category.usageType !== 'OnDemand')) continue
    const match = standardTextSku.exec(raw.description)
    if (!match) continue
    const model = match[1]!.toLowerCase().replaceAll(' ', '-')
    if (!modelIdPattern.test(model) || nonstandardModelPart.test(model)) continue
    const component = match[3]!.toLowerCase()
    if (match[4] && component !== 'text output') continue
    const components: PriceField[] = [component === 'text input' ? 'inputPerMillion' : component === 'text output' ? 'outputPerMillion' : 'thinkingOutputPerMillion']
    if (match[4]) components.push('thinkingOutputPerMillion') // explicit inclusion; plain Text Output is not evidence
    const price = pricePerMillion(raw)
    if (price === undefined) continue
    for (const scope of skuScopes(raw, match[2]?.toLowerCase())) {
      const key = `${model}|${scope}`
      const entry = models[key] ??= {}
      for (const field of components) {
        // Conflicting SKUs must not depend on the page/order in which we observed them.
        const dimension = `${key}|${field}`
        if (entry[field] !== undefined && entry[field] !== price) { conflicts.add(dimension); delete entry[field] }
        else if (!conflicts.has(dimension)) entry[field] = price
      }
    }
  }
  for (const [key, price] of Object.entries(models)) if (!fields.some(f => validPrice(price[f]))) delete models[key]
  return { models, currency: CURRENCY }
}

export function pricingForModel(snapshot: VertexPricingSnapshot, modelId: string, location: string): VertexModelPricing | undefined {
  if (!modelIdPattern.test(modelId) || !endpointPattern.test(location)) return undefined
  const price = snapshot.models[`${modelId}|${location}`]
  return price && fields.some(f => validPrice(price[f])) ? price : undefined
}

export type VertexCostEstimate = VertexUsageCost

/** 只算有把握的分项；同一模型可以既有小计，又列在 missing（小计不是完整账单）。 */
export function estimateVertexCost(snapshot: VertexPricingSnapshot, usage: VertexUsageSnapshot, location: string, now = Date.now()): VertexCostEstimate {
  const models: Array<{ model: string; cost: number }> = []
  const missing: string[] = []
  for (const row of usage.models) {
    const { requests, reportedRequests, inputTokens, outputTokens, reasoningTokens, totalTokens, cacheReadTokens = 0 } = row.today
    if (!requests) continue // 跨午夜后，仅存在于分钟窗口的行不算作今日费用。
    const pricing = pricingForModel(snapshot, row.model, location)
    let incomplete = reportedRequests < requests || cacheReadTokens > 0 || totalTokens > inputTokens + outputTokens + reasoningTokens + cacheReadTokens
    let cost = 0
    const add = (tokens: number, rate: number | undefined) => {
      if (tokens === 0) return
      if (validPrice(rate)) cost += tokens * rate / 1e6
      else incomplete = true
    }
    // 本地计数互不重叠：输入已剔除缓存、正文输出已剔除思考。
    add(inputTokens, pricing?.inputPerMillion)
    add(outputTokens, pricing?.outputPerMillion)
    add(reasoningTokens, pricing?.thinkingOutputPerMillion)
    if (incomplete) missing.push(row.model)
    if (cost > 0 || !incomplete) models.push({ model: row.model, cost })
  }
  const sum = models.reduce((acc, x) => acc + x.cost, 0)
  const unreportedRequests = Math.max(0, usage.today.requests - usage.today.reportedRequests)
  const unpricedCacheTokens = usage.today.cacheReadTokens ?? 0
  const incomplete = missing.length > 0 || unreportedRequests > 0 || unpricedCacheTokens > 0
  return {
    currency: snapshot.currency, total: sum === 0 && incomplete ? null : sum, models, missing,
    unreportedRequests, unpricedCacheTokens, pricingFetchedAt: snapshot.fetchedAt,
    catalogStale: snapshot.stale === true || !isFresh(snapshot.fetchedAt, now),
  }
}

interface CacheFile {
  version: number
  fetchedAt: string
  currency: string
  models: Record<string, VertexModelPricing>
}

function decodeCache(raw: unknown, now: number): VertexPricingSnapshot | undefined {
  if (!isRecord(raw) || (raw.version !== 1 && raw.version !== CACHE_VERSION) || raw.currency !== CURRENCY
    || typeof raw.fetchedAt !== 'string' || !isRecord(raw.models)
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(raw.fetchedAt)) return undefined
  const time = Date.parse(raw.fetchedAt)
  const canonical = raw.fetchedAt.length === 20 ? raw.fetchedAt.slice(0, -1) + '.000Z' : raw.fetchedAt
  if (!Number.isFinite(time) || time > now || new Date(time).toISOString() !== canonical) return undefined
  const entries = Object.entries(raw.models)
  if (!entries.length || entries.length > MAX_MODEL_SCOPES) return undefined
  const models: Record<string, VertexModelPricing> = {}
  for (const [key, entry] of entries) {
    const [model, scope, extra] = key.split('|')
    if (!model || !scope || extra !== undefined || key.length > 256 || !isRecord(entry)) return undefined
    if (!modelIdPattern.test(model)) {
      // The old parser also collected non-Gemini text SKUs. They are not a reason to discard the Gemini prices.
      if (raw.version === 1) continue
      return undefined
    }
    if (scope !== 'regional' && scope !== 'none' && (raw.version === 1 ? scope !== 'global' : !endpointPattern.test(scope))) return undefined
    if (Object.keys(entry).some(k => !fields.some(f => f === k))) return undefined
    const pricing: VertexModelPricing = {}
    for (const field of fields) {
      const value = entry[field]
      if (value === undefined || (raw.version === 1 && value === 0)) continue
      if (!validPrice(value)) return undefined
      pricing[field] = value
    }
    if (fields.some(f => pricing[f] !== undefined)) models[key] = pricing
    else if (raw.version !== 1) return undefined
  }
  if (!Object.keys(models).length) return undefined
  return { status: 'ok', fetchedAt: raw.fetchedAt, currency: CURRENCY, source: 'cache', models,
    ...(hasLimitedScopes(models) ? { scopeLimited: true } : {}) }
}

/** Bound bytes before parsing and read only the opened regular file (never a symlink/FIFO). */
async function readCacheFile(path: string, now: number): Promise<VertexPricingSnapshot | undefined> {
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.size > MAX_CACHE_BYTES) return undefined
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > MAX_CACHE_BYTES || !stat.size) return undefined
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) return undefined
        offset += bytesRead
      }
      if ((await file.stat()).size !== bytes.length) return undefined
      return decodeCache(JSON.parse(bytes.toString('utf8')), now)
    } finally { await file.close() }
  } catch { return undefined }
}

async function writeCacheFile(path: string, snapshot: VertexPricingSnapshot): Promise<void> {
  const cache: CacheFile = { version: CACHE_VERSION, fetchedAt: snapshot.fetchedAt, currency: snapshot.currency, models: snapshot.models }
  const data = JSON.stringify(cache)
  if (Buffer.byteLength(data) > MAX_CACHE_BYTES) throw new Error('Pricing cache exceeds the size limit')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomUUID()}.tmp`
  const file = await open(temp, 'wx', 0o600)
  try {
    try { await file.writeFile(data, 'utf8') } finally { await file.close() }
    await rename(temp, path) // readers see either complete snapshot, including across service instances
  } catch (error) { await unlink(temp).catch(() => {}); throw error }
}

/**
 * A read only opens local data. Only a manual refresh acquires a token and calls the catalog.
 * A validated snapshot remains usable past the 24h TTL, with an explicit timestamp and stale flag.
 */
export class VertexPricingService {
  private cache?: VertexPricingSnapshot
  private loading?: Promise<VertexPricingResult>
  private reading?: Promise<void>

  constructor(private readonly options: {
    token(signal: AbortSignal): Promise<string>
    fetch: typeof fetch
    project(): string
    now?: () => number
    cacheFile?: string
    timeoutMs?: number
  }) {}

  async load(force = false): Promise<VertexPricingResult> {
    if (!force) {
      await this.restore()
      return this.current() ?? { status: 'error', message: '价格目录未加载。' }
    }
    this.loading ??= this.refresh().finally(() => { this.loading = undefined })
    return this.loading
  }

  /** No I/O. In particular, estimates re-evaluate freshness even if no load happened since expiry. */
  estimate(usage: VertexUsageSnapshot, location: string): VertexCostEstimate | undefined {
    if (this.cache === undefined) return undefined
    return estimateVertexCost(this.cache, usage, location, this.now())
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  private current(): VertexPricingSnapshot | undefined {
    if (this.cache === undefined) return undefined
    return isFresh(this.cache.fetchedAt, this.now()) ? this.cache : { ...this.cache, stale: true }
  }

  private restore(): Promise<void> | undefined {
    if (this.cache !== undefined) return
    return this.reading ??= readCacheFile(this.options.cacheFile ?? cachePath(), this.now())
      .then(disk => { this.cache ??= disk }).finally(() => { this.reading = undefined })
  }

  private async refresh(): Promise<VertexPricingResult> {
    // A cached value is only a fallback, not a successful response to this forced refresh.
    await this.restore()
    const result = await this.fetch()
    if (result.status === 'error') {
      if (!this.cache) return result
      this.cache = { ...this.cache, refreshError: result.message }
    } else {
      try { await writeCacheFile(this.options.cacheFile ?? cachePath(), result); this.cache = result }
      catch { this.cache = { ...result, cacheWriteFailed: true } }
    }
    return this.current()!
  }

  private async fetch(): Promise<VertexPricingResult> {
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? CATALOG_TIMEOUT_MS)
    try {
      const project = this.options.project()
      if (project === '') return { status: 'error', message: '请先配置 Vertex AI 项目再读取价格。' }
      const token = await this.options.token(signal)
      const skus: unknown[] = []
      let pageToken: string | undefined
      const seen = new Set<string>()
      let pages = 0
      do {
        signal.throwIfAborted()
        if (++pages > MAX_PAGES) return { status: 'error', message: '价格目录超过读取上限。' }
        const params = new URLSearchParams({ pageSize: String(PAGE_SIZE), currencyCode: CURRENCY })
        if (pageToken !== undefined) params.set('pageToken', pageToken)
        const response = await this.options.fetch(`${CATALOG_URL}?${params}`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'x-goog-user-project': project },
          signal, redirect: 'error',
        })
        if (!response.ok) return { status: 'error', message: `Billing Catalog HTTP ${response.status}` }
        const body: unknown = await response.json()
        if (!isRecord(body) || !Array.isArray(body.skus) || body.skus.length > PAGE_SIZE
          || (body.nextPageToken !== undefined && (typeof body.nextPageToken !== 'string' || body.nextPageToken.length > 4096))) return { status: 'error', message: 'Billing Catalog 返回格式无效' }
        skus.push(...body.skus)
        pageToken = typeof body.nextPageToken === 'string' && body.nextPageToken.length > 0 ? body.nextPageToken : undefined
        if (pageToken !== undefined) {
          if (seen.has(pageToken)) return { status: 'error', message: '价格目录返回了重复分页。' }
          seen.add(pageToken)
        }
      } while (pageToken !== undefined)
      signal.throwIfAborted()
      const { models, currency } = parseVertexSkus(skus)
      if (Object.keys(models).length === 0) return { status: 'error', message: 'Billing Catalog 中未找到可用的 Gemini 文本价格' }
      if (Object.keys(models).length > MAX_MODEL_SCOPES) return { status: 'error', message: '价格目录超过读取上限。' }
      return { status: 'ok', fetchedAt: new Date(this.now()).toISOString(), currency, source: 'catalog', models,
        ...(hasLimitedScopes(models) ? { scopeLimited: true } : {}) }
    } catch {
      if (signal.aborted) return { status: 'error', message: '价格目录读取超时，请重试。' }
      return { status: 'error', message: '无法读取价格目录，请检查凭据和网络。' }
    }
  }
}

function isFresh(fetchedAt: string, now: number): boolean {
  const age = now - Date.parse(fetchedAt)
  return age >= 0 && age < CACHE_TTL_MS
}

function cachePath(): string {
  return join(homedir(), '.cache', 'dsh-google-one', 'vertex-pricing.json')
}

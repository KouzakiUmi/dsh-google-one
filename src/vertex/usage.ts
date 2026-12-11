import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { reliableGeminiTotal, type GeminiUsageMetadata } from '../proxy/gemini-parts.js'
import { pacificDay, UsageLedger } from '../runtime/usage-ledger.js'

const MINUTE_MS = 60_000
const MODEL_CAP = 130
// Real Vertex publisher IDs always start with gemini-. This bucket must never be priced as a model.
const OTHER_MODELS = 'other-models'

export interface VertexUsageCounts {
  requests: number
  /** 未命中缓存的输入；缓存读取独立计数。 */
  inputTokens: number
  cacheReadTokens: number
  /** 正文/工具输出，不含下列思考 token（不同于宿主 TokenUsage.outputTokens）。 */
  outputTokens: number
  reasoningTokens: number
  /** 优先使用可信上游总量；缺失时仅累计已知且互不重叠的分项。 */
  totalTokens: number
  /** 正常结束且基本输入、输出均已报告的请求数；其余请求仍可能有部分已知 token。 */
  reportedRequests: number
}
export interface VertexRateLimitDetails {
  retryAfterMs?: number
  quotaMetric?: string
  quotaId?: string
  /** 触发 429 的限额值（上游原样返回，通常是配置上限）。 */
  quotaValue?: string
}
export interface VertexRateLimit extends VertexRateLimitDetails {
  at: string
  source: 'http' | 'sse'
  model: string | null
}
export interface VertexUsageRow {
  model: string
  minute: VertexUsageCounts
  today: VertexUsageCounts
}
export interface VertexUsageCost {
  currency: string
  total: number | null
  models: Array<{ model: string; cost: number }>
  missing: string[]
  unreportedRequests?: number
  unpricedCacheTokens?: number
  catalogStale?: boolean
  pricingFetchedAt?: string
}
export interface VertexUsageSnapshot {
  status: 'ok'
  storage?: 'persistent' | 'memory-only'
  /** 统计按太平洋日滚动（与 Google 计费/配额日一致）。 */
  pacificDay: string
  /** 本进程本次选择该范围的时间；日汇总也可含之前进程派发的请求。 */
  since: string
  minute: VertexUsageCounts
  today: VertexUsageCounts
  models: VertexUsageRow[]
  last429?: VertexRateLimit
  /** 价格目录已加载时的今日费用估算（非账单）。 */
  cost?: VertexUsageCost
}
export type VertexUsageResult = VertexUsageSnapshot | { status: 'unconfigured' | 'error' }

const counts = (): VertexUsageCounts => ({ requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, reportedRequests: 0 })
const safeAdd = (a: number, b: number): number => Math.min(Number.MAX_SAFE_INTEGER, a + b)
const isModel = (value: string | null): value is string => value !== null && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/u.test(value)

function addCounts(target: VertexUsageCounts, delta: VertexUsageCounts): void {
  target.requests = safeAdd(target.requests, delta.requests)
  target.reportedRequests = safeAdd(target.reportedRequests, delta.reportedRequests)
  target.inputTokens = safeAdd(target.inputTokens, delta.inputTokens)
  target.cacheReadTokens = safeAdd(target.cacheReadTokens, delta.cacheReadTokens)
  target.outputTokens = safeAdd(target.outputTokens, delta.outputTokens)
  target.reasoningTokens = safeAdd(target.reasoningTokens, delta.reasoningTokens)
  target.totalTokens = safeAdd(target.totalTokens, delta.totalTokens)
}

interface MinuteEntry { readonly model: string; readonly at: number; readonly day: string; receipt?: VertexUsageCounts }
interface Attempt { readonly entry: MinuteEntry }

/** Daily totals belong to the ledger. Only this process's last minute and structured 429 are volatile. */
export class VertexUsageStore {
  private rawScope = 'default'
  private identity: string | undefined
  private startedAt: number
  private latest429: VertexRateLimit | undefined
  private readonly recent = new Set<MinuteEntry>()
  // The stream owns the handle: missing receipts, errors and abandoned iterators cannot leak an inflight map.
  private active = new WeakSet<Attempt>()

  constructor(private readonly now: () => number = Date.now, private readonly ledger = new UsageLedger({ memoryOnly: true, now })) {
    this.startedAt = now()
  }

  /** Switching back restores that scope's ledger, not its old in-flight requests or transient diagnostics. */
  activate(rawScope: string): void {
    if (this.rawScope === rawScope) return
    this.rawScope = rawScope
    this.identity = undefined
    this.active = new WeakSet()
    this.startedAt = this.now()
    this.latest429 = undefined
    this.recent.clear()
  }

  /** 在实际发起 HTTP 请求的边界调用：即使响应失败也计一次请求。 */
  start(model: string | null): Attempt | undefined {
    if (!isModel(model)) return undefined
    const now = this.now()
    this.roll(now)
    const entry: MinuteEntry = { at: now, model, day: pacificDay(now) }
    const attempt: Attempt = { entry }
    this.ledger.add(this.ledgerIdentity(), entry.day, model, { requests: 1 })
    this.recent.add(entry)
    this.active.add(attempt)
    return attempt
  }

  /** Consume the final normalized host receipt exactly once. Host output includes reasoning. */
  reportUsage(attempt: Attempt | undefined, model: string, usage: TokenUsage): void {
    if (!this.isActive(attempt) || attempt.entry.model !== model) return
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, reasoningTokens = 0 } = usage
    const known = safeAdd(safeAdd(inputTokens, outputTokens), safeAdd(cacheReadTokens, cacheWriteTokens))
    this.commit(attempt, { requests: 0, reportedRequests: 1, inputTokens, cacheReadTokens,
      outputTokens: outputTokens - reasoningTokens, reasoningTokens, totalTokens: Math.max(usage.totalTokens ?? 0, known) })
  }

  /** A partial or interrupted stream may have real billable observations but never counts as a full receipt. */
  reportPartial(attempt: Attempt | undefined, metadata: GeminiUsageMetadata): void {
    if (!this.isActive(attempt)) return
    const { promptTokenCount = 0, cachedContentTokenCount: cacheReadTokens = 0, candidatesTokenCount: outputTokens = 0,
      thoughtsTokenCount: reasoningTokens = 0 } = metadata
    const inputTokens = Math.max(0, promptTokenCount - cacheReadTokens)
    const known = safeAdd(safeAdd(inputTokens, cacheReadTokens), safeAdd(outputTokens, reasoningTokens))
    this.commit(attempt, { requests: 0, reportedRequests: 0, inputTokens, cacheReadTokens, outputTokens, reasoningTokens,
      totalTokens: reliableGeminiTotal(metadata) ?? known })
  }

  finish(attempt: Attempt | undefined): void {
    if (attempt !== undefined) this.active.delete(attempt)
  }

  record429(attempt: Attempt | undefined, source: VertexRateLimit['source'], details: VertexRateLimitDetails): void {
    if (!this.isActive(attempt)) return
    const at = new Date(this.now()).toISOString()
    if (this.latest429 !== undefined && this.latest429.at > at) return
    this.latest429 = { at, source, model: attempt.entry.model, ...details }
  }

  snapshot(): VertexUsageSnapshot {
    const now = this.now()
    this.roll(now)
    const day = pacificDay(now)
    const today = counts(), minute = counts()
    const byModel = new Map<string, VertexUsageRow>()
    const row = (model: string) => {
      let item = byModel.get(model)
      if (item === undefined) { item = { model, today: counts(), minute: counts() }; byModel.set(model, item) }
      return item
    }
    // Re-read rather than memoizing: another live Host can add to the same identity/day.
    for (const record of this.ledger.readDay(this.ledgerIdentity(), day)) {
      addCounts(today, record)
      addCounts(row(record.model || OTHER_MODELS).today, record)
    }
    const namedToday = byModel.has(OTHER_MODELS) ? new Set(byModel.keys()) : undefined
    for (const item of this.recent) {
      const minuteModel = namedToday !== undefined && item.day === day && !namedToday.has(item.model) ? OTHER_MODELS : item.model
      const perModel = row(minuteModel).minute
      minute.requests = safeAdd(minute.requests, 1)
      perModel.requests = safeAdd(perModel.requests, 1)
      if (item.receipt !== undefined) { addCounts(minute, item.receipt); addCounts(perModel, item.receipt) }
    }
    const models = [...byModel.values()].sort((a, b) => b.today.requests - a.today.requests || b.minute.requests - a.minute.requests || a.model.localeCompare(b.model))
    if (models.length > MODEL_CAP) {
      // The day already has a bounded ledger. Extra minute-only models (e.g. across midnight) still count.
      const other = row(OTHER_MODELS)
      const named = models.filter(item => item !== other)
      for (const omitted of named.slice(MODEL_CAP - 1)) {
        addCounts(other.minute, omitted.minute)
        addCounts(other.today, omitted.today)
      }
      models.length = 0
      models.push(...named.slice(0, MODEL_CAP - 1), other)
    }
    return {
      status: 'ok', storage: this.ledger.storage, pacificDay: day,
      since: new Date(this.startedAt).toISOString(), minute, today, models,
      ...(this.latest429 === undefined ? {} : { last429: { ...this.latest429 } }),
    }
  }

  private isActive(attempt: Attempt | undefined): attempt is Attempt {
    return attempt !== undefined && this.active.has(attempt)
  }

  private ledgerIdentity(): string {
    // Mounting, selecting a route or changing configuration must not open/create a ledger.
    return this.identity ??= this.ledger.identity('vertex', this.rawScope)
  }

  private commit(attempt: Attempt, receipt: VertexUsageCounts): void {
    if (attempt.entry.receipt !== undefined || !Object.values(receipt).every(n => Number.isSafeInteger(n) && n >= 0)) return
    // Dispatch and receipt must share a day, even when the response arrives after Pacific midnight.
    this.ledger.add(this.ledgerIdentity(), attempt.entry.day, attempt.entry.model, receipt)
    attempt.entry.receipt = receipt
  }

  private roll(now: number): void {
    for (const entry of this.recent) {
      if (entry.at > now - MINUTE_MS) break
      this.recent.delete(entry)
    }
  }
}

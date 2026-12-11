import { pacificDay, UsageLedger, USAGE_MODEL_CAP } from '../runtime/usage-ledger.js'

const MINUTE_MS = 60_000
const CREDENTIAL_TTL_MS = 48 * 60 * MINUTE_MS
export const AISTUDIO_MINUTE_CAP = 4096
export const AISTUDIO_MODEL_CAP = USAGE_MODEL_CAP.aistudio

export interface AistudioUsageCounts {
  requests: number
  inputTokens: number | null
  reportedRequests: number
}
export interface AistudioRateLimitDetails {
  retryAfterMs?: number
  quotaFailure?: true
  /** 上游在 429 详情里报告的配额指标 / 限额 ID / 限额值。 */
  quotaMetric?: string
  quotaId?: string
  quotaValue?: string
}
export interface AistudioRateLimit extends AistudioRateLimitDetails {
  at: string
  source: 'http' | 'sse'
  model: string | null
}
export interface AistudioUsageRow {
  model: string | null
  minute: AistudioUsageCounts
  today: AistudioUsageCounts
}
export interface AistudioUsageSnapshot {
  status: 'ok'
  pacificDay: string
  storage?: UsageLedger['storage']
  minute: AistudioUsageCounts
  today: AistudioUsageCounts
  /** Omitted early-minute records after high traffic; daily totals remain intact. */
  minuteTruncated: boolean
  models: AistudioUsageRow[]
  last429?: AistudioRateLimit
}
export type AistudioUsageResult = AistudioUsageSnapshot | { status: 'unconfigured' | 'error' }

interface Attempt {
  readonly sequence: number
  readonly epoch: symbol
  readonly digest: string
  readonly at: number
  readonly model: string | null
  readonly day: string
  input?: number
}

const counts = (): AistudioUsageCounts => ({ requests: 0, inputTokens: null, reportedRequests: 0 })
const safeAdd = (a: number, b: number): number => Math.min(Number.MAX_SAFE_INTEGER, a + b)
function add(target: AistudioUsageCounts, input?: number): void {
  target.requests = safeAdd(target.requests, 1)
  if (input === undefined) return
  target.reportedRequests = safeAdd(target.reportedRequests, 1)
  target.inputTokens = safeAdd(target.inputTokens ?? 0, input)
}

/** The ledger owns daily totals. Only the current credential's minute window and latest 429 live here. */
export class AistudioUsageStore {
  private digest: string | undefined
  private epoch = Symbol()
  private sequence = 0
  private lastActivity = 0
  private latest429: AistudioRateLimit | undefined
  private readonly minute = new Map<number, Attempt>()
  private minuteDroppedAt = -Infinity

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ledger = new UsageLedger({ memoryOnly: true, now }),
  ) {}

  fingerprint(key: string): string {
    return this.ledger.identity('aistudio', key)
  }

  /** Rebinding can cancel operations even before the new actual key is known. */
  invalidateAttempts(): void {
    this.epoch = Symbol()
  }

  activate(digest: string | undefined): void {
    const now = this.now()
    if (this.digest === digest && (digest === undefined || now - this.lastActivity < CREDENTIAL_TTL_MS)) return
    this.invalidateAttempts()
    this.digest = digest
    this.lastActivity = now
    this.latest429 = undefined
    this.minute.clear()
    this.minuteDroppedAt = -Infinity
  }

  /** Insert only at the actual HTTP client dispatch boundary. */
  start(digest: string, wireModel: string | null): Attempt | undefined {
    if (digest !== this.digest) return undefined
    const at = this.now()
    this.expireMinute(at)
    this.lastActivity = at
    const model = wireModel !== null && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/u.test(wireModel) ? wireModel : null
    const day = pacificDay(at)
    const attempt: Attempt = { sequence: ++this.sequence, epoch: this.epoch, digest, at, model, day }
    this.ledger.add(digest, day, model ?? '', { requests: 1 })
    this.minute.set(attempt.sequence, attempt)
    if (this.minute.size > AISTUDIO_MINUTE_CAP) {
      const oldest = this.minute.values().next().value!
      this.minute.delete(oldest.sequence)
      this.minuteDroppedAt = Math.max(this.minuteDroppedAt, oldest.at)
    }
    return attempt
  }

  reportInput(attempt: Attempt, input: number): void {
    if (!this.isCurrent(attempt, this.now()) || !Number.isSafeInteger(input) || input < 0 || input === attempt.input) return
    // promptTokenCount is cumulative and includes cached input. Missing frames never call here;
    // the first explicit zero still acknowledges one request. Midnight does not move the request.
    this.ledger.add(attempt.digest, attempt.day, attempt.model ?? '', {
      reportedRequests: attempt.input === undefined ? 1 : 0,
      inputTokens: input - (attempt.input ?? 0),
    })
    attempt.input = input
  }

  record429(attempt: Attempt, source: AistudioRateLimit['source'], details: AistudioRateLimitDetails, observedAt = this.now()): void {
    if (!this.isCurrent(attempt, this.now())) return
    const at = new Date(observedAt).toISOString()
    if (this.latest429 !== undefined && this.latest429.at > at) return
    this.latest429 = { at, source, model: attempt.model, ...details }
    this.lastActivity = this.now()
  }

  private isCurrent(attempt: Attempt, now: number): boolean {
    return attempt.epoch === this.epoch && attempt.digest === this.digest && now - this.lastActivity < CREDENTIAL_TTL_MS
  }

  snapshot(): AistudioUsageSnapshot {
    const now = this.now()
    this.expireMinute(now)
    const day = pacificDay(now)
    const byModel = this.dayCounts(day)
    const today = counts()
    for (const row of byModel.values()) {
      today.requests = safeAdd(today.requests, row.requests)
      today.reportedRequests = safeAdd(today.reportedRequests, row.reportedRequests)
      if (row.inputTokens !== null) today.inputTokens = safeAdd(today.inputTokens ?? 0, row.inputTokens)
    }
    const minute = counts()
    const recent = new Map<string | null, AistudioUsageCounts>()
    // Use the same bounded model buckets as the ledger, including across Pacific midnight.
    // Only snapshots read these rows (once per day in the minute), never the dispatch hot path.
    const days = new Map([[day, byModel]])
    for (const event of this.minute.values()) {
      // After a wall-clock rollback insertion order is not timestamp order; exclude both edges.
      if (event.at <= now - MINUTE_MS || event.at > now) continue
      add(minute, event.input)
      let buckets = days.get(event.day)
      if (buckets === undefined) { buckets = this.dayCounts(event.day); days.set(event.day, buckets) }
      const model = buckets.has(event.model) ? event.model : null
      let row = recent.get(model)
      if (row === undefined) { row = counts(); recent.set(model, row) }
      add(row, event.input)
    }
    const models = [...new Set([...byModel.keys(), ...recent.keys()])].map(model => ({
      model, minute: recent.get(model) ?? counts(), today: byModel.get(model) ?? counts(),
    })).sort((a, b) => b.today.requests - a.today.requests || b.minute.requests - a.minute.requests || (a.model ?? '').localeCompare(b.model ?? ''))
    return { status: 'ok', pacificDay: day, storage: this.ledger.storage, minute, today, models,
      minuteTruncated: this.minuteDroppedAt > now - MINUTE_MS && this.minuteDroppedAt <= now,
      ...(this.latest429 === undefined ? {} : { last429: { ...this.latest429 } }),
    }
  }

  private expireMinute(now: number): void {
    for (const [id, event] of this.minute) {
      if (event.at > now - MINUTE_MS) break
      this.minute.delete(id)
    }
  }

  private dayCounts(day: string): Map<string | null, AistudioUsageCounts> {
    const result = new Map<string | null, AistudioUsageCounts>()
    if (this.digest !== undefined) {
      for (const { model, requests, reportedRequests, inputTokens } of this.ledger.readDay(this.digest, day)) {
        result.set(model || null, { requests, reportedRequests, inputTokens: reportedRequests === 0 ? null : inputTokens })
      }
    }
    return result
  }
}

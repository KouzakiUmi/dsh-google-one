import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { AdapterPreparedCall, AdapterRequestOptions } from '../adapter/request-options.js'
import { buildGeminiPayload } from '../adapter/gemini-payload.js'
import { assembleGeminiStream, createGeminiBlockAssembler } from '../proxy/gemini-stream.js'
import { reportsContextWindowExceeded, type GeminiUsageMetadata } from '../proxy/gemini-parts.js'
import { ProxyTransportError, readProxyText } from '../proxy/transport.js'
import { llmError } from '../runtime/llm-error.js'
import { ProxyConfigError } from '../runtime/proxy-env.js'
import { filterConfiguredVertexModelsForLocation, listConfiguredVertexModels } from './catalog.js'
import { discoverVertexModels } from './discovery.js'
import { resolveVertexScope } from './environment.js'
import type { VertexRateLimitDetails, VertexUsageStore } from './usage.js'
import { validVertexScope, vertexWireCatalogId, vertexStreamUrl, VERTEX_LABEL, VERTEX_PROVIDER_ID } from './endpoints.js'
import type { VertexTarget } from './endpoints.js'
import { vertexReplayBlocks, vertexReplayState } from './replay.js'
import type { VertexSettingsBus } from './settings-bus.js'

const BLOCKS = createGeminiBlockAssembler({ label: VERTEX_LABEL, idPrefix: VERTEX_PROVIDER_ID })
const { finishChunk, mapFinishReason, safeProviderErrorCode } = BLOCKS
const HEADER_TIMEOUT_MS = 60_000
// 限流重试：有界次数、指数退避加抖动；上游 RetryInfo / Retry-After 建议优先但截断。
// 重试只在任何内容块发出之前进行；流已开始输出后不重试，避免重复文本。
// Vertex 的账号级限流经常以 403 形式返回：按用户口径统一走线性分钟退避，
// 第一次失败等 1 分钟，每次再失败递增 1 分钟；HTTP 429 走上游建议的短退避。
const MAX_FORBIDDEN_RETRIES = 3
const MAX_429_RETRIES = 2
const FORBIDDEN_STEP_MS = 60_000
const RETRY_BASE_MS = 2_000
const RETRY_CAP_MS = 30_000
const RETRY_HINT_CAP_MS = 120_000

interface VertexAdapterOptions {
  settings: VertexSettingsBus
  token(signal: AbortSignal): Promise<string>
  fetch: typeof fetch
  dispatch?: (input: string, init: RequestInit, onDispatch: () => void) => Promise<Response>
  usage: VertexUsageStore
  /** Host-only credential source/configuration locator. Never an access token or credential document. */
  usageIdentity(): string
}

type VertexModel = ReturnType<typeof listConfiguredVertexModels>[number]
type UsageAttempt = ReturnType<VertexUsageStore['start']>
interface Selection { target: VertexTarget; model: LlmResolvedModelInfo; controls: VertexModel['controls']; generation: AbortSignal }

export class VertexAdapter extends LlmAdapter {
  private identity = ''
  private generation = new AbortController()
  private disposed = false

  constructor(private readonly options: VertexAdapterOptions) { super() }

  /** A scope transition invalidates prior selections, even if settings later return to the original scope. */
  syncScope(scope = this.scope()): void {
    const settings = this.options.settings
    const usageScope = JSON.stringify([scope.project, scope.location, this.options.usageIdentity()])
    const key = JSON.stringify([settings.enabled(), usageScope, settings.proxySettings()])
    if (key === this.identity || this.disposed) return
    this.generation.abort()
    this.generation = new AbortController()
    this.identity = key
    this.options.usage.activate(usageScope)
  }

  dispose(): void { this.disposed = true; this.generation.abort() }

  override providerInfo(provider: string): LlmProviderInfo {
    if (provider !== VERTEX_PROVIDER_ID) throw llmError('未知的 Vertex AI 路由', 'NO_ADAPTER')
    return { id: VERTEX_PROVIDER_ID, name: 'Vertex AI' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    this.providerInfo(provider)
    const { settings } = this.options
    if (this.disposed || !settings.enabled() || !validVertexScope(this.scope())) return []
    const served = filterConfiguredVertexModelsForLocation(this.catalog(), this.scope().location)
    return served.filter(entry => entry.enabled).map(({ controls, resolvedContextWindow, ...entry }) => ({ ...entry, id: vertexWireCatalogId(entry.id) }))
  }

  /** Explicit refresh only; Model Garden candidates never auto-register in the model selector. */
  async discoverModels(): Promise<readonly string[]> {
    const { scope, generation } = this.activeScope()
    const checkScope = () => {
      this.syncScope()
      if (generation.aborted) throw llmError('Vertex AI 配置已变更，模型目录请求已取消', 'CANCELLED')
    }
    try {
      const token = await this.options.token(generation)
      checkScope()
      const models = await discoverVertexModels({ project: scope.project, location: scope.location, token, signal: generation, fetch: this.options.fetch, checkScope })
      checkScope()
      return models
    } catch (error) {
      checkScope()
      throw vertexError(error)
    }
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.select(provider, model).model
  }

  override async prepareCall(provider: string, model: string): Promise<AdapterPreparedCall> {
    const selection = this.select(provider, model)
    return { model: selection.model, stream: options => this.streamSelection(options, selection) }
  }

  override async *stream(options: AdapterRequestOptions): AsyncIterable<StreamChunk> {
    yield* this.streamSelection(options, this.select(options.provider, options.model))
  }

  private scope() {
    const { settings } = this.options
    return resolveVertexScope(settings.project(), settings.location())
  }

  private activeScope() {
    const scope = this.scope()
    this.syncScope(scope)
    if (this.disposed || !this.options.settings.enabled()) throw llmError('Vertex AI 路由未启用', 'NO_ADAPTER')
    if (!validVertexScope(scope)) throw llmError('请配置有效的 Vertex AI 项目和区域', 'INVALID_ARGS')
    return { scope, generation: this.generation.signal }
  }

  private catalog() {
    const { settings } = this.options
    return listConfiguredVertexModels(settings.models(), settings.modelSettings().modelOverrides)
  }

  private select(provider: string, id: string): Selection {
    this.providerInfo(provider)
    const { scope, generation } = this.activeScope()
    const entry = this.catalog().find(item => vertexWireCatalogId(item.id) === vertexWireCatalogId(id))
    if (entry === undefined) throw llmError('Vertex AI 模型未配置或映射的文本对话模型 ID 无效', 'INVALID_MODEL')
    const model: LlmResolvedModelInfo = {
      provider, id, name: entry.name, inputModalities: ['text'],
      ...(entry.resolvedContextWindow === undefined ? {} : { context: { contextWindow: entry.resolvedContextWindow } }),
      ...(entry.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: entry.defaultMaxTokens }),
      ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
    }
    return { target: { ...scope, model: id, wireModel: entry.upstreamId }, model, controls: entry.controls, generation }
  }

  private async *streamSelection(options: AdapterRequestOptions, { target, controls, generation }: Selection): AsyncGenerator<StreamChunk> {
    if (options.provider !== VERTEX_PROVIDER_ID || options.model !== target.model) throw llmError('Vertex AI 请求与已准备模型不匹配', 'INVALID_MODEL')
    this.syncScope()
    const signal = options.signal === undefined ? generation : AbortSignal.any([generation, options.signal])
    const transport = new AbortController()
    const requestSignal = AbortSignal.any([signal, transport.signal])
    let attempt: UsageAttempt
    let observed: GeminiUsageMetadata | undefined
    let normalized: TokenUsage | undefined
    const { usage } = this.options
    const onAbort = () => settle(false)
    const settle = (complete: boolean) => {
      if (attempt === undefined) return
      requestSignal.removeEventListener('abort', onAbort)
      if (complete && normalized !== undefined) usage.reportUsage(attempt, target.wireModel, normalized)
      else if (observed !== undefined) usage.reportPartial(attempt, observed)
      usage.finish(attempt)
      attempt = undefined
    }
    try {
      if (signal.aborted) { yield finishChunk('aborted', 'CANCELLED'); return }
      const request = buildGeminiPayload(options, { label: VERTEX_LABEL, controls, replayBlocks: (message, kinds) => vertexReplayBlocks(message, kinds, target) })
      const token = await this.options.token(signal)
      this.syncScope()
      if (signal.aborted) { yield finishChunk('aborted', 'CANCELLED'); return }
      const url = vertexStreamUrl(target)
      let response: Response | undefined
      let analysis: VertexErrorAnalysis | undefined
      for (let rejection = 0; ; rejection++) {
        response = await this.post(url, token, target, request, transport, requestSignal, () => {
          this.syncScope()
          requestSignal.throwIfAborted()
          attempt = usage.start(target.wireModel)
          // Seal any observation already made, even if a cancelled consumer never resumes the iterator.
          if (attempt !== undefined) requestSignal.addEventListener('abort', onAbort, { once: true })
        })
        if (requestSignal.aborted) {
          void response.body?.cancel().catch(() => undefined)
          signal.throwIfAborted()
          throw llmError('等待 Vertex AI 响应超时', 'TIMEOUT')
        }
        if (response.ok) break
        // 错误体只能读取一次：429 / 403 的统一分析同时服务重试判定与错误分类。
        if (response.status === 429 || response.status === 403) analysis = await analyzeVertexError(response, requestSignal)
        if (analysis?.details !== undefined && !requestSignal.aborted) usage.record429(attempt, 'http', analysis.details)
        const retryCap = response.status === 403 ? MAX_FORBIDDEN_RETRIES : MAX_429_RETRIES
        if (!retryableRateLimit(response.status, analysis) || rejection >= retryCap) {
          throw await statusError(response, requestSignal, analysis)
        }
        // 尚未收到任何内容帧，重发是幂等的；被拒绝的派发仍计一次请求。
        usage.finish(attempt)
        attempt = undefined
        await sleep(rateLimitDelayMs(response.status, analysis, rejection), requestSignal)
        this.syncScope()
        requestSignal.throwIfAborted()
      }
      for await (const chunk of streamResponse(response, requestSignal, target, attempt, usage, metadata => { observed = metadata })) {
        if (chunk.type === 'usage') normalized = chunk.usage
        if (chunk.type === 'finish') settle(!requestSignal.aborted && chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted')
        yield chunk
      }
    } catch (error) {
      settle(false)
      if (signal.aborted) { yield finishChunk('aborted', 'CANCELLED'); return }
      throw vertexError(error)
    } finally {
      // Handles parser/network failures and a consumer breaking out of the async iterator.
      settle(false)
      transport.abort()
    }
  }

  private async post(url: string, token: string, target: VertexTarget, payload: Record<string, unknown>, transport: AbortController, signal: AbortSignal, onDispatch: () => void): Promise<Response> {
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; transport.abort() }, HEADER_TIMEOUT_MS)
    try {
      const init: RequestInit = {
        method: 'POST', redirect: 'error', signal,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          // 用户 ADC 必须带 quota project，否则 aiplatform 返回 403
          // 「requires a quota project」（与 discovery.ts 同口径）。
          'x-goog-user-project': target.project,
        },
        body: JSON.stringify(payload),
      }
      if (this.options.dispatch !== undefined) return await this.options.dispatch(url, init, onDispatch)
      onDispatch()
      return await this.options.fetch(url, init)
    } catch (error) {
      if (timedOut) throw llmError('等待 Vertex AI 响应超时', 'TIMEOUT')
      throw error
    } finally { clearTimeout(timer) }
  }
}

async function* streamResponse(response: Response, signal: AbortSignal, target: VertexTarget, attempt: UsageAttempt, usage: VertexUsageStore,
  onUsageMetadata: (metadata: GeminiUsageMetadata) => void): AsyncGenerator<StreamChunk> {
  let limitedFrame = false
  const { finish, eventError, states, sawDone } = yield* assembleGeminiStream(response, {
    signal, sse: { signal, idleTimeoutMs: 240_000, totalTimeoutMs: 600_000, maxBytes: 64 * 1024 * 1024, maxFrameBytes: 2 * 1024 * 1024 },
    blocks: BLOCKS, hasEmitted: { value: false }, label: VERTEX_LABEL, onUsageMetadata,
    onEventData: (data) => {
      if (signal.aborted) return
      const details = inspectVertexRateLimit(data)
      if (details === undefined) return
      limitedFrame = true
      if (attempt !== undefined) usage.record429(attempt, 'sse', details)
    },
  })
  if (signal.aborted) { yield finishChunk('aborted', 'CANCELLED'); return }
  if (eventError !== undefined) {
    const code = limitedFrame ? 'RATE_LIMIT' : eventError.contextWindowExceeded === true ? CONTEXT_WINDOW_EXCEEDED_CODE : safeProviderErrorCode(eventError.code, eventError.status)
    yield finishChunk('error', code, eventError.status)
    return
  }
  const reason = mapFinishReason(finish)
  if (reason === 'error') {
    const known = new Set(['SAFETY', 'BLOCKLIST', 'ERROR', 'RECITATION', 'PROHIBITED_CONTENT', 'SPII', 'MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'OTHER'])
    yield finishChunk('error', finish !== undefined && known.has(finish) ? finish : 'UPSTREAM')
    return
  }
  if (states.length === 0) { yield finishChunk('error', 'EMPTY_RESPONSE'); return }
  if (finish === undefined && !sawDone) throw llmError('Vertex AI 响应流在完成标记之前结束', 'TRANSPORT')
  yield finishChunk(reason === 'stop' && states.some(state => state.kind === 'tool-call') ? 'tool-calls' : reason,
    'STOP', undefined, vertexReplayState(target, states))
}

interface VertexErrorAnalysis {
  details?: VertexRateLimitDetails
  gate?: 'billing' | 'iam'
}

/**
 * 一次性读取并解析 429 / 403 的错误体：配额详情（QuotaFailure / RetryInfo /
 * Retry-After）与 403 的权限门禁分类共用同一份结果，错误体不会被重复消费。
 * 上游原话绝不进入返回值。
 */
async function analyzeVertexError(response: Response, signal: AbortSignal): Promise<VertexErrorAnalysis | undefined> {
  try {
    const text = await readProxyText(response, { signal, maxBytes: 64 * 1024, totalTimeoutMs: 5_000 })
    const raw: unknown = JSON.parse(text)
    const error = isRecord(raw) && isRecord(raw.error) ? raw.error : undefined
    const analysis: VertexErrorAnalysis = {}
    let has = false
    const details = parseQuotaDetails(error)
    if (details !== undefined) { analysis.details = details; has = true }
    const header = response.headers.get('retry-after')
    if (analysis.details === undefined && header !== null && /^\d{1,10}$/u.test(header)) {
      analysis.details = { retryAfterMs: Number(header) * 1000 }
      has = true
    }
    const message = error !== undefined && typeof error.message === 'string' ? error.message : undefined
    if (message !== undefined) {
      if (/eligible paid billing account/u.test(message)) { analysis.gate = 'billing'; has = true }
      else if (/aiplatform\.endpoints\.predict/u.test(message)) { analysis.gate = 'iam'; has = true }
    }
    return has ? analysis : {}
  } catch { return undefined }
}

/**
 * 该 HTTP 拒绝是否值得延迟重试：
 * - 429 是明确的限流，总是重试；
 * - 403 在 Vertex 上多是账号级限流，除确定性权限门禁（账单资格、IAM）外一律按限流重试。
 * 权限门禁重试不会成功，直接报错让用户修正配置。
 */
function retryableRateLimit(status: number, analysis: VertexErrorAnalysis | undefined): boolean {
  if (status === 429) return true
  if (status === 403) return analysis?.gate === undefined
  return false
}

/**
 * 重试前的等待时间：
 * - 403（账号级限流）按线性分钟递增：第 1/2/3 次失败后分别等 1/2/3 分钟；
 * - 429 优先上游 RetryInfo / Retry-After 建议（截断），否则 2 秒起的短指数退避。
 */
function rateLimitDelayMs(status: number, analysis: VertexErrorAnalysis | undefined, rejection: number): number {
  if (status === 403) return FORBIDDEN_STEP_MS * (rejection + 1)
  const hint = analysis?.details?.retryAfterMs
  if (hint !== undefined && hint > 0) return Math.min(hint, RETRY_HINT_CAP_MS)
  return Math.min(RETRY_BASE_MS * 2 ** rejection, RETRY_CAP_MS)
}

/** 可中断的延迟等待：取消、范围切换或宿主终止信号都会立即结束等待。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function statusError(response: Response, signal: AbortSignal, analysis?: VertexErrorAnalysis): Promise<LlmError> {
  const status = response.status
  if (status === 400) {
    try {
      const text = await readProxyText(response, { signal, maxBytes: 32 * 1024, totalTimeoutMs: 5_000 })
      const raw: unknown = JSON.parse(text)
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && reportsContextWindowExceeded(raw as Record<string, unknown>)) {
        return llmError('上下文超出 Vertex AI 模型容量', CONTEXT_WINDOW_EXCEEDED_CODE, { status })
      }
    } catch { /* Use HTTP status if the error body is unavailable, oversized or not JSON. */ }
  }
  if (status === 403) {
    if (analysis?.gate === 'billing') return llmError('Vertex AI 上游错误（403）；该模型要求合格的付费账单账号，当前账单账号不符合条件', 'FORBIDDEN', { status })
    if (analysis?.gate === 'iam') return llmError('Vertex AI 上游错误（403）；当前账号缺少 Vertex AI 使用权限，请授予 roles/aiplatform.user', 'FORBIDDEN', { status })
    // 其他 403 已按账号级限流重试到上限：告诉用户这是限流而不是权限配置错误。
    return llmError('Vertex AI 上游错误（403）；账号级限流在多次延迟重试后仍未解除，请稍后再试或检查项目配额', 'RATE_LIMIT', { status })
  }
  const detail = status === 401 ? '；请检查应用默认凭据' : status === 403 ? '；请检查项目 IAM 权限与 Vertex AI API'
    : status === 404 ? '；请检查模型 ID 与项目所选区域' : ''
  return llmError(`Vertex AI 上游错误（${status}）${detail}`, status === 404 ? 'INVALID_MODEL' : safeProviderErrorCode(undefined, status), { status })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从 google.rpc.Error 详情中提取配额信息（quotaMetric / quotaId / quotaValue / RetryInfo）。 */
function parseQuotaDetails(error: Record<string, unknown> | undefined): VertexRateLimitDetails | undefined {
  if (error === undefined || !Array.isArray(error.details)) return undefined
  let result: VertexRateLimitDetails | undefined
  for (const raw of error.details.slice(0, 32)) {
    if (!isRecord(raw)) continue
    if (raw['@type'] === 'type.googleapis.com/google.rpc.RetryInfo' && typeof raw.retryDelay === 'string'
      && /^\d{1,12}(?:\.\d{1,9})?s$/u.test(raw.retryDelay)) {
      const ms = Math.ceil(Number(raw.retryDelay.slice(0, -1)) * 1000)
      if (Number.isSafeInteger(ms) && ms >= 0) result = { retryAfterMs: ms, ...result }
    }
    if (raw['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure' && Array.isArray(raw.violations)) {
      for (const violation of raw.violations.slice(0, 8)) {
        if (!isRecord(violation)) continue
        result ??= {}
        if (typeof violation.quotaMetric === 'string') result.quotaMetric = violation.quotaMetric.slice(0, 300)
        if (typeof violation.quotaId === 'string') result.quotaId = violation.quotaId.slice(0, 200)
        if (typeof violation.quotaValue === 'string') result.quotaValue = violation.quotaValue.slice(0, 50)
      }
    }
  }
  return result
}

/** SSE 帧内 error.details 的配额详情。 */
function inspectVertexRateLimit(data: string): VertexRateLimitDetails | undefined {
  try {
    const raw: unknown = JSON.parse(data)
    if (!isRecord(raw)) return undefined
    const error = isRecord(raw.error) ? raw.error : isRecord(raw.response) && isRecord(raw.response.error) ? raw.response.error : undefined
    return parseQuotaDetails(error)
  } catch { return undefined }
}

function vertexError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof ProxyConfigError) return llmError('Vertex AI 代理配置或传输初始化失败', 'AGY_INVALID_PROXY')
  if (error instanceof ProxyTransportError) {
    if (error.code === 'timeout') return llmError('Vertex AI 响应流超时', 'TIMEOUT')
    if (error.code === 'response-too-large' || error.code === 'frame-too-large') return llmError('Vertex AI 响应超出读取预算', 'REQUEST_LIMIT')
    if (error.code === 'invalid-response' || error.code === 'protocol-drift') return llmError('Vertex AI 响应流格式无效', 'PROTOCOL_DRIFT')
  }
  return llmError('Vertex AI 网络请求失败', 'TRANSPORT')
}

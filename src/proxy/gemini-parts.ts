/**
 * Gemini 响应解析：SSE 事件 → 结构化 parts / usage / finish。
 *
 * 供 aistudio 与 vertex 两条标准 Gemini 路由共享；与任何线身份、会话存储、
 * 请求构造无关。
 */
import { safeGeminiSignature } from '../adapter/gemini-signature.js'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'

// ------------------------------------------------------------- 响应解析

export interface ProxyProviderPart {
  kind: 'text' | 'reasoning' | 'tool-call'
  text?: string
  name?: string
  id?: string
  arguments?: string
  /** 对象参数代表一条完整调用；字符串参数仍可分片追加。 */
  argumentsComplete?: boolean
  signature?: string
  /** A trailing signature without a new content part belongs to the open block. */
  signatureOnly?: boolean
}

export interface ProxyProviderEvent {
  parts: readonly ProxyProviderPart[]
  usageMetadata?: GeminiUsageMetadata
  finish?: string
  error?: { status?: number; code?: string; contextWindowExceeded?: boolean; message?: string }
}

/** Sparse cumulative counters from Google. Missing is distinct from an explicit zero. */
export interface GeminiUsageMetadata {
  readonly promptTokenCount?: number
  readonly cachedContentTokenCount?: number
  readonly candidatesTokenCount?: number
  readonly thoughtsTokenCount?: number
  readonly totalTokenCount?: number
}

const MAX_PROVIDER_PARTS = 4096

/** 解析一条 SSE data（兼容 `)]}'` 前缀与多种响应包裹形态）；label 参数化错误措辞。 */
export function parseProxyProviderEvent(data: string, label = '代理模式'): ProxyProviderEvent {
  const normalized = data.trim().replace(/^\)\]\}'(?:\r?\n)?/u, '')
  let value: unknown
  try { value = JSON.parse(normalized) as unknown } catch {
    throw llmError(`${label}响应包含非法 JSON`, 'PROTOCOL_DRIFT')
  }
  if (!isRecord(value)) throw llmError(`${label}响应事件不是对象`, 'PROTOCOL_DRIFT')
  const root = isRecord(value.response) ? value.response : value
  const usageMetadata = readGeminiUsageMetadata(root.usageMetadata ?? value.usageMetadata)
  const error = isRecord(value.error) ? value.error : root.error
  if (isRecord(error)) return { parts: [], usageMetadata, error: errorDetails(error) }
  const parts: ProxyProviderPart[] = []
  for (const part of findParts(root)) {
    const parsed = parsePart(part)
    if (parsed !== undefined) parts.push(parsed)
  }
  const finish = findFinish(root)
  return { parts, usageMetadata, finish }
}

function findParts(value: Record<string, unknown>): unknown[] {
  if (Array.isArray(value.parts)) return boundedParts(value.parts)
  if (isRecord(value.content) && Array.isArray(value.content.parts)) return boundedParts(value.content.parts)
  if (isRecord(value.modelTurn) && Array.isArray(value.modelTurn.parts)) return boundedParts(value.modelTurn.parts)
  if (Array.isArray(value.candidates)) {
    const output: unknown[] = []
    for (const candidate of value.candidates) {
      if (!isRecord(candidate)) continue
      const content = isRecord(candidate.content) ? candidate.content : candidate
      if (Array.isArray(content.parts)) {
        if (output.length + content.parts.length > MAX_PROVIDER_PARTS) throw llmError('代理模式响应 part 过多', 'PROTOCOL_DRIFT')
        output.push(...content.parts)
      }
    }
    return output
  }
  if (isRecord(value.serverContent) && isRecord(value.serverContent.modelTurn) && Array.isArray(value.serverContent.modelTurn.parts)) {
    return boundedParts(value.serverContent.modelTurn.parts)
  }
  return []
}

function boundedParts(value: unknown[]): unknown[] {
  if (value.length > MAX_PROVIDER_PARTS) throw llmError('代理模式响应 part 过多', 'PROTOCOL_DRIFT')
  return value
}

function parsePart(value: unknown): ProxyProviderPart | undefined {
  if (!isRecord(value)) throw llmError('代理模式响应 part 格式错误', 'PROTOCOL_DRIFT')
  const functionCall = isRecord(value.functionCall) ? value.functionCall : isRecord(value.function_call) ? value.function_call : undefined
  if (functionCall !== undefined) {
    const name = stringValue(functionCall.name)
    const id = stringValue(functionCall.id)
    const signature = signatureOf(value) ?? signatureOf(functionCall)
    const args = typeof functionCall.args === 'string' ? functionCall.args : functionCall.args === undefined ? '' : JSON.stringify(functionCall.args)
    return {
      kind: 'tool-call',
      ...(name === undefined ? {} : { name }),
      ...(id === undefined ? {} : { id }),
      arguments: args,
      argumentsComplete: typeof functionCall.args !== 'string',
      ...(signature === undefined ? {} : { signature }),
    }
  }
  if (typeof value.text === 'string' || signatureOf(value) !== undefined) {
    const kind = value.thought === true || value.reasoning === true || value.thinking === true ? 'reasoning' as const : 'text' as const
    const signature = signatureOf(value)
    return {
      kind, text: typeof value.text === 'string' ? value.text : '',
      ...(signature === undefined ? {} : { signature }),
      ...(signature !== undefined && !value.text && value.thought === undefined && value.reasoning === undefined && value.thinking === undefined ? { signatureOnly: true } : {}),
    }
  }
  if (value.inlineData !== undefined || value.inline_data !== undefined) {
    throw llmError('代理模式收到了媒体输出（本路由只请求文本模型）', 'PROTOCOL_DRIFT')
  }
  throw llmError('代理模式响应包含未知 part 类型', 'PROTOCOL_DRIFT')
}

function errorDetails(value: Record<string, unknown>): NonNullable<ProxyProviderEvent['error']> {
  const status = numberValue(value.status) ?? numberValue(value.code)
  const code = stringValue(value.status) ?? stringValue(value.code)
  const contextWindowExceeded = reportsContextWindowExceeded(value)
  // 上游原话有界保留：判定「账号被停用」这类需要在流内 error 事件里认的形态时，
  // 只有 code/status 不够（Google 把原因写在 message 里）。只留前 512 字符且拒绝
  // 控制字符；展示路径仍会各自脱敏。
  const raw = stringValue(value.message) ?? ''
  const message = raw.length > 0 && raw.length <= 4096 && !containsControl(raw) ? raw.slice(0, 512) : undefined
  return {
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
    ...(contextWindowExceeded ? { contextWindowExceeded: true } : {}),
    ...(message === undefined ? {} : { message }),
  }
}

export function reportsContextWindowExceeded(value: Record<string, unknown>, depth = 0): boolean {
  if (depth > 4) return false
  const message = stringValue(value.message) ?? ''
  const status = stringValue(value.status) ?? ''
  const combined = `${message} ${status}`.toLowerCase()
  if (combined.includes('context window') || combined.includes('token limit') || combined.includes('too many tokens') || combined.includes('prompt is too long')) return true
  for (const key of ['error', 'details', 'cause']) {
    const nested = value[key]
    if (isRecord(nested) && reportsContextWindowExceeded(nested, depth + 1)) return true
  }
  if (Array.isArray(value.details)) {
    for (const item of value.details) if (isRecord(item) && reportsContextWindowExceeded(item, depth + 1)) return true
  }
  return false
}

function readGeminiUsageMetadata(value: unknown): GeminiUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const prompt = count(value.promptTokenCount) ?? count(value.inputTokenCount)
  const cached = count(value.cachedContentTokenCount) ?? count(value.cacheReadTokens)
  const candidates = count(value.candidatesTokenCount) ?? count(value.outputTokenCount)
  const thoughts = count(value.thoughtsTokenCount) ?? count(value.reasoningTokenCount)
  const total = count(value.totalTokenCount) ?? count(value.totalTokens)
  if (prompt === undefined && cached === undefined && candidates === undefined && thoughts === undefined && total === undefined) return undefined
  // Absent/invalid keys must not be spread over earlier counters in the stream.
  return {
    ...(prompt === undefined ? {} : { promptTokenCount: prompt }),
    ...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
    ...(candidates === undefined ? {} : { candidatesTokenCount: candidates }),
    ...(thoughts === undefined ? {} : { thoughtsTokenCount: thoughts }),
    ...(total === undefined ? {} : { totalTokenCount: total }),
  }
}

/** Provider totals can include additional categories. Never invent one from an incomplete split. */
export function reliableGeminiTotal(metadata: GeminiUsageMetadata): number | undefined {
  const { promptTokenCount = 0, cachedContentTokenCount = 0, candidatesTokenCount = 0, thoughtsTokenCount = 0, totalTokenCount } = metadata
  // Prompt already includes cached input; even a cache-only observation is a known lower bound.
  const minimum = Math.max(promptTokenCount, cachedContentTokenCount) + candidatesTokenCount + thoughtsTokenCount
  return totalTokenCount !== undefined && totalTokenCount >= minimum ? totalTokenCount : undefined
}

/** DSH requires both buckets. A partial Google receipt is useful locally but is not a zero-filled TokenUsage. */
export function normalizeGeminiUsage(metadata: GeminiUsageMetadata): TokenUsage | undefined {
  const { promptTokenCount: prompt, candidatesTokenCount: candidates, cachedContentTokenCount: cached, thoughtsTokenCount: thoughts } = metadata
  if (prompt === undefined || candidates === undefined || (cached !== undefined && cached > prompt)) return undefined
  const outputTokens = candidates + (thoughts ?? 0)
  if (!Number.isSafeInteger(prompt + outputTokens)) return undefined
  const total = reliableGeminiTotal(metadata)
  return {
    inputTokens: prompt - (cached ?? 0),
    outputTokens,
    ...(cached === undefined ? {} : { cacheReadTokens: cached }),
    ...(thoughts === undefined ? {} : { reasoningTokens: thoughts }),
    ...(total === undefined ? {} : { totalTokens: total }),
  }
}

export function parseProxyUsage(value: unknown): TokenUsage | undefined {
  const metadata = readGeminiUsageMetadata(value)
  return metadata === undefined ? undefined : normalizeGeminiUsage(metadata)
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function findFinish(value: Record<string, unknown>): string | undefined {
  const candidate = value.finishReason ?? value.finish_reason
  if (typeof candidate === 'string') return candidate
  if (isRecord(value.serverContent) && typeof value.serverContent.finishReason === 'string') return value.serverContent.finishReason
  if (Array.isArray(value.candidates)) {
    for (const item of value.candidates) if (isRecord(item) && typeof item.finishReason === 'string') return item.finishReason
  }
  return undefined
}

function signatureOf(value: Record<string, unknown>): string | undefined {
  const signature = value.thoughtSignature ?? value.thought_signature ?? value.signature
  return safeGeminiSignature(signature)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 ? value : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function containsControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value)
}

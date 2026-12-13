/**
 * Gemini API 路由共用的有界响应读取：字节 / 文本 / SSE。
 *
 * 响应体与单帧都有字节与时间上限，超限即失败，不保留无界缓冲；
 * 所有错误经 {@link ProxyTransportError}，不携带凭据与 URL userinfo。
 * 旧 agy 代理线的原生 TLS / CONNECT / chunked 字面传输已随该链路移除。
 */

export const PROXY_IDLE_TIMEOUT_MS = 240_000
export const PROXY_TOTAL_TIMEOUT_MS = 600_000
export const PROXY_RESPONSE_BYTES = 8 * 1024 * 1024
export const PROXY_STREAM_RESPONSE_BYTES = 64 * 1024 * 1024
export const PROXY_FRAME_BYTES = 2 * 1024 * 1024

export type ProxyTransportErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'offline'
  | 'request-too-large'
  | 'response-too-large'
  | 'frame-too-large'
  | 'invalid-response'
  | 'protocol-drift'
  | 'authentication'
  | 'forbidden'
  | 'rate-limited'
  | 'upstream'
  | 'malformed-function-call'
  | 'proxy-unsupported'

export class ProxyTransportError extends Error {
  readonly code: ProxyTransportErrorCode
  readonly status?: number
  readonly accepted: boolean
  constructor(code: ProxyTransportErrorCode, message: string, extra: { status?: number; accepted?: boolean; cause?: unknown } = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause })
    this.name = 'ProxyTransportError'
    this.code = code
    this.status = extra.status
    this.accepted = extra.accepted === true
  }
}

export interface BoundedReadOptions {
  signal?: AbortSignal
  idleTimeoutMs?: number
  totalTimeoutMs?: number
  maxBytes?: number
  maxFrameBytes?: number
}

/** 有界读取响应体字节。 */
export async function readProxyBytes(response: Response, options: BoundedReadOptions = {}): Promise<Uint8Array> {
  const maxBytes = boundedBytes(options.maxBytes, PROXY_RESPONSE_BYTES, PROXY_RESPONSE_BYTES)
  if (response.body === null) {
    const data = new Uint8Array(await response.arrayBuffer().catch(() => { throw new ProxyTransportError('offline', '上游响应体不可读') }))
    if (data.byteLength > maxBytes) throw responseTooLarge(maxBytes)
    return data
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const startedAt = Date.now()
  try {
    for (;;) {
      const chunk = await readChunk(reader, options, startedAt)
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        await cancelReader(reader)
        throw responseTooLarge(maxBytes)
      }
      chunks.push(chunk.value)
    }
  } catch (error) {
    if (error instanceof ProxyTransportError) throw error
    if (isAborted(options.signal)) throw cancelled()
    throw new ProxyTransportError('offline', '上游响应体读取失败')
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength }
  return output
}

export async function readProxyText(response: Response, options: BoundedReadOptions = {}): Promise<string> {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(await readProxyBytes(response, options))
  } catch (error) {
    if (error instanceof ProxyTransportError) throw error
    throw new ProxyTransportError('invalid-response', '上游响应不是合法 UTF-8')
  }
}

export interface ProxySseEvent { readonly data: string; readonly event?: string }

/** 解析 SSE（兼容无 SSE 帧的纯 JSON 响应）；帧与总量有界。 */
export async function* iterateProxySse(response: Response, options: BoundedReadOptions = {}): AsyncGenerator<ProxySseEvent> {
  const maxBytes = boundedBytes(options.maxBytes, PROXY_STREAM_RESPONSE_BYTES, PROXY_STREAM_RESPONSE_BYTES)
  const maxFrameBytes = boundedBytes(options.maxFrameBytes, PROXY_FRAME_BYTES, PROXY_FRAME_BYTES)
  if (response.body === null) {
    const text = await readProxyText(response, options)
    if (text.trim().length > 0) yield { data: text.trim() }
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let eventName: string | undefined
  let dataLines: string[] = []
  let bytes = 0
  let frameBytes = 0
  let sawSseFrame = false
  let plainText = ''
  const startedAt = Date.now()
  const flush = (): ProxySseEvent | undefined => {
    if (dataLines.length === 0) { eventName = undefined; frameBytes = 0; return undefined }
    const data = dataLines.join('\n')
    const event = eventName
    dataLines = []
    eventName = undefined
    frameBytes = 0
    sawSseFrame = true
    plainText = ''
    return event === undefined ? { data } : { data, event }
  }
  try {
    for (;;) {
      const chunk = await readChunk(reader, options, startedAt)
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) throw responseTooLarge(maxBytes)
      let decoded: string
      try { decoded = decoder.decode(chunk.value, { stream: true }) } catch { throw new ProxyTransportError('invalid-response', '上游响应不是合法 UTF-8') }
      if (!sawSseFrame) plainText += decoded
      buffer += decoded
      for (;;) {
        const newline = buffer.search(/[\r\n]/u)
        if (newline < 0) break
        if (buffer[newline] === '\r' && newline === buffer.length - 1) break
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + (buffer[newline] === '\r' && buffer[newline + 1] === '\n' ? 2 : 1))
        if (utf8Bytes(line) > maxFrameBytes) throw new ProxyTransportError('frame-too-large', '上游响应帧超出上限')
        if (line.length === 0) {
          const event = flush()
          if (event !== undefined) yield event
          continue
        }
        if (line.startsWith(':')) continue
        frameBytes += utf8Bytes(line) + 1
        if (frameBytes > maxFrameBytes) throw new ProxyTransportError('frame-too-large', '上游响应帧超出上限')
        if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim() || undefined
        else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /u, ''))
      }
      if (frameBytes + utf8Bytes(buffer) > maxFrameBytes) throw new ProxyTransportError('frame-too-large', '上游响应帧超出上限')
    }
    let tail: string
    try { tail = decoder.decode() } catch { throw new ProxyTransportError('invalid-response', '上游响应不是合法 UTF-8') }
    if (!sawSseFrame) plainText += tail
    buffer += tail
    if (buffer.endsWith('\r')) buffer = buffer.slice(0, -1)
    if (buffer.length > 0) {
      frameBytes += utf8Bytes(buffer)
      if (frameBytes > maxFrameBytes) throw new ProxyTransportError('frame-too-large', '上游响应帧超出上限')
      if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).replace(/^ /u, ''))
    }
    const event = flush()
    if (event !== undefined) yield event
    if (!sawSseFrame && plainText.trim().length > 0) yield { data: plainText.trim() }
  } catch (error) {
    if (error instanceof ProxyTransportError) throw error
    if (isAborted(options.signal)) throw cancelled()
    throw new ProxyTransportError('offline', '上游响应流读取失败')
  } finally {
    await cancelReader(reader)
    reader.releaseLock()
  }
}

type ReadResult = { done: true; value?: undefined } | { done: false; value: Uint8Array }

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, options: BoundedReadOptions, startedAt: number): Promise<ReadResult> {
  if (isAborted(options.signal)) {
    await cancelReader(reader)
    throw cancelled()
  }
  const totalTimeout = boundedTimeout(options.totalTimeoutMs, PROXY_TOTAL_TIMEOUT_MS)
  const elapsed = Date.now() - startedAt
  if (elapsed >= totalTimeout) {
    await cancelReader(reader)
    throw new ProxyTransportError('timeout', '上游响应超出总时长上限')
  }
  const idleTimeout = boundedTimeout(options.idleTimeoutMs, PROXY_IDLE_TIMEOUT_MS)
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeAbort: (() => void) | undefined
  const abort = new Promise<never>((_, reject) => {
    const onAbort = (): void => reject(cancelled())
    removeAbort = () => options.signal?.removeEventListener('abort', onAbort)
    if (options.signal === undefined) return
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  })
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProxyTransportError('timeout', '上游响应流停滞')), idleTimeout)
  })
  let totalHandle: ReturnType<typeof setTimeout> | undefined
  const total = new Promise<never>((_, reject) => {
    totalHandle = setTimeout(() => reject(new ProxyTransportError('timeout', '上游响应超出总时长上限')), totalTimeout - elapsed)
  })
  try {
    return await Promise.race([reader.read(), abort, idle, total]) as ReadResult
  } catch (error) {
    await cancelReader(reader)
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (totalHandle !== undefined) clearTimeout(totalHandle)
    removeAbort?.()
  }
}

function responseTooLarge(limit: number): ProxyTransportError {
  const mib = 1024 * 1024
  const size = limit % mib === 0 ? `${limit / mib} MiB` : `${limit} 字节`
  return new ProxyTransportError('response-too-large', `响应超出字节上限（${size}）`)
}

function utf8Bytes(value: string): number { return new TextEncoder().encode(value).byteLength }
function isAborted(signal: AbortSignal | undefined): boolean { return signal !== undefined && signal.aborted }
async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> { try { await reader.cancel() } catch { /* best effort */ } }
function cancelled(accepted = true): ProxyTransportError { return new ProxyTransportError('cancelled', '请求已取消', { accepted }) }
function boundedTimeout(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0 ? fallback : Math.min(Math.floor(value), 10 * 60 * 1000)
}
function boundedBytes(value: number | undefined, fallback: number, cap: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0 ? fallback : Math.min(Math.floor(value), cap)
}

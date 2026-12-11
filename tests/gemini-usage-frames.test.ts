import { describe, expect, it } from 'vitest'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { reliableGeminiTotal } from '../src/proxy/gemini-parts.js'
import type { GeminiUsageMetadata } from '../src/proxy/gemini-parts.js'
import { assembleGeminiStream, createGeminiBlockAssembler } from '../src/proxy/gemini-stream.js'

const labels = { label: 'Gemini', idPrefix: 'gemini' }
const blocks = createGeminiBlockAssembler(labels)
const report = (usageMetadata: unknown) => ({ usageMetadata })
const stop = { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }
const error = { code: 429, status: 'RESOURCE_EXHAUSTED' }

// A real response body, CRLF SSE reader and both assemblers; strings can hold raw [DONE] or invalid JSON.
async function assemble(frames: readonly unknown[], onUsageMetadata?: (snapshot: GeminiUsageMetadata) => void) {
  const body = frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\r\n\r\n`).join('')
  const stream = assembleGeminiStream(new Response(body), { label: labels.label, blocks, hasEmitted: { value: false }, sse: {}, onUsageMetadata })
  const host = new BlockAssembler()
  const receipts: TokenUsage[] = []
  for (;;) {
    const step = await stream.next()
    if (step.done) return { result: step.value, host, receipts }
    host.push(step.value)
    if (step.value.type === 'usage') receipts.push(step.value.usage)
  }
}

describe('Google 原生 SSE → DSH 用量回执', () => {
  it('12 个输入含 4 个缓存；STOP 后单报 5 个输出只发一份回执，不把前帧的 9 和 12 相加', async () => {
    const { result, host, receipts } = await assemble([
      report({ promptTokenCount: 9 }), report({ promptTokenCount: 12, cachedContentTokenCount: 4 }),
      stop, report({ candidatesTokenCount: 5 }), '[DONE]',
    ])
    const expected = { inputTokens: 8, cacheReadTokens: 4, outputTokens: 5 }
    expect(receipts).toEqual([expected]) // 没有精确上游合计，不合成 total 或 cacheWrite: 0。
    expect(host.usage).toEqual(expected)
    expect(host.blocks()).toEqual([{ type: 'text', text: 'ok' }])
    expect(result).toMatchObject({ usage: expected, finish: 'STOP', sawDone: true })
  })

  it('思考 token 多于正文时算进总输出，宿主的 reasoning 仍为子集；总数允许包含其他类别', async () => {
    const { host, receipts } = await assemble([
      report({ promptTokenCount: 12, cachedContentTokenCount: 4, candidatesTokenCount: 1 }),
      report({ thoughtsTokenCount: 9 }), report({ candidatesTokenCount: 2, totalTokenCount: 26 }), stop,
    ])
    const expected = { inputTokens: 8, cacheReadTokens: 4, outputTokens: 11, reasoningTokens: 9, totalTokens: 26 }
    expect(receipts).toEqual([expected])
    expect(host.usage).toEqual(expected)
  })

  it('逐字段接受最近合法值（包括全部降至 0），无效数、缺失字段不影响已报计数', async () => {
    const snapshots: GeminiUsageMetadata[] = []
    const first = { promptTokenCount: 12, cachedContentTokenCount: 4, candidatesTokenCount: 5, thoughtsTokenCount: 7, totalTokenCount: 24 }
    const zero = { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 0 }
    const { result, receipts } = await assemble([
      report(first), report({ promptTokenCount: -1, candidatesTokenCount: '0', totalTokenCount: null }),
      report({ cachedContentTokenCount: 0, candidatesTokenCount: 0 }), report({ thoughtsTokenCount: 0 }),
      report({ promptTokenCount: 0, totalTokenCount: 0 }), report({ promptTokenCount: 0.5, totalTokenCount: 2 ** 53 }), stop,
    ], snapshot => snapshots.push(snapshot))
    expect(snapshots).toEqual([first, { ...first, cachedContentTokenCount: 0, candidatesTokenCount: 0 },
      { ...first, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 }, zero])
    expect(result.usageMetadata).toEqual(zero)
    expect(receipts).toEqual([{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, totalTokens: 0 }])
  })

  it('只有单项或缺必要桶时为本地保留实报值，不用差额或 0 伪造宿主的另一桶', async () => {
    const partials = [
      { totalTokenCount: 17 }, { totalTokenCount: 0 }, { promptTokenCount: 12 }, { candidatesTokenCount: 5 },
      { cachedContentTokenCount: 4 }, { thoughtsTokenCount: 9 }, { promptTokenCount: 12, totalTokenCount: 17 },
    ]
    for (const metadata of partials) {
      const { result, receipts } = await assemble([stop, report(metadata)])
      expect(result.usageMetadata).toEqual(metadata)
      expect(receipts).toEqual([])
      expect(result.usage).toBeUndefined()
      expect(reliableGeminiTotal(result.usageMetadata!)).toBe(metadata.totalTokenCount)
    }
  })

  it('小于已知分桶之和的旧 total 不再当作精确；有效别名仍可补分帧中的非法主键', async () => {
    const { result, receipts } = await assemble([
      report({ promptTokenCount: -2, inputTokenCount: 12, cacheReadTokens: 4, totalTokens: 14 }),
      report({ outputTokenCount: 5, reasoningTokenCount: 3 }), stop,
    ])
    expect(receipts).toEqual([{ inputTokens: 8, cacheReadTokens: 4, outputTokens: 8, reasoningTokens: 3 }])
    expect(reliableGeminiTotal(result.usageMetadata!)).toBeUndefined()
  })

  it('缓存超过 prompt 或安全整数加总溢出，不发自相矛盾的宿主回执', async () => {
    for (const metadata of [
      { promptTokenCount: 2, cachedContentTokenCount: 3, candidatesTokenCount: 1 },
      { promptTokenCount: 1, candidatesTokenCount: Number.MAX_SAFE_INTEGER },
    ]) {
      const { result, receipts } = await assemble([report(metadata), stop])
      expect(receipts).toEqual([])
      expect(result.usageMetadata).toEqual(metadata)
    }
  })

  it('无 usage 或无可用计数时不会把文本或错误事件当作 0 token', async () => {
    for (const frames of [[stop], [report({}), report({ promptTokenCount: '8' }), stop], [{ error }]]) {
      const { result, receipts } = await assemble(frames)
      expect(receipts).toEqual([])
      expect(result.usageMetadata).toBeUndefined()
    }
  })

  it('错误不擦除已实报分项；只接收错误帧上独立的 usage，不读取错误详情或错误后的帧', async () => {
    const initial = { promptTokenCount: 12, cachedContentTokenCount: 4 }
    const { result, receipts } = await assemble([
      report(initial), { response: { error: { ...error, usageMetadata: { promptTokenCount: 500 } }, usageMetadata: { candidatesTokenCount: 5, totalTokenCount: 17 } } },
      report({ candidatesTokenCount: 100 }),
    ])
    expect(receipts).toEqual([{ inputTokens: 8, cacheReadTokens: 4, outputTokens: 5, totalTokens: 17 }])
    expect(result.eventError).toMatchObject({ status: 429, code: 'RESOURCE_EXHAUSTED' })
    const partial = await assemble([report(initial), { error }])
    expect(partial.result.usageMetadata).toEqual(initial)
    expect(partial.receipts).toEqual([])
  })

  it('中途协议损坏时向本地报告此前实见的快照，但保留原来的流失败', async () => {
    const snapshots: GeminiUsageMetadata[] = []
    await expect(assemble([report({ promptTokenCount: 12 }), { parts: [{ text: 'unfinished' }] }, '{broken'],
      snapshot => snapshots.push(snapshot))).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(snapshots).toEqual([{ promptTokenCount: 12 }])
  })
})

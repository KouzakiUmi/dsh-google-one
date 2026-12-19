import { describe, expect, it } from 'vitest'
import { geminiControlSpec } from '../src/adapter/gemini-control-policy.js'
import { defaultChatModelEnabled } from '../src/adapter/model-catalog-policy.js'
import { aistudioDefaultEnabled } from '../src/aistudio/endpoints.js'
import { listConfiguredVertexModels } from '../src/vertex/catalog.js'
import { locationServesModel } from '../src/vertex/location-models.js'

describe('Gemini Helium 参数', () => {
  it.each(['gemini-helium', 'gemini-4-helium'])('两条路由共用 %s 的五档思考与容量', id => {
    for (const surface of ['developer', 'vertex-v1'] as const) {
      expect(geminiControlSpec(id, surface)).toEqual({
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        temperature: true,
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        thinking: 'level',
        budgets: undefined,
      })
    }
  })

  it('AI Studio 与 Vertex AI 默认启用 Helium，并保留 4-helium 别名', () => {
    expect(defaultChatModelEnabled('aistudio-gemini-helium')).toBe(true)
    expect(defaultChatModelEnabled('vertex-ai-gemini-helium')).toBe(true)
    expect(aistudioDefaultEnabled('aistudio-gemini-helium')).toBe(true)
    expect(aistudioDefaultEnabled('aistudio-gemini-4-helium')).toBe(true)
    const [row] = listConfiguredVertexModels(['gemini-helium'])
    expect(row).toMatchObject({
      id: 'vertex-ai-gemini-helium',
      upstreamId: 'gemini-helium',
      name: 'Helium',
      enabled: true,
      contextWindow: 1_048_576,
      contextWindowSource: 'audited',
      maxOutputTokens: 65_536,
      compat: {
        reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        upstreamReasoningEffort: 'high',
        temperature: true,
      },
    })
  })

  it('Vertex 多区域位置提供 Helium，单区域不提供', () => {
    expect(locationServesModel('us', 'gemini-helium')).toBe(true)
    expect(locationServesModel('eu', 'gemini-helium')).toBe(true)
    expect(locationServesModel('asia-southeast1', 'gemini-helium')).toBe(false)
  })
})

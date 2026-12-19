export const GEMINI_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type GeminiLevel = typeof GEMINI_LEVELS[number]

/**
 * 思考参数的上游语义：Gemini 3.x 及以后收 `thinkingLevel` 枚举，
 * 2.5 及更早收 `thinkingBudget` 整数（token 上限）。
 */
export type GeminiThinking = 'level' | 'budget'

/**
 * 2.5 只给「最小 / 居中 / 最大」三档：三个值都取自官方文档的边界与默认值，
 * 不内插没有来源的预算；不选档位时仍由上游默认值决定。
 */
const GEMINI_25_EFFORTS = ['minimal', 'medium', 'high'] as const

/** 官方 thinkingBudget：2.5 Pro 128–32768（默认 8192，不可关闭）。 */
const GEMINI_25_PRO_BUDGETS = { minimal: 128, medium: 8192, high: 32768 } as const
/** 官方 thinkingBudget：2.5 Flash / Flash-Lite 512–24576（0 表示关闭思考）。 */
const GEMINI_25_FLASH_BUDGETS = { minimal: 512, medium: 8192, high: 24576 } as const

const LOW_TO_HIGH = ['low', 'medium', 'high'] as const
const MINIMAL_TO_HIGH = ['minimal', 'low', 'medium', 'high'] as const
const LOW_TO_XHIGH = ['low', 'medium', 'high', 'xhigh'] as const
const MINIMAL_TO_XHIGH = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const

interface LevelModel {
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly efforts: readonly GeminiLevel[]
  readonly defaultEffort?: GeminiLevel
}

/**
 * Gemini 3.x / 4 文本对话型号的能力表（thinkingLevel 语义）。
 *
 * 来源（2026-12-11 实测；Helium 为 2026-12-19 目录元数据与官方发布说明）：
 * - 上下文与输出取 AI Studio `GET /v1beta/models` 的 `inputTokenLimit` / `outputTokenLimit`。
 *   Vertex 发布商目录（含 `PUBLISHER_MODEL_VIEW_FULL`）不返回容量，两条路由共用这张表；
 *   Vertex v1 对 3.x 拒绝 `maxOutputTokens` 65,537，与 65,536 上限一致。
 * - 思考档位：两条路由逐档发送 `thinkingConfig.thinkingLevel`，只收录上游接受的档位。
 *   Vertex 上 4 Neon / Carbon 因项目缺付费账单、4 Argon 因 429 未能逐档复核，沿用 AI Studio 结果。
 * - 温度：上述型号在两条路由均接受 `temperature`，目录声明 `maxTemperature: 2`。
 * - 默认档位只保留有来源的值，其余不声明，界面显示「跟随官方」。
 * - Gemini Helium（2026-12-18 发布，替代 Gemini 4 Hydrogen）：AI Studio 目录同时列出
 *   `gemini-helium` 与旧式别名 `gemini-4-helium`，Vertex 发布商目录只有 `gemini-helium`；
 *   两者声明 1M 上下文、64K 输出与 `maxTemperature: 2`。官方公布五档思考
 *   minimal / low / medium / high / xhigh，默认 high。当前账号生成探针受 402 / 403
 *   计费限制，未逐档复核，沿用以上公布口径。
 */
const LEVEL_MODELS = new Map<string, LevelModel>([
  ['gemini-helium', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_XHIGH, defaultEffort: 'high' }],
  ['gemini-4-helium', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_XHIGH, defaultEffort: 'high' }],
  ['gemini-4-hydrogen', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: LOW_TO_XHIGH, defaultEffort: 'high' }],
  ['gemini-4-neon', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: LOW_TO_XHIGH, defaultEffort: 'high' }],
  ['gemini-4-argon', { contextWindow: 1_048_576, maxOutputTokens: 32_768, efforts: LOW_TO_HIGH, defaultEffort: 'medium' }],
  ['gemini-4-carbon', { contextWindow: 1_048_576, maxOutputTokens: 32_768, efforts: LOW_TO_HIGH }],
  ['gemini-3.8-flash', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: LOW_TO_HIGH, defaultEffort: 'medium' }],
  ['gemini-3.7-flash', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: LOW_TO_HIGH }],
  ['gemini-3.6-flash', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_HIGH, defaultEffort: 'medium' }],
  ['gemini-3.5-flash', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_HIGH }],
  ['gemini-3.5-flash-lite', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_HIGH, defaultEffort: 'minimal' }],
  ['gemini-3.1-flash-lite', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_HIGH }],
  ['gemini-3.1-flash-lite-preview', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_HIGH }],
  ['gemini-3.1-pro-preview', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: LOW_TO_HIGH, defaultEffort: 'high' }],
  ['gemini-3-flash-preview', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: MINIMAL_TO_HIGH, defaultEffort: 'high' }],
  ['gemini-3-pro-preview', { contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: ['low', 'high'], defaultEffort: 'high' }],
])

/** 2.5 线：AI Studio 目录同样声明 1,048,576 / 65,536。 */
const GEMINI_25_CAPACITY = { contextWindow: 1_048_576, maxOutputTokens: 65_536 } as const

/**
 * Exact public model families; aliases with unknown capabilities do not advertise extra controls.
 * `surface` 保留给两条路由确有差异的型号；当前实测两边一致。
 */
export function geminiControlSpec(wireModel: string, _surface: 'developer' | 'vertex-v1' = 'developer') {
  const name = wireModel.replace(/^models\//, '').toLowerCase()
  const level = LEVEL_MODELS.get(name)
  if (level !== undefined) {
    return { contextWindow: level.contextWindow, maxOutputTokens: level.maxOutputTokens, temperature: true,
      efforts: level.efforts, defaultEffort: level.defaultEffort, thinking: 'level' as const, budgets: undefined }
  }
  // 2.5 及更早：档位映射到整数 thinkingBudget，不选则不带该字段。
  if (name === 'gemini-2.5-pro') {
    return { ...GEMINI_25_CAPACITY, temperature: true,
      efforts: GEMINI_25_EFFORTS, defaultEffort: undefined, thinking: 'budget' as const, budgets: GEMINI_25_PRO_BUDGETS }
  }
  if (name === 'gemini-2.5-flash' || name === 'gemini-2.5-flash-lite') {
    return { ...GEMINI_25_CAPACITY, temperature: true,
      efforts: GEMINI_25_EFFORTS, defaultEffort: undefined, thinking: 'budget' as const, budgets: GEMINI_25_FLASH_BUDGETS }
  }
  return { contextWindow: undefined, maxOutputTokens: undefined,
    efforts: [] as readonly GeminiLevel[], defaultEffort: undefined, temperature: /^gemini-(?:1\.[05]|2\.[05])-/u.test(name),
    thinking: 'level' as const, budgets: undefined }
}

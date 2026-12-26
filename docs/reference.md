# 使用与技术参考

[返回主页](../README.md) · [配置](configuration.md) · [更新记录](changelog.md) · [开发与验证](development.md)

本文对应当前工作树。类型与测试的开发基准是 DSH Core `0.2.3-alpha.3`、Cordis `4.2.0-alpha.2`（DSH NEXT 2.0.25-next 内置）。支持 `engines.dsh` 的宿主仅按该字段判定插件版本兼容性，npm 安装另有 peer 条件。[兼容性与验证范围](../README.md#兼容性与验证范围)

本包提供 AI Studio、Vertex AI 两个模型 provider，另含按需启用的 [Colab 工具](colab.md)。0.1.0 移除的 ACP 模型路由、订阅凭据导入、OAuth 反代和私有额度查询仍属于历史版本。

## 安装与更新

设置页首次配置提供步骤提示；API key 单独立即保存，模型、连接与开关仍由顶部「应用更改」提交。放弃更改不删除已保存的密钥。停止序列超限会保留输入并提示错误，不会静默回滚。

### npm 包

0.4.0 移除 Antigravity ACP 子代理（组件、委派与额度工具、设置页签、CLI 安装链与 `./antigravity` 导出），只保留 AI Studio、Vertex AI 与 Colab；0.3.x 的升级注意见[配置说明](configuration.md#从-03x-升级到-040)。公共 CLI 可使用 `dsh plugin --profile web add dsh-google-one@0.4.0` 安装此版本。[npm 版本记录](https://www.npmjs.com/package/dsh-google-one/v/0.4.0)

更新时请通过目标插件管理器或目标 CLI 只更新本包，可用 `plugin --help` 查看对应入口。

### 本地产物

从本版源码执行 `npm ci --ignore-scripts`、`npm run check` 和 `npm pack`。安装刚生成的 tarball，或在插件管理器中选择已取得的同版文件。[构建与清单验证](development.md#构建与本地打包)

```console
dsh plugin --profile web add ./dsh-google-one-0.4.0.tgz
```

示例使用公共 CLI 的 `web` Profile；运行前把示例 tarball 路径换成实际文件名。仓库的发布工作流将发布包上传到 npm。

### Desktop 与启用

- `web` 只是文档示例，不代表实际安装目标。
- **DSH NEXT Desktop 使用随包 DSH Desktop CLI 管理其已初始化的 `desktop` Profile**；独立 npm 公共 CLI 不能代替它。按目标版本要求完全退出 Desktop，执行单包操作，再重开。应用内插件管理页也是可选入口。
- 安装与启用分开。按部署方式重载或重启，让 Host 和 Client 一起生效；仅刷新网页不保证后台已更新。
- 不在受管 Profile 中裸跑 npm / pnpm，不手工编辑其 manifest、锁文件或 bundle 清单。
- 安装后核对包版本、bundle 启用、provider 注册和设置页，再测试连接、生成与工具调用；目录存在或 CLI 返回成功不足以证明运行生效。
- 从 0.1.x 升级：旧版写入的 `acpEnabled` / `proxyMode` / `orchestrator` / `features` / `cliQuotaEnabled` 等键不再被读取，留在配置里也不会报错；模型设置沿用 `modelOverrides`（AI Studio 键带 `aistudio-` 前缀、Vertex AI 带 `vertex-ai-` 前缀）。
- 从 0.3.x 升级到 0.4.0：包自带的 `google-one-antigravity` 行随升级消失，普通覆盖会被跳过，无需处理。只有在 Profile 中通过 `insert` 另行添加且仍启用该行时，才需在升级前到「插件」页停用该组件，或备份 Profile 的 `cordis.patch.yml` 后移除对应的插入项。不要卸载整个 Google One 包。若自定义了 OAR 的 `antigravity` 别名，也请清理该映射。[升级步骤](configuration.md#从-03x-升级到-040)

官方参考：[插件发布与安装](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish#install-into-a-profile)、[Desktop CLI 与安装所有权](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md)。公开主线文档不是每个旧版安装入口的兼容证明。

## 第一次连接

打开 DSH 设置中的 **Google One**，选择 AI Studio 或 Vertex AI 页签。两条路由默认关闭，保存开关后注册状态显示在标题下。

### 选择 Google 服务

- **AI Studio** 使用宿主凭据库中的 Gemini API key。已有凭据显示宿主提供的掩码；「保存密钥（立即生效）」直接写入凭据库，不需要再应用草稿，也不能用撤销草稿来还原密钥。成功读取目录后，选好模型并应用更改，即可在启用的路由中选用。展开「查看 AI Studio 用量」可看本 Host 的用量和限流。[AI Studio 项目级限制](https://aistudio.google.com/rate-limit)
- **Vertex AI** 使用所选 Google Cloud 身份、项目和区域。保存配置后，可检查凭据并从 Model Garden 拉取发布商模型。新发现的候选会与已有模型合并到草稿，勾选并保存后可在 `vertex-ai` 路由选用。目录按位置过滤，生成还需项目已启用服务、有相应 IAM 权限并满足该模型的计费条件。[Vertex AI 鉴权](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/gcp-auth) · [Model Garden 发布商目录](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/publishers.models/list) · [生成位置](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations)
- **Colab** 在插件页独立启用。先列出命名会话并查询余额，再把会话名填入组件配置。代码、Notebook、文件传输与运行时管理都使用该名称，对应的操作各自请求批准。[Colab 工具与示例](colab.md)

### 凭据与连接状态

| 界面状态 | 已经确认的事实 | 下一步 |
|---|---|---|
| 已关闭 / 待保存启用 / 已注册 | 当前路由的已保存开关、草稿或宿主注册表结果 | 要使用该路由，启用并保存。注册状态独立于凭据和模型权限。 |
| AI Studio 已配置 key | 宿主找到了该引用的凭据 | 读取目录。读取失败时按提示重查凭据或修正引用。 |
| Vertex 已选定来源 | Host 读取了保存的配置，解析出项目、区域和候选来源 | 点击「检查凭据」尝试取得令牌。切换模式或项目后先保存。 |
| Vertex 凭据检查通过 | 使用选定来源成功取得了令牌 | 拉取模型，确认目录可读，再启用目标型号。推理权限和区域可用性由实际生成验证。 |
| 模型目录读取成功 | 账号可读目录，能看到本次返回的候选 | AI Studio 保存选模改动，Vertex AI 保存合并后的草稿。在对话的模型选择器中选用。 |

若连接配置已修改，先保存再查询，前一范围尚未返回的结果会丢弃。AI Studio 同一凭据再次读取目录失败时，会保留并标记上次读到的目录。

### Vertex AI 凭据查找链

首次配置可选「自动检测」。若需固定身份，直接选择服务账号 JSON 文件、宿主 `GOOGLE_APPLICATION_CREDENTIALS` 或 gcloud ADC。显式选择的来源失败时，按该来源排查。旧 Profile 若有服务账号路径、未设置模式，会继续按服务账号文件读取；未指定旧路径则使用自动模式。[完整来源表及迁移规则](configuration.md#vertex-ai-凭据来源)

示例：开发机已有可用 gcloud ADC 时，选「gcloud ADC」，填项目、区域并应用更改。打开凭据设置只确认所选来源，不主动换令牌；「检查凭据」才运行获取令牌的流程，并显示成功或失败。若使用环境变量凭据，运行 DSH 的进程必须能看到该变量。更换区域或凭据后，原来的检查结果和旧在途请求失效。

### 用量、配额与费用估算

以下是 0.3.1 起的行为；0.3.0 不会保存重启前的日用量。启用 Vertex 并应用更改后，再进入该页，第一项就是本机今日请求和费用估算。「查看本地明细」可按模型核对，收起后仍保留首屏小计。「刷新本地用量」和页签可见时的定时读取都只查本地价格缓存和用量，不查云端配额、不下载新价。离开 Vertex 页签后停止该页的定时读取。

- **本地用量**：按请求发出时的太平洋日、当前范围和上游模型累计。回执可以分多帧到达：同一分项取最后一个已报告值（包括 0），缺省不覆盖前值。传给 DSH 的输出包含思考；估价时把普通输出、思考与缓存输入分开，不重复计价。跨午夜返回的请求仍记在派发日。日汇总在本地保存；最近一分钟窗口和最近一次 429 只在内存。本地存储不可用时仍可使用模型，面板会提示不能保证重启后恢复。
- **联网查配额**会查询两个服务。Service Usage 按模型和区域列出项目的请求数、输入和输出 token 限额。请看每组的「每日」或「每分钟」，同一个指标可能同时有两个周期。这里显示 Google 返回的模型维度名，例如 `gemini-helium` 可匹配 `gemini-4-helium-qcd`。每组最多返回 40 条，较长列表可展开。
- **无固定上限**表示该项返回了 `-1`，实际请求仍可能受共享容量、计费或其他限额约束。明确的 `0` 会显示为零，未返回的项目保持未知。限额不能直接当作剩余额度或账户余额。
- **Cloud Monitoring** 显示项目最近 1 小时内各请求数和输入 token 序列的最新采样，按实际区域标记，优先显示所选区域。采样不代表小时累计。监控失败时保留已读到的限额。同一配置下再次查询限额失败会保留前一次成功的结果和时间。
- **费用估算**：只计算有用量和相应标准在线文本单价的分项；一次 429、不完整回执或缺缓存价不会抹掉已有小计。若完全无法定价，面板提示费用未知，而非 0。估算按 Billing Catalog 目录价，不包括合同折扣、税费、汇率、批量等差异，**不是 Google 账单**。模型与调用位置必须匹配，不借用相近型号、预览版或其他区域的价格。思考费只用同范围的独立思考价，或目录明确包含思考的输出价；不确定时不计入小计。
- **限流自动重试（0.3.3 起）**：请求尚未产生任何内容时，HTTP 429 会在上游 RetryInfo / Retry-After 建议的延迟后自动重试（最多 2 次，无建议时 2 秒起指数退避）；其他 403 按账号级限流处理，分别等待 1、2、3 分钟后重试（最多 3 次）。账单资格与 IAM 权限类 403 重试没有意义，仍直接报错。开始输出文本后不再重试，避免重复内容；等待期间取消对话会立即停止等待。每次被拒绝的派发都计入本地请求数。

「联网更新价格」只请求新目录并重算本机估算，不会顺带查配额。旧目录满 24 小时后仍可用于带过期提示的估算；刷新失败保留上次成功时间。取得新价格但未能保存到磁盘，也会单独标注。以上操作均不发送模型生成请求。

展开「查看 AI Studio 用量」可查看当前实际 key 经本插件发出的尝试数、上游报告的原始输入 token（含缓存输入）和最近一次 429。它不是 DSH 的「未缓存输入」列，也不显示金额。在同一本地账本中切回同一 key 或重启可恢复已写入的当日统计；换 key 不会借用其他身份的数字。升级前从未保存的历史、其他机器的消费都不会自动补回。[AI Studio 用量](https://aistudio.google.com/usage) · [项目限额](https://aistudio.google.com/rate-limit)

## 模型目录与请求项

设置页的模型列表把启用项放在前面。「旧版」表示默认隐藏的历史聊天型号，仍可手动启用。AI Studio 与 Vertex AI 默认只开启 Gemini 4 与 Gemini Helium 文本对话模型。两条路由可共享相同的原始 Google 模型 ID，靠 provider 区分；旧的带前缀 ID 仍可续用原会话，配置键也无需迁移。专用的图像生成、语音、视频、音乐和向量嵌入模型不会出现在聊天选择器。

- AI Studio 目录实时发现（`GET /v1beta/models`，过滤 `supportedGenerationMethods` 含 `generateContent` 的文本模型并排除非聊天模态），容量取 `inputTokenLimit` / `outputTokenLimit`，不做 curated allowlist；目录键带 `aistudio-` 前缀。
- Vertex AI 目录来自 Model Garden 发布商目录（按所选位置裁剪候选），目录键带 `vertex-ai-` 前缀；已有模型配置不会被拉取操作删除。
- AI Studio 目录在 Host 内存缓存 5 分钟（按凭据隔离），点击「读取目录」可强制重取；凭据或引用名变化时旧缓存失效。Vertex AI 每次「拉取模型」都实时读取发布商目录。缓存只含模型信息，不含凭据。
- 设置页的模型列表支持搜索、启停与已自定义筛选、分页和「恢复推荐」；行内显示上游默认摘要与自定义标签，「参数」展开显示名、上游模型 ID 映射和分段档位。停用只隐藏模型，不删除目录条目。
- `target` 决定上游型号，未填则用原模型。思考档位不会切换型号：优先使用单次请求的 `reasoningEffort`，其次是该型号支持的已保存默认档位，再次是能力表默认值；都没有时不发送思考字段。无可选档位的型号不声明 `reasoning` 菜单。`effort` 和 `supportsImage` 仅为兼容旧配置保留，两条路由构造请求时都不读取它们。
- 退役清理按[退役表](../src/adapter/model-retirement.ts)匹配旧配置键。去掉旧 `antigravity-` 前缀和档位后缀后，家族 ID 与表项完全一致且已过下线日的键会移出草稿，随保存清理。`aistudio-` / `vertex-ai-` 键不受退役清理影响。
- 上下文容量优先采用 AI Studio 目录实测值，否则查两条路由共用的[能力表](../src/adapter/gemini-control-policy.ts)。没有可用值时可用 `contextWindow` 显式指定；插件不猜测未知容量。
- 插件设置页里的思考档位跟随 DSH 语言。当前 DSH 原生会话模型菜单直接显示目录中的档位字符串；语言切换不改变档位 ID 或路由。

| 请求项 | 行为 |
|---|---|
| `reasoningEffort` | 两条路由共用档位表。Gemini Helium（`gemini-helium` 及 AI Studio 别名 `gemini-4-helium`）支持 `minimal/low/medium/high/xhigh`，默认 `high`；Gemini 4 Hydrogen / Neon 支持 `low/medium/high/xhigh`，Argon / Carbon 支持 `low/medium/high`；3.x 按具体型号提供档位。3.x 和 4 使用 `thinkingLevel`。2.5 的 `minimal/medium/high` 映射为 `thinkingBudget`（Pro 128 / 8192 / 32768，Flash 与 Flash-Lite 512 / 8192 / 24576）。显式指定不支持的档位报 `UNSUPPORTED_REASONING_EFFORT`。 |
| `maxTokens` | 映射为 `generationConfig.maxOutputTokens`。应用已保存的默认值时，按型号输出上限（未知时为 1,000,000）与上下文窗口减 1（已知时）取较小值封顶。单次请求显式传值必须是范围内的正整数，越界报 `INVALID_ARGS`，不自动下调。 |
| `temperature` | 映射为 `generationConfig.temperature`，能力表列出的 3.x、4 与 Gemini Helium 型号均允许自定义。支持时须为 0–2 的有限数值，否则报 `INVALID_ARGS`；不支持的型号不发送该字段。 |
| `stop` | 映射为 `generationConfig.stopSequences`。最多 5 条，每条须含非空白字符且长度不超过 256。显式请求违反限制时报 `INVALID_ARGS`，不截断。 |

## 出网代理

`proxyUrl` 支持 `http` / `https` / `socks5` / `socks5h`，缺 scheme 按 HTTP，不支持 SOCKS4。留空继承宿主代理，宿主未配置才直连；清空此项不等于强制关闭宿主代理。AI Studio 与 Vertex AI 两条 HTTP 路由共用同一份设置。

- 代理地址在发起请求时解析。非法地址不会阻止插件装载，仍可打开设置页修正。需要代理的操作会失败：AI Studio 报 `AGY_INVALID_PROXY`，Vertex AI 显示对应的可读错误。
- `proxyBypass` 与 `localhost` / `127.0.0.1` / `::1` 合并，loopback 始终排除。
- 两条路由都按请求选择代理；显式代理不可用就报错，不静默退回直连。
- 设置页的代理更改保存后从下一次请求生效，无需重载。只有宿主进程需要重新继承环境变量时才需重启。

## 设置页实现边界

设置读取 / 修改使用宿主 `remote.settings.describe()` / `mutate()`，provider 状态使用 `remote.llm.listProviders()`。AI Studio 与 Vertex AI 的目录与操作通过本包贡献的 `remote.agyAistudio` / `remote.agyVertex` 提供；不调用不存在的 `remote.llm.listModels`。

客户端先挂载贡献型 remote。`remote.settings` / `remote.llm` 是宿主已有服务，必须声明依赖；本包的 `remote.agyAistudio` / `remote.agyVertex` 需等挂载后出现，不能预先作为硬依赖阻止自身挂载。

设置草稿与远端快照分离，只提交已修改字段，支持清空。模型列表整份 `modelOverrides` 作为一个字段参与脏值与冲突判断，规范化后比较，避免键序或写回默认值被误判为未保存修改。外部更新产生冲突时提示并可恢复远端值；保存失败保留草稿。加载、只读与保存期间禁用相应编辑。AI Studio 可清除目录中已不存在的模型设置，Vertex AI 可从本地列表移出模型；两者都不删除上游目录条目。载入时匹配到的退役残留键会显示为未保存的清理项，保存前可放弃。

## 已知限制与绕过

下面这些来自上游 API 或宿主协议层，插件不能完全消除；写在这里避免被误当成故障。

| 限制 | 现状 | 绕过 / 处理 |
|---|---|---|
| AI Studio `INVALID_REPLAY_STATE` | 当前工具历史缺少 Google 思考签名，重试原请求无法补回。 | 重新发起一轮或新会话；插件不伪造入站签名。 |
| 有 token，但查不到实扣金额 | 模型回执返回的是用量，不是金额。 | Vertex 面板仅展示有证据的目录价小计；实际扣款以 Google Cloud 账单为准。 |
| 模型可用性随 key / 项目而异 | 目录会列出对当前 key 或项目不可生成的模型（如 `gemini-2.5-flash` 对新用户停用，生成返回 404 并推荐可用型号）。 | 选择这类模型时 adapter 报可读的 404 上游原话；插件不做逐模型探测过滤，改选目录中可用的模型即可。 |
| 思考档位按型号不同 | AI Studio 与 Vertex AI 的 Gemini Helium 提供 `minimal`–`xhigh` 五档，Gemini 4 Hydrogen / Neon 提供 `xhigh`，其他型号以能力表为准。 | 按实际映射型号选择档位；显式传入不支持的值会报 `UNSUPPORTED_REASONING_EFFORT`。 |
| 图片输入未接入 | 两条路由首期只声明文本输入。 | 图片块请求报 `UNSUPPORTED_MODALITY`；先把图片内容转成文本再发送。 |
| 温度并非总可用 | 能力表列出的 3.x、4 与 Gemini Helium 型号都支持自定义温度，表外型号不一定支持。 | 按实际映射型号查看「参数」；不支持的型号不发送 `temperature`。 |
| Vertex 区域可用性 | `global` / `us` / `eu` 与单区域提供的型号不同，目录按所选位置裁剪。 | 选不到需要的型号时改 `vertexLocation` 后重新拉取；已有模型配置不受拉取影响。 |
| 上下文容量未知 | 目录和能力表均未提供容量，且没有手动设置上下文窗口。 | 宿主压缩引擎对无容量路由会报错；优先选择已知容量的型号，或在该模型的 `modelOverrides` 条目中设置 `contextWindow`。 |

## 排障

| 现象 / 错误码 | 可能原因 | 检查与处理 |
|---|---|---|
| 模型选择器里没有本插件 | 两条路由开关都关闭，或 Client / remote 未装载 | 在设置页开启 AI Studio 或 Vertex AI 并保存；确认 Host 与 Client 同版本，开发时核对 `$mount` 与依赖，避免让贡献型 remote 等待自身。 |
| `AUTH`（AI Studio） | 凭据服务缺席、引用名不对或 key 未配置 | 核对 `aistudioCredentialRef` 指向的凭据是否存在；宿主需装载凭据 provider（如 `dsh-credentials-local`）。日志不要附 key。 |
| `AUTH`（Vertex AI） | 所选来源无法取得令牌 | 在 Vertex AI 页确认生效项目、区域与来源。文件模式核对 Host 可读的 JSON 绝对路径，环境模式核对宿主进程的环境变量，gcloud 模式核对同一系统用户的 ADC 与 gcloud 可执行文件。保存后重新检查凭据。 |
| `FORBIDDEN`（Vertex AI 403） | 账单账号不合格，或缺少 `roles/aiplatform.user` | 按错误文案区分：前者改用合格的付费账单账号，后者在 IAM 里补权限。上游原话不进入错误消息。其他 403 视为账号级限流，已自动延迟重试（见上方「限流自动重试」）。 |
| `INVALID_MODEL` | 模型未配置、映射目标无效或上游 404 | 在设置页重新拉取目录并选择可用型号；核对 `modelOverrides.target` 是否指向存在的 ID。 |
| `UNSUPPORTED_MODALITY` | 请求里带了图片块 | 两条路由首期只支持文本；先把图片转成文本。 |
| `UNSUPPORTED_REASONING_EFFORT` | 所选档位不被该型号支持 | 改用该型号开放的档位；档位列表随映射型号变化。 |
| `AGY_INVALID_PROXY` / 代理相关失败（连接 Google 失败、目录读取超时） | 代理格式、出口或宿主环境继承问题 | 在设置页修正 `proxyUrl` 并保存，下一次请求生效，无需重载。仅在 Host 需要重新继承环境变量时重启。 |
| `REQUEST_LIMIT` | 目录或生成响应超过传输预算 | 减少一次性拉取的模型数量；生成侧缩短输出。目录读取超限不会因为缩短聊天输出而改变。 |
| `PROTOCOL_DRIFT` | 上游响应形态与协议预期不符（如文本模型返回媒体输出） | 记录上游 finishReason 与安全原因；改选文本对话型号。 |
| 有限额，但 Cloud Monitoring 返回 403 | 采样与读取限额有各自的服务要求 | 按提示核对项目计费、Cloud Monitoring API 状态或 `monitoring.timeSeries.list` 权限。读取限额成功也不保证能推理。 |
| 本地用量不完整 | 上游缺回执、切换身份／项目范围、旧版没有保存记录，或本地账本不可写 | 先核对当前范围和存储提示。缺失不是 0；恢复写入不能反推没有保存的历史。 |

异常失败会回收本次连接并保留可读错误；provider 不声明可安全重试错误码，避免宿主整步重放导致重复生成或工具调用。定位后由用户决定是否重试，不将错误掩盖为成功。

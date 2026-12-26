# 配置与环境变量

[返回主页](../README.md) · [使用与排障](reference.md) · [开发与验证](development.md)

主设置以 [`src/settings.ts`](https://github.com/KouzakiUmi/dsh-google-one/blob/main/src/settings.ts) 的 Config 为准。[下方配置清单](#配置清单)的字段位于 `google-one` 插件配置根级，全部是即时（volatile）字段。代理设置保存后从下一次请求生效，无需重载；仅当宿主进程需要重新继承环境变量时才需重启。`proxyBypass` 不提供界面控制项。[Colab](#colab-工具组件)从自己的组件行读取普通配置。

0.1.0 起旧 ACP 模型路由与 OAuth 代理模式已移除，随之删除的配置字段有 `acpEnabled` / `proxyMode` / `autoWarmup` / `binaryPath` / `autoDownload` / `acpVersion` / `extraArgs` / `agyCliPath` / 各段超时与字节预算 / `maxConcurrentSessions` / `queueTimeoutMs` / `reuseSessions` / `resumeSessions` / `keepProcessAfterCancel` / `cancelGraceMs` / `idleRecycleMs` / `orchestrator` / `features` / `cliQuotaEnabled`。这些键留在旧配置里会被忽略，不再出现在设置页。

## 迁移旧组件 ID 与包名

旧版 `dsh-bundle-antigravity-host` 的覆盖项仍使用旧包名时，DSH 会因 `name mismatch` 跳过。先确认目标 Profile 安装的新包为 `dsh-google-one`，并停用旧包，避免两个包同时注册服务。0.1.3 及更早的组件 ID 迁移为 `google-one`、`google-one-aistudio`、`google-one-vertex`、`google-one-colab`。升级后首次启动前，对目标 Profile 的补丁执行下面的脚本；它会保留项目、凭据路径、模型配置和禁用状态，不修改凭据文件。未识别的历史组件（如 `dsh-google-one-colab`）不猜测；如仍需要，请在插件管理页重新配置。新旧覆盖项同时存在时，脚本会停止，不覆盖任一份。

```console
node <目标Profile>/node_modules/dsh-google-one/scripts/migrate-profile.mjs "<目标Profile>/cordis.patch.yml"
```

默认只预览。核对目标后，关闭 DSH 再加 `--write` 执行；工具会保留一份旁路备份，再重新打开 DSH 生效。若无旧覆盖项，不会改写文件。

### 从 0.3.x 升级到 0.4.0

默认安装无需处理。升级后，包自带的 `google-one-antigravity` 组件行随之消失。Profile 中仅针对该行的普通覆盖（没有 `insert`）会因找不到目标而被跳过，可能出现 `entry not found` 告警。

如果你在 Profile 中用 `insert` 另行添加了该组件，已停用的行（`disabled: true`）不会加载。仍启用的行会因 `./antigravity` 导出已移除而导入失败。升级前任选一种处理方式：

- 在 DSH「插件」页停用 `google-one-antigravity`。Web 插件页没有逐行删除按钮，不要卸载整个 Google One 包。
- 关闭 DSH，备份目标 Profile 的 `cordis.patch.yml`，再从 `insert` 列表中只删除该组件项。若它是唯一一项，删除对应的整个 `insert` 块；保留其他组件。

如果曾在 OAR 中自定义 `antigravity` 别名，请一并清理指向 `google-one-antigravity` 的映射。

## 配置清单

设置页的区域可选择继承宿主、global、us、eu，其他区域选择「自定义区域」后输入；仍保存原有 `vertexLocation` 字符串。AI Studio 凭据引用名、手动模型 ID 和模型映射默认折叠，已有值保持不变。服务账号文件模式会展开路径配置，路径仍属于 DSH 宿主而非浏览器设备。

| 字段 | 默认值 | 作用与限制 |
|---|---|---|
| `modelOverrides` | `{}` | 按模型 ID 设置：`enabled` 决定是否出现在选择器，默认只开 Gemini 4 与 Gemini Helium 聊天型号；`name` 覆盖显示名，`target` 指定上游型号，未填则使用原模型。`contextWindow` / `maxTokens` / `temperature` / `stop` / `reasoningEffort` 提供逐模型默认值。思考档位按实际型号映射为 `thinkingBudget`（2.5）或 `thinkingLevel`（3.x 及以后）；未指定且无默认档位时不发送思考字段。`effort` / `supportsImage` 仅为兼容旧配置保留，AI Studio 与 Vertex AI 构造请求时不读取这两项。[参数规则](reference.md#模型目录与请求项) |
| `proxyUrl` | 未设置 | 显式出网代理；留空继承 Host 代理环境，Host 也未配置才直连。AI Studio 与 Vertex AI 两条 HTTP 路由出网都使用它。支持 HTTP / HTTPS CONNECT 与 SOCKS5（`socks5h` 等价 `socks5`），不支持 SOCKS4。 |
| `proxyBypass` | 未设置 | 兼容既有配置的逗号分隔排除列表，支持域名匹配，不支持 CIDR；始终合并 localhost、127.0.0.1、::1。设置页不提供此控制项。 |
| `aistudioEnabled` | `false` | 保存即注册或注销 `aistudio` 模型路由。设置页显示的「已注册」来自宿主注册表。模型发现另行使用该 key 请求 `GET /v1beta/models`，过滤支持 `generateContent` 的聊天模型。 |
| `aistudioCredentialRef` | `AISTUDIO_API_KEY` | 供宿主查找 Gemini API key 的引用名。更改名称先应用草稿，随后才能向新引用写 key。「保存密钥（立即生效）」立即写入宿主凭据存储，成功后清空输入并重新读取掩码和目录。只读凭据由宿主管理。模型请求通过 `x-goog-api-key` 头传递实际 key。 |
| `vertexEnabled` | `false` | 标准 Vertex AI 独立路由开关（保存即注册 / 注销 `vertex-ai` 路由）。 |
| `vertexProject` | 空 | Google Cloud 项目 ID 或编号。留空按顺序读取 DSH Host 环境变量 `GOOGLE_CLOUD_PROJECT`、`VERTEXAI_PROJECT`。项目需启用 Vertex AI API，ADC 身份需有预测权限。生成请求带 `x-goog-user-project` 头标明项目。 |
| `vertexLocation` | 空 | 生成位置：`global`、`us`、`eu` 或如 `us-central1`。留空按顺序读取 `GOOGLE_CLOUD_LOCATION`、`VERTEXAI_LOCATION`，均为空才使用 `global`。已有显式配置优先。模型目录按所选位置裁剪：`global` 提供全部，`us` / `eu` 提供 Flash 线加 Gemini 4 / Helium，单个区域只提供 2.5 线；已有配置中的模型 ID 不会因刷新被删除。 |
| `vertexModels` | `[]` | 已保存的 Gemini 发布商模型 ID。设置页通过「拉取模型」从 Google 发布商目录补充草稿，也可在列表下方按 ID 手动添加（只接受 `gemini-` 开头的聊天型号）；模型参数里的「移出列表」从草稿删除该 ID 并清掉这一行的设置。拉取不删除已有条目。保存后，默认只有 Gemini 4 与 Gemini Helium 文本对话型号进入选择器；其他对话型号可在列表手动启用。选择器仍使用原始 Google ID；`modelOverrides` 继续使用 `vertex-ai-` 前缀，与 `aistudio-` 的配置键隔离。 |
| `vertexAuthMode` | 自动检测 | 取值 `auto`、`service-account`、`environment`、`gcloud`。旧配置没有此字段且已有服务账号路径时，沿用 `service-account`。见[四种来源](#vertex-ai-凭据来源)。 |
| `vertexServiceAccountKey` | 空 | `service-account` 模式使用的 JSON 文件绝对路径。仅在选中此方式时显示，切换来源后保留路径供以后选回。Windows 支持盘符绝对路径及 `%APPDATA%` 展开。设置保存路径，密钥文件在 DSH Host 上读取。 |

示例（不包含 API key、代理密码或账号材料）：

```json
{
  "aistudioEnabled": true,
  "aistudioCredentialRef": "AISTUDIO_API_KEY",
  "vertexEnabled": true,
  "vertexProject": "my-gcp-project",
  "vertexLocation": "global",
  "vertexAuthMode": "auto",
  "proxyUrl": "http://127.0.0.1:7890"
}
```

### Colab 工具组件

在 DSH「插件」页启用 `google-one-colab`（默认关闭），在该组件行的普通配置编辑器中设置以下字段。使用已由同一系统用户配置 ADC 的 Google Colab CLI 0.8.0。

| 字段 | 默认值 | 用途 |
|---|---|---|
| `executable` | 空 | 留空会在 Host 的 PATH 中查找已安装的 CLI。也可填写可执行文件的绝对路径。 |
| `session` | 空 | 留空可列出命名会话和查询 Compute Units。把选中的精确名称填入此字段并保存后，可查看状态、执行代码、传输文件并管理该运行时。创建时在这里填写要分配的新名称。 |
| `executionTimeoutSeconds` | `120` | 每次代码执行的本地最长等待秒数，范围 15–43,200。 |
| `idleTimeoutSeconds` | `90` | 执行时等待下一条内核消息的最长秒数，范围 1–43,200。传给 CLI 的数值不超过本地最长等待。 |

一次性审批会说明运行时名称、操作及其影响。停用组件后若要释放 VM，请在官方 CLI 检查并主动停止。选取会话、运行工作区脚本、下载产物及释放 VM 的示例见 [Colab 工具使用说明](colab.md)。

## 环境变量

环境指 **运行插件的 Host 实际继承的变量**，不是任意终端当前的变量。只检查存在性和继承情况，不在反馈或日志里贴出敏感值。

| 变量 | 用途 |
|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | `environment` 模式的指定文件，也参与 `auto` 模式的查找。变量须在 DSH Host 进程的环境中生效。 |
| `CLOUDSDK_CONFIG` | gcloud 配置目录覆盖，用于定位 `application_default_credentials.json`；未设置时按平台取 `%APPDATA%\gcloud`（Windows）或 `~/.config/gcloud`。 |
| `GOOGLE_CLOUD_PROJECT` / `VERTEXAI_PROJECT` | `vertexProject` 留空时的项目来源，前者优先。 |
| `GOOGLE_CLOUD_LOCATION` / `VERTEXAI_LOCATION` | `vertexLocation` 留空时的区域来源，前者优先；都为空用 `global`。 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 与小写形式 | `proxyUrl` 未设置时的 Host 代理来源；实际选择与注入见 [`proxy-env.ts`](https://github.com/KouzakiUmi/dsh-google-one/blob/main/src/runtime/proxy-env.ts)。 |
| `NO_PROXY` 与小写形式 | Host 代理绕过来源；本机 loopback 始终加入。 |
| `DSH_PROFILE_DIR` | 已启动的 DSH Profile 目录，用于隔离插件自己的用量账本；不是凭据导入位置。 |

AI Studio 模型目录仅在 Host 内存中缓存 5 分钟。Vertex AI 在点击「拉取模型」时读取发布商目录，保存的 `vertexModels` 是用户配置，不是磁盘目录缓存。

### 本地计量数据

用量账本与可重新下载的价格缓存分开存放。账本只保留匿名身份、日期、上游模型和聚合计数；不保存请求正文、原始 API key、项目名、密钥文件路径或访问令牌。不要把账本放进 Obsidian、公共仓库或共享给其他系统用户。价格缓存不含使用流水，删除或失去价格缓存不会令已写入的用量消失。升级前已经丢失的内存统计无法恢复。

普通 Profile 的数据库在 `$DSH_PROFILE_DIR/dsh-google-one/usage/usage.sqlite3`。无 Profile 时回退到系统用户的数据目录，而非价格缓存目录。数据库同时保存用于生成身份摘要的随机密钥；备份时按私有数据处理。保留当日和前 29 个太平洋日，按模型和总行数设置上限。界面默认展示今天，不是历史账单浏览器。诊断时无需导出数据库或提交密钥。

账本面向同一台机器的本地文件系统；文件系统不支持 SQLite 的 WAL 模式时只用内存并提示。多个 Host 可以同时记录用量；运行期间不要单独复制数据库主文件或删除旁边的 SQLite 日志文件。要备份，应先正常关闭所有使用它的 Host 再复制整个私有目录，或使用 SQLite 的一致性备份功能。

Windows 仅使用本地用户的 `%LOCALAPPDATA%` 范围。位于该范围之外的本地 Profile 会映射到其中独立的匿名目录，不会把账本写进外置 Profile、共享路径或目录联接。

若提示「仅内存」，先检查运行 Host 的系统用户能否写入该私有目录；不要改用共享存储或放宽为所有人可写。已经成功落盘的记录不会因此被删除。只在故障期间留在内存的增量不保证恢复；插件不会把不确定是否已提交的记录重放一次，避免重复计数。

<a id="路径选择顺序"></a>

### Vertex AI 凭据来源

选择与运行 DSH Host 的系统用户相符的方式。保存后，Vertex AI 页显示生效项目、区域与候选来源。「检查凭据」显式尝试取得访问令牌。界面只返回来源、目标和结果，后续「拉取模型」才访问发布商目录。[鉴权实现](../src/vertex/adc.ts) · [Google Vertex AI 身份验证指南](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/gcp-auth)

| 界面选项 | `vertexAuthMode` | Host 如何取得凭据 |
|---|---|---|
| 自动检测 | `auto` | 优先使用宿主的 `GOOGLE_APPLICATION_CREDENTIALS`，未指定时查找 gcloud 默认 ADC 文件。默认文件缺席时调用 gcloud。已选文件无法读取、内容无效或换发失败时报告错误；支持的联合身份或服务账号模拟类型可委托给 gcloud。 |
| 服务账号 JSON 文件 | `service-account` | 仅读取 `vertexServiceAccountKey` 指向的 `service_account` JSON。在 Host 内签名、换取访问令牌。文件路径、内容或密钥不可用时报告该来源的错误。 |
| 宿主 GOOGLE_APPLICATION_CREDENTIALS | `environment` | 使用同名环境变量指向的文件。`authorized_user` 和 `service_account` 可直接换发令牌。需 gcloud 处理的联合身份类型仍沿用同一文件。环境变量缺失或指定文件损坏时，需修复该来源。 |
| gcloud ADC | `gcloud` | 由同一系统用户预先配置 gcloud 的应用默认凭据。Host 调用 `gcloud auth application-default print-access-token`，子进程清除 `GOOGLE_APPLICATION_CREDENTIALS` 环境覆盖。 |

未设置 `vertexAuthMode` 的旧 Profile 若已有 `vertexServiceAccountKey`，读取时推断为 `service-account`，其余推断为 `auto`。显式选择的模式始终优先，切回先前方式可继续使用保留的路径。Windows 用户更改系统环境变量后，请完全退出 DSH 并从已继承新环境的进程重新启动。

Host 直接使用 `authorized_user` 或 `service_account` JSON 换取令牌时，`token_uri` 须省略或精确为 `https://oauth2.googleapis.com/token`。其他主机、HTTP 地址、额外路径或参数都会被拒绝，换发请求也拒绝重定向。显式 gcloud 模式遵循本机官方 CLI 的配置，应使用由可信 Google Cloud 管理员提供的凭据。[Google OAuth 令牌交换说明](https://developers.google.com/identity/protocols/oauth2/web-server#offline)

**代理：** 非空 `proxyUrl` 使用显式代理；留空按 Host 环境选择。清空字段不是“强制直连”，显式代理失败也不会静默直连。[代理行为与诊断](reference.md#出网代理)

## 设置页可以做什么

插件设置跟随 DSH 的「语言」设置：选择中文时显示简体中文，其他语言使用英文。切换语言不修改插件配置，也不清空草稿。自定义 DSH Client 组合须包含 `@deepseek-ai/dsh-client-locale` 才会加载该界面。

Google One 设置页里，AI Studio 和 Vertex AI 共用一份草稿，「共享网络设置」位于两页下方。AI Studio 直接显示读取到的目录，修改启用项或参数才需应用。Vertex AI 将新发现的候选合并到草稿，核对后点顶部「应用 … 项更改」。只点「拉取模型」不会提交设置。未应用的凭据、项目、区域或代理变更会暂停受影响的目录或检查操作，不以旧连接的数据冒充新连接。

两张模型表采用与 Unified Router 相同的列表行：开关、显示名与模型 ID、上游默认摘要（上下文 · 输出 · 思考），以及「不在目录」「已改名」「自定义 …」标签。表头支持搜索，并可按全部、已启用、已隐藏、已自定义筛选；启用项排在前面，超过 15 个时分页。「恢复推荐」只清除手动开关，名称和参数保留。默认启用 Gemini 4 与 Gemini Helium 聊天型号，目录中仍提供的旧型号可自行开启。

模型行的「参数」默认收起，展开后可编辑显示名和官方模型 ID 映射，并显示实际映射模型的 Google GenerateContent 兼容性。本地上下文预算、默认输出上限和思考深度用分段按钮选择：首段「默认（上游值）」表示不覆盖，与默认同名的档位合并到首段；上下文和输出还可填任意自定义数值。另可设置温度（型号开放时）和最多 5 条停止序列。上游容量、思考档位和温度开关来自[能力表](../src/adapter/gemini-control-policy.ts)，两条路由共用，按实测记录来源；Vertex 发布商目录不返回这些参数。表外型号不显示容量和档位，只保留可编辑的自定义数值。编辑后在页面顶部应用更改；「恢复参数默认」不更改名称、显示开关或模型映射。单次会话请求传入的输出、思考、温度或停止序列优先于对应默认值。

模型改动合并成一份 `modelOverrides` 保存；清空显示名或映射等于移除该字段。已保存但当前目录缺失的 AI Studio 模型仍会标注「不在目录」，可搜索、编辑，或在参数里用「清除残留设置」删除该键。AI Studio 的键带 `aistudio-` 前缀、Vertex AI 带 `vertex-ai-` 前缀，各自只在对应页出现。

载入时按[退役表](../src/adapter/model-retirement.ts)检查残留配置：去掉旧 `antigravity-` 前缀和档位后缀后，家族 ID 与表项完全一致且已过下线日的键会移出草稿，随保存清理。`aistudio-` / `vertex-ai-` 键不受退役清理影响。保存前可放弃清理；未编辑的其他键保留。

顶部「查看更改范围」列出本次要提交的字段和作用域，不显示字段值、代理地址、密钥或文件路径。「应用 … 项更改」按实际写入的顶层字段计数；逐模型覆盖是一项，其内可涉及两条路由。撤销仅丢弃设置草稿，不会撤回已写入的密钥。切换连接或关闭路由可能停止使用旧连接的生成请求；「已注册」只说明宿主注册了路由，不代表凭据或推理权限已经验证。

AI Studio 仍在点「查看 AI Studio 用量」后才读取。已启用的 Vertex 则直接显示本机今日小计；「查看本地明细」按需展开。「刷新本地用量」不查云端配额、不取新价；「联网查配额」和「联网更新价格」只执行各自的联网请求。只有停留在此页时才定时读取本地统计。[用量与账单的区别](reference.md#用量配额与费用估算)

「联网查配额」使用已应用的项目、区域和官方模型 ID 映射。只需核对固定限额时，可直接看 Service Usage 的结果。若下方提示 Cloud Monitoring 需要启用计费或缺少权限，受影响的是监控采样。插件不会代你启用计费或修改项目权限。[如何读懂配额](reference.md#用量配额与费用估算)

不提供账户切换、删除上游目录条目或付费开关。停用只是不列入选择器，已知模型的显示名、上下文容量与路由仍保留。DSH 会话菜单中选择的思考强度优先于逐模型默认档位。只读 Profile 禁止修改；外部刷新不会覆盖未保存草稿，保存失败保留输入。

<div align="center">

# Google One for DSH

在 DSH 模型选择器中使用 AI Studio 或 Vertex AI。需要运行 Python 或 Notebook 时，可独立启用 Colab 工具。

[![npm](https://img.shields.io/npm/v/dsh-google-one?color=3b82f6&label=npm)](https://www.npmjs.com/package/dsh-google-one)
[![license](https://img.shields.io/badge/license-MIT-64748b)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-64748b)](#兼容性与验证范围)

[快速开始](#快速开始) · [选择接入方式](#选择接入方式) · [配置参考](docs/configuration.md) · [更新记录](docs/changelog.md)

</div>

---

> **需要原来的 Antigravity ACP 功能？** 请前往 [AlaIchhe/dsh-antigravity-acp](https://github.com/AlaIchhe/dsh-antigravity-acp) 查看安装说明、获取更新或反馈问题。
>
> 我已停止维护原来的 Antigravity ACP 项目。很高兴 AlaIchhe 正式接手，沿用原名继续开发。原项目以 [MIT 许可证](LICENSE) 开源，作为原作者，我完全支持他继续维护这个项目。

## 快速开始

使用目标 DSH Profile 的插件管理器安装 `dsh-google-one@0.4.0`（已[移除 Antigravity 子代理](docs/changelog.md)）。在公共 CLI 中可运行下面的命令。[安装与更新](docs/reference.md#安装与更新)

```console
dsh plugin --profile web add dsh-google-one@0.4.0
```

`web` 是公共 CLI 的示例 Profile。DSH NEXT Desktop 请用目标桌面壳提供的 Desktop CLI 或其插件管理页，重载后在设置中打开 **Google One**。[安装与更新说明](docs/reference.md#安装与更新)

**从 0.3.x 升级到 0.4.0**：包自带的 `google-one-antigravity` 行会随升级消失，普通覆盖会被跳过，默认无需处理。若曾用 `insert` 另行添加且仍启用该行，请在升级前到「插件」页停用该组件，或备份 Profile 的 `cordis.patch.yml` 后移除对应的插入项。不要卸载整个 Google One 包。若自定义了 OAR 的 `antigravity` 别名，也请清理该映射。[升级步骤](docs/configuration.md#从-03x-升级到-040)

- **AI Studio** 页签显示宿主对当前凭据引用的读取结果。沿用已有 key，或在密码框直接保存密钥（立即写入凭据库，不属于设置草稿）。启用路由并应用设置，读取目录后选好要在对话中使用的模型。改动引用名时先应用新名称。[AI Studio 使用说明](docs/reference.md#选择-google-服务)
- **Vertex AI** 页签可选自动检测、服务账号 JSON 文件、宿主 `GOOGLE_APPLICATION_CREDENTIALS` 或 gcloud ADC。保存项目、区域和凭据来源，查看生效目标，再按需「检查凭据」。验证成功后可拉取模型，勾选并保存。验证凭据、读取目录和生成各有不同的权限要求。[四种凭据来源](docs/configuration.md#vertex-ai-凭据来源)

## 选择接入方式

| 接入 | 从哪里开启 | 使用的账号或凭据 |
|---|---|---|
| **Google AI Studio** | 设置 → AI Studio | Gemini API key；此 Host 的用量和限流单独显示，项目总量见 AI Studio 看板 |
| **Vertex AI** | Google One 设置 → Vertex AI | 保存项目、区域和凭据来源，通过所选身份访问发布商模型 |
| **Google Colab** | 插件 → Google Colab | 预先配置 ADC 的官方 CLI 可列出会话和 Compute Units。选定命名运行时后，可以执行 Python、脚本或 Notebook，传输文件，创建、重启及停止运行时。[Colab 指南](docs/colab.md) |

AI Studio 与 Vertex AI 可以同时开启。Colab 有独立的组件开关，默认关闭。

| 组件 ID | 包入口 | 用途 |
|---|---|---|
| `google-one` | `dsh-google-one` | 共享设置页与 Host 设置总线 |
| `google-one-aistudio` | `dsh-google-one/aistudio` | AI Studio 模型 provider |
| `google-one-vertex` | `dsh-google-one/vertex` | Vertex AI 模型 provider |
| `google-one-colab` | `dsh-google-one/colab` | Colab 工具 |

**用量与账单不是一回事。** 本插件按身份保存本机观测到的每日用量。已启用 Vertex 时，打开该页先看今日小计；缺回执或单价不会被算成零。只有点「联网查配额」或「联网更新价格」才分别查询相应服务，单纯看小计不触发这两项。AI Studio 只显示用量，不显示结算金额。[怎么看用量、部分估算与旧价](docs/reference.md#用量配额与费用估算)

## 它如何工作

```mermaid
flowchart LR
    D[DSH 对话] --> A[本插件 LlmAdapter]
    A -->|HTTPS · Gemini REST| S[Google AI Studio]
    A -->|HTTPS · Vertex AI REST| V[Vertex AI]
    A -->|工具调用| T[DSH 校验 / 审批 / 执行]
    T -->|工具结果回填同一请求| A
```

AI Studio 与 Vertex AI 两条 HTTP 路由共用 `proxyUrl` / `proxyBypass`。它们分别使用 Gemini API key 所属项目和 Vertex AI 项目的配额与计费。

## 使用前，先知道这些边界

| 边界 | 当前行为 |
|---|---|
| 工具与权限 | Gemini API 对话的工具由 DSH 校验和执行。 |
| 凭据材料 | AI Studio key 经宿主 `credentials` 接缝按引用名解析，不进设置明文 / 日志 / URL；Vertex 服务账号密钥只存路径，密钥内容不进设置 / 日志，token 只留在内存。 |
| 模型参数 | AI Studio 与 Vertex AI 走标准 `generationConfig`；逐模型默认值经 `modelOverrides` 配置，单次会话请求传入的值优先。 |
| 数据可信度 | 缓存、失败、缺字段和未知分别标记；用量是上游返回的快照数据，不是计费数据。 |
| 版本与测试 | 宽 peer 范围是安装条件，不是全部 Core / 平台版本实机兼容证明；隔离测试不替代真实账号与 GUI 验收。 |

## 兼容性与验证范围

| 项目 | 当前声明 / 证据 |
|---|---|
| Node.js | `>=22.19` |
| DSH 宿主版本（`engines.dsh`） | `>=0.2.2-rc.1`；支持该字段的宿主仅按它判定插件版本兼容性 |
| DSH Core peer 范围（npm 安装条件） | `>=0.2.2-rc.1 \|\| >=0.2.3-alpha.3 \|\| >=0.3.0-alpha.1 \|\| >=0.4.0-0`；运行期使用宿主的 LLM、子进程、Typert、附件和凭据模块 |
| Cordis peer 范围 | `~4.1.0 \|\| ~4.2.0-alpha.2 \|\| >=4.2.2-alpha.3 <5.0.0-0` |
| 开发契约基准 | DSH Core **0.2.3-alpha.3**、Cordis **4.2.0-alpha.2**（DSH NEXT 2.0.25-next 内置） |
| 上游协议 | AI Studio `generativelanguage.googleapis.com/v1beta`、Vertex AI `aiplatform.googleapis.com` REST v1。 |
| 验证范围 | 设置页和控件由真实 React 组件配合模拟宿主验证。新鉴权方式尚待真实云账号逐一验收，Colab 的账号余额、付费 VM 与实际执行也待验证。[开发与验证](docs/development.md) · [AI Studio 早期上游实测](docs/aistudio-provider-design.md#11-真实-key-探针核实结论2026-11-27) |

DSH 宿主仅检查最低版本并包含预发布；npm 对新预发布元组有单独的 SemVer 规则。没有硬上限不表示未来的 API 都经过实机测试。

插件复用宿主的核心模块，不私装固定的旧版本。附件和凭据**服务**仍按功能使用：没有附件服务时可文本聊天，没有凭据服务时 AI Studio 无法读取 API key。[完整声明与验证方法](docs/development.md)

## 文档导航

| 你想做什么 | 文档 |
|---|---|
| 安装、连接、拉取模型或排查错误 | [使用与技术参考](docs/reference.md) |
| 调整代理、模型映射或各路由开关 | [完整配置与环境变量](docs/configuration.md) |
| 选择 Colab 会话、执行脚本、取回文件或释放 VM | [Colab 工具使用说明](docs/colab.md) |
| 查看各版本更新、迁移注意与剩余限制 | [更新记录](docs/changelog.md) |
| 构建、测试、打包或维护 npm 发布流程 | [开发、验证与发布](docs/development.md) |

## 许可与反馈

本插件采用 [MIT License](LICENSE)。Colab CLI 从其发行渠道独立获取。

遇到问题请[提交 Issue](https://github.com/KouzakiUmi/dsh-google-one/issues)，附插件版本、**实际 DSH Core 版本**、操作系统、操作步骤和已脱敏错误码。不要附 API key、token、Cookie、完整 OAuth URL、代理密码或凭据文件。

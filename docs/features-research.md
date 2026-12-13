# Google 功能接入范围

[返回主页](../README.md) · [配置](configuration.md) · [开发与验证](development.md)

AI Studio 与 Vertex AI 提供可在 DSH 中选择的模型，Colab 提供可独立启用的工具。各项使用自己的账号或凭据。

| 功能 | 入口 | 身份与范围 |
|---|---|---|
| [AI Studio](reference.md#选择-google-服务) | 设置 → AI Studio | 使用独立的 Gemini API key 提供文本模型，显示此 Host 的用量与限流 |
| [Vertex AI](reference.md#vertex-ai-凭据查找链) | Google One 设置 → Vertex AI | 保存项目、区域和凭据来源后可检查凭据、读取发布商模型和启用对话路由。 |
| [Google Colab](colab.md) | 插件 → Google Colab | 使用配置了 ADC 的官方 CLI 列出会话、查询 Compute Units，在选定运行时执行代码，上传或下载文件，管理运行时生命周期。 |

旧版的 `agy_image_generate` 曾经通过 Antigravity OAuth 代理生成图像，已随该代理在 0.1.0 移除。0.3.0 引入的 Antigravity ACP 子代理曾提供任务委派与订阅额度查询，已于 0.4.0 移除。[版本记录](changelog.md)

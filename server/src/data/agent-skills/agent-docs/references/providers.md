# Provider 协议、共享与授权

## OpenCode 与 DeepSeek Harness SDK

有设置读取权限时，调用 `platform_api` 查管理来源和当前用户已获授权的 Provider ID。

```json
{"action":"call","resource":"agent_config","operation":"list","select":["agents.agent.id","agents.shared_api"]}
```

`GET /api/agent-management` 的 `agents[].shared_api` 只在共享 API 的引擎上出现。`agent_id` 是管理来源，`provider_ids` 是可用 ID，不含密钥。用来源的 `state.providers` 匹配名称。有权限但没有可用项时返回空列表。缺少设置读取权限返回 403。

已有可用项时，按[新建会话](sessions.md)选择 `project.list` 返回的 `launch_providers[].id`，勿把来源 Provider ID 直接当环境 ID。需要新建时，在「Agent 配置 → 新增 Provider」选 OpenCode 或 DeepSeek Harness SDK。填写 API Key 并探测 Responses 或 Chat Completions。网页用来源的 `agent_config.detect_provider` 与 `provider.create`，需要设置写权限。保存到 Codex 后会启动对应 Engine，共用一份配置。网页 Harness 单独配置。未确认保存结果时先刷新来源列表，避免重复创建。

### 为现有 API 添加独立名称

在「新增 Provider」选择 OpenCode 或 DeepSeek Harness SDK，点击「关联已有 Provider」。也可以用当前用户调用以下操作。需要设置写权限和来源使用权限。用 `shared_api.provider_ids` 中的实际 ID 替换占位符，目标 `agentId` 为 `opencode` 或 `deepseek`。请求体仅含以下三个字段，不传凭据。

```json
{"action":"call","resource":"provider","operation":"create","request_id":"<独立请求 ID>","path_params":{"agentId":"opencode"},"body":{"id":"<来源 ID>","kind":"shared_api","name":"OpenCode Provider"}}
```

核对回执的 `state.providers` 和项目的 `launch_providers`。同一引擎的来源或名称重复返回 409，来源不可用或无权访问返回 403，参数不符返回 400。关联沿用来源模型和权限，不复制密钥，不新增 Engine。只有用户要求解除时调用 `provider.delete`，路径传目标引擎的 `agentId` 和该关联的 `providerId`。使用中返回 409。解除后原来源保留。

## 协议与授权

- `POST /api/codex-providers/:providerId/v1/responses` 仅供本机 Codex 运行时使用。Chat Completions 桥接返回 `400: 工具调用与结果未配对` 时核对同批调用是否共用一条 `assistant` 消息，以及每个 `tool_call_id` 是否有对应结果。
- `POST /api/claude-providers/:providerId/v1/messages` 仅供本机 Claude Code 运行时使用。顶层 `system` 与 `messages` 内的系统消息（如 `{"role":"system","content":[{"type":"text","text":"提示"}]}`）可使用字符串或文本块，按顺序合并为 Responses 的 `developer` 或 Chat Completions 的 `system` 提示。未知角色或非文本系统块返回 400。共享的 xAI Responses Provider 通过 Codex 本机桥接处理 Grok 订阅。两个本机路由按 Provider 派生凭据鉴权，并继承来源 Provider 的启用状态和用户访问授权，不能作为 Agent 或浏览器调用的通用上游代理。
- 协议为 `gemini` 的 Codex Provider 由本机 Responses 桥接转发到 Gemini `generateContent` 或 `streamGenerateContent`。官方主机 `generativelanguage.googleapis.com` 使用 `x-goog-api-key`，其他兼容地址使用 Bearer。`cloudcode-pa.googleapis.com` 是订阅入口，外层带 project，内层才是 generateContent。Claude 共享该 Provider 时仍调用 `/v1/messages`，先转成 Responses 再进入这条桥。探测在 OpenAI 模型列表无效或主机为官方 Gemini 时读取 `/models`，并用最多 8 个输出 token 的最小生成确认协议，400 给出的不超过 64 的 `maxOutputTokens` 下限会重试一次。
- Codex 与 Claude 环境列表会显示另一 Agent 中已启用且当前用户有权使用的 Provider。Claude Code 的 Anthropic Messages 请求可经 Responses 或 Chat Completions 上游运行，Codex Responses 请求可经 Anthropic Messages Provider 运行。流式文本、工具调用和工具结果会映射回目标协议。
- 上游是 `api.x.ai` 或 `cli-chat-proxy.grok.com` 且协议为 Responses 时，同一入口会改写 `tools[].type=custom`，并把返回的 `function_call` 恢复成 `custom_tool_call`。保存的地址以 `/responses` 结尾时不会再拼一次。
- Grok 订阅由有设置写权限的用户在 Codex 新增 Provider 页授权。网页在 `/api/agent-management/codex/grok-subscription/` 下依次 POST `start`（`automatic:true`，返回 `sessionId`、`authUrl`、`state`、`automatic`）、`models`（同一用户的 `sessionId`，等待时返回 `pending`，手动授权可附 `callback`，取消传 `cancel:true`）和 `complete`（如 `{"sessionId":"…","models":["grok-4.7"],"defaultModel":"grok-4.7"}`，可附 `providerId`、`name`）。预览后由用户选择并保存，默认模型须在已选列表中。旧客户端仍可直接传 `callback` 完成登录。过期后重新开始，保存后检查 `restarted` 和 `warning`。

- Gemini 订阅同样由有设置写权限的用户在 Codex 新增 Provider 页授权。网页在 `/api/agent-management/codex/gemini-subscription/` 下依次 POST `start`（`automatic:true`，返回 `sessionId`、`authUrl`、`state`、`automatic`）、`models`（同一用户的 `sessionId`，等待时返回 `pending`，手动授权可附 `callback`，取消传 `cancel:true`）和 `complete`（如 `{"sessionId":"…","models":["gemini-2.5-flash"],"defaultModel":"gemini-2.5-flash"}`，可附 `providerId`、`name`）。登录使用 Google 账号，本机密封保存刷新令牌和 Code Assist 项目。Codex 仍发 Responses，本机桥把它包进 `generateContent` 后发往 `cloudcode-pa.googleapis.com`。Claude 共用这个 Provider 时先转成 Responses，再走同一条桥。过期后重新开始，保存后检查 `restarted` 和 `warning`。

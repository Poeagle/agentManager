# Provider 协议、共享与授权

## 调整 Provider 计费倍率

Codex、Claude、openCode、dsh 和 Pi 共用此操作。按引擎和 ID 用 `provider.read` 检查 `provider.fields` 中的 `providerRateMultiplier`。官方 API 固定 1×，只读。第三方网关没有单独定价时按官方参考价折算。支持自动同步的网关允许手动覆盖。

有设置写权限时，创建可附 `fields.providerRateMultiplier`，仅修改倍率用以下请求。字符串必须为正数，整数最多 4 位，小数最多 6 位。空串清除倍率，恢复按参考原价估算。无效值或修改官方倍率返回 400，权限不足返回 403。

```json
{"action":"call","resource":"provider","operation":"update","request_id":"rate-change-1","path_params":{"agentId":"pi","providerId":"<实际 ID>"},"body":{"fields":{"providerRateMultiplier":"0.09"}}}
```

从返回的 `state.providers` 核对目标配置，按需用 `provider.read` 复查。仅改倍率无需探测、重填密钥或重启。新费率用于后续请求，历史费用保持原值。

## openCode、dsh 或 Pi

在「Agent 配置 → 新增 Provider」选择 openCode、dsh 或 Pi，填写独立的 ID、显示名称、OpenAI 兼容 API 地址和 API Key。探测并启用模型后保存。编辑时留空保留原密钥，更换地址须重新填写。不要在对话中索要或输出密钥。

用当前用户调用 `platform_api`。读取配置需要设置读权限，探测和写入需要设置写权限，权限不足返回 403。

```json
{"action":"call","resource":"agent_config","operation":"list","select":["agents.agent.id","agents.state.providerManagement","agents.state.providers.id"]}
```

`state.providerManagement.editor=api` 表示在目标引擎直接管理。对 `agentId=opencode`、`deepseek` 或 `pi`，用 `agent_config.detect_provider` 传已保存的 `providerId`，或通过安全客户端传 `endpoint` 和 `apiKey`。`provider.create` 接收 `id`、`name`、`kind=api`、`apiKey`、`fields`，其中包含 `baseUrl`、`protocol`（`responses` 或 `chat_completions`）、`models`，可附 `availableModels` 和已启用的 `defaultModel`。同一引擎内 ID 或名称重复返回 409，参数错误返回 400。

```json
{"action":"call","resource":"provider","operation":"update","request_id":"rename-provider-1","path_params":{"agentId":"pi","providerId":"<实际 ID>"},"body":{"name":"Pi Provider"}}
```

用 `provider.read` 核对配置，用 `project.list` 的 `launch_providers` 选择[会话](sessions.md)环境。只有用户要求时才用 `provider.delete` 删除配置和密钥，使用中返回 409。

历史 `shared_api` 仅在用户要求转为独立配置时由有来源权限的管理员对原记录调用 `provider.update`，请求体仅传 `{"kind":"api"}`。一次复制当前连接、密钥、启用模型和使用权限，原 Provider 保留，之后分别维护。

## 协议与授权

- `POST /api/codex-providers/:providerId/v1/responses` 仅供本机 Codex 运行时使用。Chat Completions 桥接返回 `400: 工具调用与结果未配对` 时核对同批调用是否共用一条 `assistant` 消息，以及每个 `tool_call_id` 是否有对应结果。
- `POST /api/claude-providers/:providerId/v1/messages` 仅供本机 Claude Code 运行时使用。顶层 `system` 与 `messages` 内的系统消息（如 `{"role":"system","content":[{"type":"text","text":"提示"}]}`）可使用字符串或文本块，按顺序合并为 Responses 的 `developer` 或 Chat Completions 的 `system` 提示。未知角色或非文本系统块返回 400。共享的 xAI Responses Provider 通过 Codex 本机桥接处理 Grok 订阅。两个本机路由按 Provider 派生凭据鉴权，并继承来源 Provider 的启用状态和用户访问授权，不能作为 Agent 或浏览器调用的通用上游代理。
- 协议为 `gemini` 的 Codex Provider 由本机 Responses 桥接转发到 Gemini `generateContent` 或 `streamGenerateContent`。官方主机 `generativelanguage.googleapis.com` 使用 `x-goog-api-key`，其他兼容地址使用 Bearer。`cloudcode-pa.googleapis.com` 是订阅入口，外层带 project，内层才是 generateContent。Claude 共享该 Provider 时仍调用 `/v1/messages`，先转成 Responses 再进入这条桥。探测在 OpenAI 模型列表无效或主机为官方 Gemini 时读取 `/models`，并用最多 8 个输出 token 的最小生成确认协议，400 给出的不超过 64 的 `maxOutputTokens` 下限会重试一次。
- Codex 与 Claude 环境列表会显示另一 Agent 中已启用且当前用户有权使用的 Provider。Claude Code 的 Anthropic Messages 请求可经 Responses 或 Chat Completions 上游运行，Codex Responses 请求可经 Anthropic Messages Provider 运行。流式文本、工具调用和工具结果会映射回目标协议。
- 上游是 `api.x.ai` 或 `cli-chat-proxy.grok.com` 且协议为 Responses 时，同一入口会改写 `tools[].type=custom`，并把返回的 `function_call` 恢复成 `custom_tool_call`。保存的地址以 `/responses` 结尾时不会再拼一次。
- Grok 订阅由有设置写权限的用户在 Codex 新增 Provider 页授权。网页在 `/api/agent-management/codex/grok-subscription/` 下依次 POST `start`（`automatic:true`，返回 `sessionId`、`authUrl`、`state`、`automatic`）、`models`（同一用户的 `sessionId`，等待时返回 `pending`，手动授权可附 `callback`，取消传 `cancel:true`）和 `complete`（如 `{"sessionId":"…","models":["grok-4.7"],"defaultModel":"grok-4.7"}`，可附 `providerId`、`name`）。预览后由用户选择并保存，默认模型须在已选列表中。旧客户端仍可直接传 `callback` 完成登录。过期后重新开始，保存后检查 `restarted` 和 `warning`。

- Gemini 订阅同样由有设置写权限的用户在 Codex 新增 Provider 页授权。网页在 `/api/agent-management/codex/gemini-subscription/` 下依次 POST `start`（`automatic:true`，返回 `sessionId`、`authUrl`、`state`、`automatic`）、`models`（同一用户的 `sessionId`，等待时返回 `pending`，手动授权可附 `callback`，取消传 `cancel:true`）和 `complete`（如 `{"sessionId":"…","models":["gemini-2.5-flash"],"defaultModel":"gemini-2.5-flash"}`，可附 `providerId`、`name`）。登录使用 Google 账号，本机密封保存刷新令牌和 Code Assist 项目。Codex 仍发 Responses，本机桥把它包进 `generateContent` 后发往 `cloudcode-pa.googleapis.com`。Claude 共用这个 Provider 时先转成 Responses，再走同一条桥。过期后重新开始，保存后检查 `restarted` 和 `warning`。

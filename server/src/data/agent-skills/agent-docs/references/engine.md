# 引擎迁移与模型配置

## 切换 Engine

在 Projects 或 Channels 中，创建该 agent 的管理员可在会话空闲、队列清空后切换。需要会话写入、新建、控制权限及目标账号使用权限。Claude Code 目标列表包含已启用且当前用户有权使用的共享 Codex API Provider，可选其原有模型 ID。Grok 订阅沿用来源账号认证。子 agent 和隔离分享会话不支持。用 `platform_api.search` 搜索「切换 Engine」，再用 `describe` 核对接口。

1. 用 `GET /api/sessions/:id/controls` 读取 `agent.id`、`native_id` 和 `engine_targets`。从目标的 `environments` 选账号。空列表表示当前没有可切换目标。
2. 用 `GET /api/sessions/:id/engine-models` 查询 `agent_id` 和 `environment_id` 对应的 `models`。按返回值选 `model_id`，仅在 `reasoning_efforts` 提供选项时传 `reasoning_effort`。
3. 调用 `POST /api/sessions/:id/engine`。网页默认 `brief` 带入最近 5 轮节选，`full` 带入最多 256 KiB 公开对话、可用工具记录和附件引用，`empty` 从空白上下文开始。将下面的示例值换成查询结果。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/engine","request_id":"switch-engine-1","path_params":{"id":"agent-id"},"body":{"expected_agent_id":"codex","expected_native_id":"source-id","agent_id":"claude","environment_id":"claude-provider:anthropic","model_id":"selected-model","mode":"brief"}}
```

切换后用 `GET /api/sessions/:id/environments` 核对 `current` 与所选 `environment_id` 一致，再从 `controls` 核对 `provider` 和 `model`。例如共享环境 `claude-provider:_codex_example` 对应 `provider` 为 `_codex_example`。当前项 `can_control=false` 时可显示和使用，不能作为同引擎换号目标。

`full` 保留来源。`brief` 和 `empty` 在归档后删除旧平台记录和原生文件，`previous_conversation_deletion` 返回 `pending` 或 `failed`。成功后核对 `session` 新绑定、原会话 `history_id` 和可选的 `warning`，通过 `controls.engine_transfer` 查看来源、方式和字节数。切换保留草稿，等待用户发送。400 检查参数，403 检查权限，404 检查可见范围，409 核对来源、执行状态、历史大小和目标可用性。503 或响应丢失时先查当前绑定与原请求回执，避免重复切换。

## 查询和调整模型

查看原生 Codex Engine 状态时调用 `GET /api/agent-management/:agentId/providers/:providerId`，将路径变量分别填为 `codex` 和 `native`。接口需要 Agent API 和设置的读取权限，只有原生协议初始化成功才会报告就绪。短暂断连由平台后台恢复。具备设置写权限的用户可以显式停止 Engine，暂停当前后端进程的恢复，之后用启动或重启恢复监测。

修改原生 Codex 模型前核对 `provider.authentication.mode`。`account` 的模型目录只读，直接修改返回 409。`api` 模式用 `GET /api/agent-management/:agentId/model-configs` 读取 `provider=native` 的模型配置，包含保存的停用模型。`PUT` 同路径的 `models` 数组可按 `provider` 和 `model` 修改目录中已有模型的 `contextWindow` 和 `supportsImages`。

保存原生 API 模型表需要 Agent API 和设置写权限，先确认绑定任务空闲。`availableModels` 包含所有保留的模型，`models` 是启用项，`defaultModel` 必须已启用。上下文、图片覆盖以 JSON 字符串传递。以下请求会保存目录并重启 Engine，替换示例模型后通过 `platform_api.call` 提交。需要进度流时使用同路径的 `/update-stream`。

```json
{"endpoint_id":"PUT /api/agent-management/:agentId/providers/:providerId","path_params":{"agentId":"codex","providerId":"native"},"body":{"fields":{"models":["model-a"],"availableModels":["model-a","model-b"],"defaultModel":"model-a","modelContextOverrides":"{\"model-a\":{\"context_window\":128000}}","modelImageOverrides":"{\"model-a\":true}"}}}
```

独立 Codex Provider 的 Engine 离线时，把环境 ID `provider:<id>` 中的 `<id>` 填入 `providerId`。先用同一 GET 接口核对 Socket 握手状态。经用户授权并具备 Agent API 和设置写权限后调用 `POST /api/agent-management/:agentId/providers/:providerId/action`，请求体为 `{"action":"start"}`。启动保留原 Provider 的配置和会话绑定，已有可连接的 Engine 会继续运行。仍有进程但握手失败时返回 409，先查对应 Provider 的运行信息。停止或重启需要确认绑定 agent 的任务均已结束。需要读取进度时使用同路径下的 `action-stream` 端点和文件传输工具。

提交后读回当前绑定、模型和迁移后的对话。需要在同一引擎内更换账号时用[切换账号](allocation.md#切换已有-codex-agent-的账号)。

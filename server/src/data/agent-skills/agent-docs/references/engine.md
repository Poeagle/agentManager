# 引擎迁移与模型配置

## 切换 Engine

Agent 直接调用 `session.switch_engine`。仅网页登录的管理员本人可选用 `POST /api/sessions/:id/engine/prepare`，请求体与下方迁移示例相同，返回 `{ready:boolean}`。只准备空白进程，不提交切换、不读取来源历史；未就绪仍可正常切换。

在 Projects 或 Channels 中，创建该 agent 的管理员可在会话空闲、队列清空后切换。需要会话写入、新建、控制权限及目标账号使用权限。可在 Codex、Claude Code、OpenCode、dsh、Pi 和 Freehand 之间切换。OpenCode、dsh、Pi、Freehand 只列已启用且有权使用的 Provider，使用返回的环境 ID。Claude Code 目标列表包含已启用且当前用户有权使用的共享 Codex API Provider，可选其原有模型 ID。Grok 订阅沿用来源账号认证。子 agent 和隔离分享会话不支持。用 `platform_api.discover` 查 `session.switch_engine` 核对接口。

Freehand、Pi、OpenCode 和 dsh 可保留引擎切换账号或 API Key。查询 `account_target.name` 和 `account_target.current` 确认当前显示名称和环境 ID。旧版没有名称时可读 `controls.provider`，只能选择 `account_target.environments` 返回的其他账号。切换账号和引擎时，同一上游同一 Key 的旧绑定只显示一次。当前绑定的其他别名不列为换号目标。例如 dsh 已用某个 API Key，Pi 也配置过该 Key，不能用 Pi 的别名在 dsh 内重复换号。网页默认完整迁移。用户未确认目标时只查询。换号会向目标账号提交后续输入和选定的历史，原有模型缓存不保证延续。

1. 用 `GET /api/sessions/:id/controls` 读取 `agent.id`、`native_id` 和 `engine_targets`。跨引擎时从目标的 `environments` 选账号，同引擎时用 `account_target.environments`。空列表表示当前没有可切换目标。
2. 用 `GET /api/sessions/:id/engine-models` 查询 `agent_id` 和 `environment_id` 对应的 `models`。按返回值选 `model_id`，仅在 `reasoning_efforts` 提供选项时传 `reasoning_effort`。
3. 调用 `POST /api/sessions/:id/engine`。网页跨引擎默认 `brief` 带入最近 5 轮节选，`full` 带入最多 256 KiB 公开对话、可用工具记录和附件引用，`empty` 从空白上下文开始。将下面的示例值换成查询结果。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/engine","request_id":"switch-engine-1","path_params":{"id":"agent-id"},"body":{"expected_agent_id":"codex","expected_native_id":"source-id","agent_id":"claude","environment_id":"claude-provider:anthropic","model_id":"selected-model","mode":"brief"}}
```

例如 dsh 同引擎换号时，使用下面的请求。模型和可选强度须经第 2 步核实，失败先检查当前绑定。403 表示目标不可用或权限不足，409 检查来源是否变化、会话是否空闲及目标模型。503 表示结果未知，勿自动重试。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/engine","request_id":"switch-account-1","path_params":{"id":"agent-id"},"body":{"expected_agent_id":"deepseek","expected_native_id":"source-id","agent_id":"deepseek","environment_id":"target-account-id","model_id":"selected-model","mode":"full"}}
```

Freehand、Pi、OpenCode 和 dsh 切换后核对 `controls.account_target.current`、`provider`、`model` 和新 `native_id`。Codex 和 Claude 切换后用 `GET /api/sessions/:id/environments` 核对 `current` 与所选 `environment_id` 一致，再从 `controls` 核对 `provider` 和 `model`。例如共享环境 `claude-provider:_codex_example` 对应 `provider` 为 `_codex_example`。当前项 `can_control=false` 时可显示和使用，不能作为同引擎换号目标。

例如切换到 Pi，使用 `agent_id=pi` 和目标列表中的 `environment_id`，从该环境选择模型。dsh 的 ID 是 `deepseek`。

`full`、`brief` 和 `empty` 在目标就绪后返回，后台归档再删除旧平台记录和原生文件。归档期间历史查询可能返回 `archive_state=pending`，失败时保留旧记录，可按 `history_id` 重试清理，`previous_conversation_deletion` 返回 `pending` 或 `failed`。成功后核对 `session` 新绑定、原会话 `history_id` 和可选的 `warning`，通过 `controls.engine_transfer` 查看来源、方式和字节数。切换保留草稿，等待用户发送。400 检查参数，403 检查权限，404 检查可见范围，409 核对来源、执行状态、历史大小和目标可用性。503 或响应丢失时先查当前绑定与原请求回执，避免重复切换。

## 查询和调整模型

查看原生 Codex Engine 状态时调用 `GET /api/agent-management/:agentId/providers/:providerId`，将路径变量分别填为 `codex` 和 `native`。接口需要 Agent API 和设置的读取权限，只有原生协议初始化成功才会报告就绪。短暂断连由平台后台恢复。具备设置写权限的用户可以显式停止 Engine，暂停当前后端进程的恢复，之后用启动或重启恢复监测。

修改原生 Codex 模型前核对 `provider.authentication.mode`。`account` 的模型目录只读，直接修改返回 409。`api` 模式用 `GET /api/agent-management/:agentId/model-configs` 读取 `provider=native` 的模型配置，包含保存的停用模型。`PUT` 同路径的 `models` 数组可按 `provider` 和 `model` 修改目录中已有模型的 `contextWindow` 和 `supportsImages`。

保存原生 API 模型表需要 Agent API 和设置写权限，先确认绑定任务空闲。`availableModels` 包含所有保留的模型，`models` 是启用项，`defaultModel` 必须已启用。上下文、图片覆盖以 JSON 字符串传递。以下请求会保存目录并重启 Engine，确认保留清单、默认模型与新请求 ID 后，用 `platform_api.call` 提交。重启后读回目录、默认模型和握手状态。需要进度流时使用同路径的 `/update-stream`。

```json
{"action":"call","endpoint_id":"PUT /api/agent-management/:agentId/providers/:providerId","request_id":"save-models-1","path_params":{"agentId":"codex","providerId":"native"},"body":{"fields":{"models":["model-a"],"availableModels":["model-a","model-b"],"defaultModel":"model-a","modelContextOverrides":"{\"model-a\":{\"context_window\":128000}}","modelImageOverrides":"{\"model-a\":true}"}}}
```

独立 Codex Provider 的 Engine 离线时，把环境 ID `provider:<id>` 中的 `<id>` 填入 `providerId`。先用同一 GET 接口核对 Socket 握手状态。经用户授权并具备 Agent API 和设置写权限后调用 `POST /api/agent-management/:agentId/providers/:providerId/action`，请求体为 `{"action":"start"}`。启动保留原 Provider 的配置和会话绑定，已有可连接的 Engine 会继续运行。仍有进程但握手失败时返回 409，先查对应 Provider 的运行信息。停止或重启需要确认绑定 agent 的任务均已结束。需要读取进度时使用同路径下的 `action-stream` 端点和文件传输工具。

提交后读回当前绑定、模型和迁移后的对话。需要在同一引擎内更换账号时用[切换账号](allocation.md#切换已有-agent-的账号)。

## 移动到项目

创建者需为管理员，有来源会话写入权限、目标项目同类 agent 创建权限和账号使用权。用 `projects.list` 核对目录，通过 `agents.list` 和 `GET /api/sessions/:id/controls` 确认来源项目和当前 `native_id`。在另一个 agent 调用，逐个处理空闲且没有排队消息的独立项目 agent。先核实共享授权、有效分享链接、父子关联和定时任务绑定。存在这些关联时无法移动，勿自动解除。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/move-project","request_id":"move-1","path_params":{"id":"agent-id"},"body":{"source_project_id":"source","target_project_id":"target","expected_native_id":"native-id"}}
```

每项使用独立请求 ID。成功后核对原 agent ID、目标 `session.project_id`、新的原生标识和可回查的历史。平台简要压缩后在目标目录继续，原项目文件留在原处。检查清理状态和 `warning`。403 检查权限，409 按提示核对关联、空闲状态或最新归属。503 或断线先核对原请求回执及当前归属，勿重新提交。

## Agent 程序管理

有平台设置读权限时，用 `platform_api` 查询服务器上注册的所有 Agent 程序。

```json
{"action":"call","resource":"agent_program","operation":"list","select":["programs.agent.label","programs.status","programs.version","programs.latestVersion","programs.publishedAt","programs.scope","programs.inUse","programs.canUpdate"]}
```

`version` 是本机程序版本，`publishedAt` 是 `latestVersion` 的发布时间。未知值为 null。`status` 为 installed、missing、error 或 unsupported。检测失败时查 `detail`，安装目标固定时查 `installVersion`。

`scope` 指安装来源，managed 为平台独立目录，local 为平台本地 npm 包，global 为服务器全局 npm 包，environment 为 Python 虚拟环境。已安装但来源未知时显示「外部管理」。`inUse` 表示有 agent 绑定或正在启动，`canUpdate` 表示能确认有更高版本且来源可管理。

普通会话启动命令在「Agent 配置 → Agent 程序 → 操作 → 编辑」。以 `programs[].agent.id` 拼出 `session_<id>_command`，只读取目标字段。以 Pi 为例：

```json
{"action":"call","resource":"platform","operation":"settings","select":["settings.session_pi_command"]}
```

网页通过 `PUT /api/settings` 提交单项，例如 `{"settings":{"session_pi_command":"/opt/tools/pi"}}`。Claude 和 Codex 沿用设置写权限及 CLI 权限参数。带 `executable` 的程序只允许有设置写权限的网页管理员改路径，空字符串恢复 `executable.defaultCommand`。按 `executable.hint` 填程序名或绝对路径，Freehand 需填虚拟环境内的 `bin/freehand`。路径无效返回 400，越权返回 403，程序操作进行中返回 409。保存后核对返回值与重新检测的版本，新启动的进程使用新路径。

有设置写权限的管理员在网页「Agent 配置 → Agent 程序 → 操作」执行变更。网页向 `POST /api/settings/agent-programs/:agentId/:action` 提交请求，`agentId` 取自 `programs[].agent.id`。网页用请求头 `Prefer: respond-async` 取得 HTTP 202 和 `{job}`，关闭页面后后台继续。省略该请求头时等待下表中的最终结果。

查询更新、安装和卸载进度用 `GET /api/settings/agent-programs/progress`，沿用设置读权限。

```json
{"action":"call","resource":"agent_program","operation":"progress"}
```

`jobs` 每种程序只列最近一次操作。按 `agentId` 和任务 `id` 核对 `action`、`elapsedMs` 和 `state`。`running` 时 `stage` 依次为可选的 queued、checking、applying、verifying。`succeeded` 查验证后的 `version`，卸载后为 null。`failed` 查 `error` 并重新检查列表。结果在内存保留五分钟，服务重启后清除。回执缺失时先核对 `agent_program.list`，避免重复提交。

| 操作 | action | 请求体与条件 | 成功结果 |
|---|---|---|---|
| 安装 | `install` | 未安装，提交 `{}` | installed 和验证版本 |
| 更新 | `update` | `canUpdate=true`，提交该行来源，如 `{"scope":"global"}` | installed 和验证版本 |
| 卸载 | `uninstall` | 已安装、来源已知且 `inUse=false`，确认后提交该行来源，如 `{"scope":"managed"}` | missing 和 null 版本 |

全局 npm 包变更影响平台外的同一命令。400 检查参数，403 检查网页登录与权限，409 刷新核对占用、来源和版本，502 检查网络、安装工具和目录权限。连接中断后先重新查询状态。

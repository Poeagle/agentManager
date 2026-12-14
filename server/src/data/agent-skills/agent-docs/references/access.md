# 平台身份、授权和 API

平台新建 agent 时记录创建人、项目和 agent ID。支持的运行时在启动时自动获得这项技能的名称和入口，以及供客户端读取的 agent 凭据。技能正文只在 Agent 决定使用时读取。

```sh
python3 scripts/platform_api.py capabilities
```

客户端自动使用平台注入的本地 API 地址与会话凭据。命令需要位置参数 ID 时把选项放在 `--` 前面、把 ID 放在 `--` 后面，兼容以连字符开头的 ID。这个命令不需要任何认证参数。凭据留在运行时，禁止打印、读取给用户看或塞入任务消息。只向平台指定的地址发请求。

如果客户端报告「当前运行时未提供 Agent Manager 协作连接」，请求尚未到达平台。Codex 引擎在新建、换号复制历史和冷恢复时读取当前 agent 的凭据。已加载的旧会话若缺少连接，可在当前轮结束后切换至有权控制的另一账号，保留对话历史和 agent 身份。恢复后用 `agents.whoami` 或 `capabilities` 核对身份，再投递原消息。

`GET /capabilities` 返回当前有效的 `user`、`source_tab_id`、`parent_tab_id`、`project_id`、`operations` 和 `limits`。`parent_tab_id` 标明创建当前子 agent 的父 agent，直接创建的根 agent 返回 `null`。其中的用户就是平台记录的创建人。服务器每次请求重新检查账户、项目、agent 可用性和操作权限。所有写操作按这个身份执行。用户切换浏览器账户与已有 agent 的创建人是两回事。关闭 agent 或撤销授权后，旧 agent 凭据失效。

| 已声明的操作 | 接口 | 用途 |
|---|---|---|
| `list-tabs` | `GET /tabs` | 查找自己创建或被直接分享、且仍有项目权限的 agent，支持 `--project-id`。 |
| `read-tab` | `GET /tabs/{tab_id}` | 读取状态和少量近期公开消息。 |
| `tab-controls` | `GET /tabs/{tab_id}/controls` | 查看目标当前执行设置、待应用设置和绑定内的可用选项。 |
| `update-tab-controls` | `POST /tabs/{tab_id}/controls` | 原地修改自己有权控制的 agent。 |
| `tab-environments` | `GET /tabs/{tab_id}/environments` | 查看 Codex 当前账号、可切换账号和目标模型。 |
| `switch-tab-environment` | `POST /tabs/{tab_id}/environments` | 切换自己有权控制的空闲 Codex agent，保留原生历史及原模型和推理强度。可成对显式覆盖模型和推理强度。 |
| `call-batch` | `POST /invoke-batch` | 批量调用受支持的工具动作，读每项的接口及业务结果。 |
| `channel-notices`、`continue-channel-notice` | `GET /channel-notices`、`POST /channel-notices/continue` | 查企微通知候选并用返回的消息和路由 ID 续接。 |
| `inbox` | `GET /inbox` | 按收件顺序核对来信与回传地址。 |
| `read-message` | `GET /inbox/{message_id}` | 读取自己已收到的指定消息完整正文。 |
| `execution-options` | `GET /execution-options` | 按需查询当前 agent 绑定的 Provider、模型和额度。 |
| `create-tab` | `POST /tabs` | 以创建者身份启动新 agent 并可选投递首条任务。 |
| `delete-tab` | `POST /tabs/{tab_id}/delete` | 关闭同项目且有效权限为可删除的其他 agent。用已验收的结果 ID 可关闭空闲直属子 agent 并保留历史。 |
| `stop-child-turn` | `POST /tabs/{tab_id}/stop` | 按已确认的原生会话和轮次停止直属子 agent 执行。 |
| `send-message` | `POST /messages` | 向同一用户在有权访问的项目中的 agent 投递工作、问题或结果。 |
| `open-batch` | `POST /batches` | 开启本轮并行任务的回传批次。 |
| `seal-batch` | `POST /batches/{batch_id}/seal` | 结束登记，等待本轮结果。 |
| `read-batch` | `GET /batches/{batch_id}` | 原派发 agent 核对任务、结果和唤醒状态。 |
| `operation` | `GET /operations/{request_id}` | 查询已有操作和逐目标回执。 |

agent 协作读取需要 Agent API 读权限，协作写入需要对应写权限。通用调用承接当前平台用户，授权与资源校验由原接口执行。平台会根据 Agent 的适配能力列出操作和执行配置。配置变更、跨项目授权、对外发送等工作仍分别使用项目原有流程。收到授权失败时子 Agent 把具体受阻操作回传父 Agent，由协调 Agent 判断是否需要用户决定。当前运行时没有注入协作能力时，仅使用已获授权的当前会话能力。

## 分层权限与分享

用 `platform_api` 搜索「用户功能权限上限」，读详情后通过 `invoke` 调用。先读 `GET /api/rbac/me` 的 `features` 和 `feature_limits`。`GET /api/rbac/users/:id/features` 需要用户和角色查看权，返回个人 `feature_limits`、角色 `role_limits`、生效 `effective_limits` 和基础 `permissions`。多角色基础授权取最高，功能限制取最严。受限操作返回 403，当前身份不可见的目录项返回 404。

例如用户要求只允许某成员查看 Git，先读取个人限制，保留其他项并把 `git` 设为 `read`。用 `PUT /api/rbac/users/:id/features` 提交 `path_params` 中目标 `id`、唯一 `request_id` 和完整 `body`，原限制为空时可用 `{"feature_limits":{"git":"read"}}`。写入需要用户查看和角色修改权。清除单项时移除对应键，空对象清除全部个人限制。管理员目标返回 409，无效键或级别返回 400。创建或更新自定义角色也可提交 `feature_limits`，更新时省略会保留已有设置。

用 `GET /api/users/:id/codex-environments` 查询已配置的 Codex 与 Claude Engine，需用户和设置查看权。确认 `agent_id`、`id` 与 `can_control`。同路径 `PUT` 需用户和设置修改权，额外角色还需角色修改权。仅提交变更项，例如 `{"entries":[{"id":"native","access":"use"}]}`。`inherit` 继承，`deny` 禁止，`use` 仅使用，`allow` 允许使用和控制。

平台功能角色、项目权限、agent 直授和 Engine 使用权共同决定最终权限。项目与 agent 级别为 `read < write < delete`，项目级别限制直授上限。项目可写时创建者可删除自己的普通 agent。成员需有项目和 Engine 权限。创建者或管理员搜索「agent 授权 只读 可编辑 删除」，用 `GET /api/sessions/:id/access` 查看候选成员、授予级别、有效级别、授权人和时间。用 `PUT /api/sessions/:id/access/:userId` 授权，`DELETE` 撤销。变更写入事件历史。

`requires_review=true` 时，仅创建者可以首次分享已确认的 `shared_history` 正文（1 至 32000 字符）。接收者用返回的 `shared_session_id` 读取 `GET /api/sessions/:id` 的 `shared_history`。有写权限者用 `POST /api/sessions/:id/resume` 发送 `initial_input` 启动独立对话。个人记忆、Skill、原生上下文和附件留在原会话，删除权限仅适用于独立对话。调整级别时省略正文，换正文先撤销再分享。409 时重新读取授权和会话状态。按人授权和匿名链接分别管理，已加载个人知识的原会话仅支持按人分享摘录。

```json
{"endpoint_id":"PUT /api/sessions/:id/access/:userId","path_params":{"id":"原 agent ID","userId":"成员 ID"},"body":{"level":"read","shared_history":"已确认的评审结论"},"request_id":"本次分享唯一 ID"}
```

项目授权由项目所有者、管理员或具备 `project_access` 写权限的人管理。接口为 `GET /api/projects/:id/access`、`PUT /api/projects/:id/access/:userId` 和 `DELETE /api/projects/:id/access/:userId`。写入体包含 `access_level`（`read`、`write`、`delete` 或 `null`）、`can_session`、`can_terminal` 与 `session_clients`。只读项目不能创建会话或终端；终端输入与项目文件、Git 写入需要项目写权限。Agent 环境的“可使用”允许托管会话；“可控制”还允许打开原始终端及账号级控制。撤销环境使用权会停止该用户在该环境运行的会话；已结束的本人记录仍可读取和删除。

## 上下文占用

搜索「上下文占用」，用 `platform_api.call` 调用 `GET /api/sessions/:id/controls`，传 `path_params: {"id":"<agent ID>"}`。用 `usage.last.total_tokens` 除以 `usage.window`，例如 43,340 / 1,000,000 约为 4.3%。缺少任一读数时占用未知。Claude 优先使用 Provider 显式窗口，再读取所选模型容量。浏览器按 `native_id` 接收对话实时流的 `usage` 帧。

## 回执与重试边界

对话实时流 `WS /api/sessions/:id/conversation/stream?protocol=2`（浏览器读取）可在 `snapshot` 或 `patch.state` 中返回 `native_retry`。由 `message_id` 找到当前重试提示，`started_at` 是平台收到本次提示的时间，`null` 表示本次等待已结束。Codex 会按上游要求自动重试，通知没有预计重试时间。运行中的原生轮次无需追加消息来恢复。浏览器可从同一实时流的 `activities` 读取已脱敏且有长度上限的原始工具名（`tool_name`）、参数（`arguments_preview`）和文本结果（`result_preview`）。各字段可缺省。只有原生事件能确认调用名称时才提供工具名。实时流需要会话读取权限，有授权的受管 Agent 可使用下面的 WebSocket 客户端。

写操作及其状态查询使用同一响应结构。外层有 `request_id`、`state` 和 `result`。超时先查原请求。请求还在进行或结论未知时等待证据。已找到同一请求时平台会返回已记录的结果。相同请求 ID 对应不同请求时返回 HTTP 409。权限、限额以及单个接收方拒绝的处理见相应操作参考。

## 切换 Engine

在 Projects 或 Channels 中，创建该 agent 的管理员可在会话空闲、队列清空后切换。需要会话写入、新建、控制和目标账号控制权限。子 agent 和隔离分享会话不支持。用 `platform_api.search` 搜索「切换 Engine」，再用 `describe` 核对接口。

1. 用 `GET /api/sessions/:id/controls` 读取 `agent.id`、`native_id` 和 `engine_targets`。从目标的 `environments` 选账号。空列表表示当前没有可切换目标。
2. 用 `GET /api/sessions/:id/engine-models` 查询 `agent_id` 和 `environment_id` 对应的 `models`。按返回值选 `model_id`，仅在 `reasoning_efforts` 提供选项时传 `reasoning_effort`。
3. 调用 `POST /api/sessions/:id/engine`。网页默认 `brief` 带入最近 5 轮节选，`full` 带入最多 256 KiB 公开对话、可用工具记录和附件引用，`empty` 从空白上下文开始。将下面的示例值换成查询结果。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/engine","request_id":"switch-engine-1","path_params":{"id":"agent-id"},"body":{"expected_agent_id":"codex","expected_native_id":"source-id","agent_id":"claude","environment_id":"claude-provider:anthropic","model_id":"selected-model","mode":"brief"}}
```

`full` 保留来源。`brief` 和 `empty` 在归档后删除旧平台记录和原生文件，`previous_conversation_deletion` 返回 `pending` 或 `failed`。成功后核对 `session` 新绑定、原会话 `history_id` 和可选的 `warning`，通过 `controls.engine_transfer` 查看来源、方式和字节数。切换保留草稿，等待用户发送。400 检查参数，403 检查权限，404 检查可见范围，409 核对来源、执行状态、历史大小和目标可用性。503 或响应丢失时先查当前绑定与原请求回执，避免重复切换。

## 常用平台接口

通过 [MCP 工具](mcp.md) 查项目或管理定时任务。工具不可用时使用 `list-projects`、`read-project` 和[定时任务 Python 命令](scheduled-tasks.md)。下列路径使用当前用户的 agent 凭据。需要字段定义时用 `describe-api "METHOD /api/path"`。

| 任务 | 调用 |
|---|---|
| 查看会话状态 | 已有会话 ID 时读 `GET /api/sessions/:id/display`。需要定位会话时调用 `GET /api/sessions`，可传 `"query":{"project_id":"项目 ID","view":"summary"}` 快速读取会话身份和已保存状态。需要原生状态或预览时使用默认视图。只刷新一条自己的会话时传 `"query":{"session_id":"会话 ID"}`。返回 `tab_closed: true` 时永久关闭已经受理，记录只用于跟踪清理。协作 agent 的进展可直接用本 Skill 的 `read-tab`。 |
| 创建对话会话 | 调用 `POST /api/sessions`，传 `project_id`、`project_path`、`mode: "session"` 和授权的 `cli_type`。返回的 `session.agent.sessionHost` 为 `managed` 时原生线程已就绪。如需输入直接调用 `POST /api/sessions/:id/input` 并传 `source: "conversation"`。Codex 明确因订阅额度耗尽或当前 ChatGPT 账号不支持所选模型而拒绝提交时，平台可在同一 agent 逐个尝试授权的备用订阅。切换保留原模型且无需查询额度，其他明确拒绝在当前账号最多指数退避重试 5 次。结果未知时最多核对 5 次原消息回执。成功回执带 `guard_action: "brief"` 和新 `native_id`。通过对话接口读取进度。若提供 `session.agent.terminal.onDemand`，用户可从网页按需打开原始终端。 |
| 在同一 agent 新开 | 调用 `POST /api/sessions/:id/new-conversation`。省略 `environment_id` 时先用当前账号。确认 Codex 订阅拒绝或模型不可用后，平台尝试有权操作的备用订阅并保留模型和强度。`account_handoff` 返回新绑定的 `native_id` 和 `environment_id`，后续输入应使用该绑定。`previous_conversation_deletion: pending` 表示新会话已就绪，旧会话已提交后台归档和清理。按需用 `history.search` 查询归档进度。 |
| 一键关闭并永久删除 | 用户在 Dashboard 点击 agent 的「关闭并永久删除」。浏览器使用 `DELETE /api/sessions/:id/record?close_tab=true`，HTTP 202 表示后台受理。这个查询选项需要浏览器登录。Agent 清理由 `delete-tab` 管理。 |
| 停止当前执行并等待确认 | 调用 `POST /api/sessions/:id/conversation/stop`，传 `{"turn_id":"轮次 ID","expected_native_id":"原生会话 ID","wait_for_idle":true}`。收到 HTTP 200 和 `status: "idle"` 后再执行用户要求的切换或压缩。HTTP 409 或 503 时重新核对会话。停止直属子 agent 仍用 `stop-child-turn`。 |
| 查看项目会话用量 | 调用 GET /api/sessions，传递 query 中的 project_id、view: "summary" 和 include_usage: "1"。每条可见记录的 recorded_usage 汇总当前及保留的历史原生绑定，排除继承的重复请求，提供累计 Token、预计费用、模型请求数和工具调用数。多币种费用通过 costs 分别返回。没有用量时返回 null。 |
| 查询模型资料更新时间 | 用 `platform_api.search` 搜索「模型资料」，调用 `GET /api/agent-management/model-catalog`，无需参数，需设置读取权限。按 `models[].model` 查找条目，例如 `gpt-6.2-sol`。`updated_at` 是平台记录的最近资料变更时间（ISO 8601 UTC），缺失表示未知。`release_date` 为发布日期。 |
| 读取切号模型 | `GET /api/sessions/:id/environments/:environment/models` 读取目标账号的后台模型快照，含 `default_model`、`checked_at` 和 `state`。当 `state` 为 `pending` 时等待下一轮采集。Claude 返回已配置的模型目录。用 `GET /api/claude/environments` 查询本人有权使用的 Provider，原生条目标识为 `anthropic`。模型读取、预检和切换均检查目标权限，拒绝时返回 403。 |
| 查看会话上下文和启动提示词 | `platform_api.call` 调用 `GET /api/sessions/:id/conversation`，传 `path_params: {"id":"<agent ID>"}` 和 `query: {"include_context":"true","include_runtime":"false"}`。只读首页 `startup_context` 即可核对启动提示词。`managed_knowledge_context` 是当前目录快照。无权访问返回 404。 |
| 追溯后续注入记录 | 需要历史更新时沿用上述路径参数，逐页传 `query: {"context_before":"<返回的游标>"}` 直到游标消失。合并各页 `startup_context`，按 `id` 去重、按 `sequence` 排序。增量消息可携带 `injected_context`。409 时重新读取首页。 |
| 准备简要历史 | 调用 `GET /api/sessions/:id/conversation/brief`，传 `expected_native_id` 和草稿的 UTF-8 字节数 `draft_bytes`。返回可拼接到当前草稿前的 `prefix`。接口仅整理授权会话的历史。 |
| 查询 agent 各项预估金额 | `GET /api/sessions/:id/conversation/usage-report` 的 `query.query` 传 JSON 字符串，如 `{"view":"day","timezone":"Asia/Taipei"}`。如有费用分项从行内 `usage.cost.breakdown` 读取；混币种时读取各自的 `usage.costs[].breakdown`。 |
| 保存 agent 交付物 | 启动的 agent 平台信息包含实际产物目录。也可从获授权的 `GET /api/sessions/:id/conversation` 响应读取 `artifact_directory`。把本次交付的文件写到这里，并在回复里链接文件。 |
| 按行号预览大日志 | 查找并调用 `GET /api/files/read`，查询参数填 `path`、`project_id` 和正整数行号 `line`。超过 5 MiB 时返回有界的上下文，`lineWindow` 给出原文件首行、末行和目标行。5 MiB 以内仍返回全文。 |
| 快速读取会话历史 | 调用 `GET /api/sessions/:id/conversation`，传 `include_runtime=false`。返回消息及分页，`runtime` 为 null。需要执行状态时使用默认读取或订阅现有会话事件。工作区列表可传 `view=workspace&project_id=…` 读取轻量会话记录及已有的原生状态。 |
| 查看 Git 分支 | `GET /api/git/branches` 读取本地及已同步的远端分支。需要更新远端分支时先运行 `POST /api/git/fetch`，再读取分支列表。 |
| 后台重建 Codex 用量 | 管理员调用 `POST /api/codex/environments/:id/insights/rebuild?background=true`。HTTP 202 表示已受理。用 `GET /api/codex/environments/:id/insights` 查看 `rebuild.state` 和已有报表。日用量 `progress` 中的 `pages`、`errors` 和 `collection_error` 描述最近采集，`issues` 按原因列出异常次数，例如 `invalid_counters` 计数不一致、`delta_mismatch` 累计变化不符、`parse` 解析失败、`legacy` 旧版未分类。计数包含旧检查点中已知的异常次数 `carried_errors`。`history_state` 和 `history_error` 单独描述历史校验。`retained` 表示只能核对一部分，旧账完整保留，查看已核对、缺少原始回执、模型及日期差异各有多少。`blocked` 表示仍有校验失败。`history` 可提供最近核对时间 `verified_at`、首末日期 `first_day`、`last_day` 及不完整标记 `partial`。原始回执缺失或计数无法核实会导致重建失败，保留旧账。 |
| 查看会话中生成的图片 | 解析 `GET /api/sessions/:id/conversation` 的 `messages[].generated_image`。通过文件传输命令以对应项目 ID 和返回的 `path` 调用 `GET /api/files/preview?project_id=…&path=…`，`name` 用于显示。实时客户端从 `history` 帧取得同一条目。 |
| 查询 Codex 周额度 | 全局用 `GET /api/agent-quota/:agent`，`path_params.agent` 填 `codex`。定时任务用 `GET /api/scheduled-tasks/agent-quota`，`query` 传 `project_id` 和 `agent_id: codex`。 |
| 查询 Codex 消费 Credits 余额 | 管理员用 `GET /api/codex/environments/:id/reset-credits`，读取 `usageCredits`。[参数与示例](#codex-消费-credits-余额) |
| 使用 Codex 重置卡并刷新额度 | 管理员在账号详情的「重置卡」中确认「重置额度」。[回执与调用边界](#codex-重置额度) |
| 查看 Codex 账号的额度消耗分布 | 从 `GET /api/codex/environments` 取得账号 ID。普通列表返回已确认的 `auth_mode` 和有权读取的 `subscription_plan`。管理员再按日期分页读取 `GET /api/codex/environments/:id/insights`。 |
| 查看平台设置、健康状态或权限 | 分别定位 `GET /api/settings`、`GET /api/health` 或 `GET /api/rbac/me`。`GET /api/health` 可直接查询。 |

## 批量删除会话记录

用户在 Dashboard 打开项目行的「会话记录」，勾选自己的已结束会话并确认批量删除。网页用浏览器登录状态提交 `POST /api/sessions/records/ended`，每个项目一次最多提交 1,000 个会话。HTTP 202 表示至少一条已进入后台队列，网页保留未受理的记录供核对。若队列已满可待后台清理后再次提交剩余记录。

已移除 Provider 的个人已结束会话在 `GET /api/sessions?view=summary&include_usage=1` 中标记 `platform_only_deletion=true`。网页确认后在 `session_ids` 中选中该记录，并将它同时列入 `platform_only_ids`，例如 `{"project_id":"p","session_ids":["old","normal"],"platform_only_ids":["old"]}`。服务端复核归属、删除权限、结束状态及 Provider 缺失，按入队时确认的范围持久化。`old` 仅清理平台记录和保存的输出，保留原始对话文件。`normal` 继续校验环境使用权限并清理原始历史。范围不匹配时拒绝对应记录，重新打开列表确认。

## 项目任务

用 `projects.list` 确认项目 ID。`GET /api/tasks` 读取有权访问的最近 50 条待办。把 `project_id` 和可选的 `status` 放在 `query`，两者同时传入时都参与筛选。项目不可访问时返回空列表。

`POST /api/tasks` 在 `body` 传非空的 `project_id`、`title`，可选 `description` 和整数 `priority`。从返回的 `task.id` 取得待办 ID。更新时在 `PATCH /api/tasks/:id` 的 `path_params.id` 传该 ID，在 `body.status` 使用 `queued`、`running`、`completed` 或 `failed`。列表需要平台及项目读权限，创建和更新需要两层写权限。无项目归属的旧记录保持存储，不能在此接口读取或修改。

MCP 用 `platform_api.call`，Python 备用用 `call-api` 接收同一份 JSON，去掉 `action`。每次新写入使用独立 `request_id`，结果待确认时用原 ID 核对。

```json
{"action":"call","endpoint_id":"PATCH /api/tasks/:id","path_params":{"id":"task-id-from-list"},"body":{"status":"completed"},"request_id":"complete-project-task-01"}
```

## 查找和读取 Skill

Claude 和 Codex 共用当前 agent 获授权的 Skill 清单。按需调用 `skill.read`，传入 `source`、`skill_id`、`file: SKILL.md`，授权条目同时传 `owner_id`。Claude 也可读取已加载的本地目录。下载和移除在平台「Skills」面板中操作。

在接口目录搜索「查看 Claude 原生子 Agent」或「查看 Codex 原生子 Agent」。有 Agent API 读取权及父会话与环境访问权时，`GET /api/sessions/:id/native-children` 返回最多 100 个子会话。将返回的 `id` 作为同一接口的 `child_id` 查询参数可读取最多 12 条近期助理回复。Claude 本地子会话文件超过 16 MiB 或 SDK 历史超过 4096 条时预览返回 503。状态 `unknown` 表示原生记录无法确认状态。切换绑定后重新读取列表。对话页面通过实时流处理当前提问及重试状态，「会话上下文 → 平台 → 平台 Skills」显示启动时记录的 Skill 目录。

## agent 共享链接

在对话顶部工具栏点击「章节目录」右侧的链条图标「共享链接」，在有效链接表格上方点击「新增链接」。窄屏对话顶部也有链条图标。具备 agent 写权限的创建者或管理员可创建、撤销链接。有效链接可以按权限、短 ID 和到期时间核对。接收方可通过浏览器直接打开链接。只读允许查看该 agent 的基本信息和当前对话正文。可提问另允许将文本送到原 Agent 会话，由现有发送保护校验。会话结束或当前无法接收时仍可阅读。发送请求返回明确拒绝时可按原因处理。接收结果未知时先检查对话再决定是否重发。

使用 `platform_api.call` 或 `call-api` 调用 `GET /api/sessions/:id/share-links` 列出有效链接。创建请求包含 `permission`（`read` 或 `ask`）与未来 30 天内的 `expires_at`（UTC Unix 毫秒）。用 `call-transport --output` 保存一次性响应，禁止把凭据写入日志。前端站点地址与响应的 `link.share_path` 组成共享链接。使用 `DELETE /api/sessions/:id/share-links/:linkId`，在 `path_params` 中传入 `id`、`linkId`，随通用写入请求提供 `request_id`。到期和撤销后请求即失效，服务每小时回收过期记录。

```sh
python3 scripts/platform_api.py call-transport --output ./tab-share.json <<'JSON'
{"endpoint_id":"POST /api/sessions/:id/share-links","path_params":{"id":"agent ID"},"body":{"permission":"read","expires_at":1796342400000}}
JSON
```

执行前把示例的到期时间替换为有效的未来时间。收件人在共享页可以读取对话、预览图片和下载附件，可提问链接还可以发送文本。共享页使用 `Authorization: Bearer <link token>` 访问 `GET /api/tab-share`，读取 `theme`、分页正文及附件的 `id`、名称和类型。点击附件时共享页使用同一个链接凭据调用 `GET /api/tab-share/attachment`，并通过 `X-Tab-Share-Attachment` 提交对应的 `id`。附件不存在、属于其他链接或链接已失效时返回 404。可提问的共享页通过 `POST /api/tab-share/input` 发送文本。自动注入的上下文及上次会话的接续摘要仅供原会话使用。

## 查找和调用平台 API

- `search-api "动作 对象"` 使用 `GET /apis?q=...`。可用 `--method GET` 等方法过滤，默认最多返回 5 条，`--limit` 可取 1 到 10。空结果时用更具体的对象名或接口路径词再查一次。
- `describe-api "METHOD /api/path"` 使用 `GET /apis?endpoint_id=...`，读取单个条目的契约。使用搜索结果中的 `endpoint_id`，例如 `GET /api/agent-docs/scheduled-tasks/:id/runs`。
- 普通 JSON 接口返回 `transport: json` 和 `invoke: true`。优先用 MCP `platform_api.call`，也可用 `call-api`。文件、事件流以及敏感结果使用 `call-transport`，WebSocket 使用 `call-socket`。
- `tab` 对应 Skill 的专用命令，`public` 只需访问公开地址。`user` 是初始化、登录或退出浏览器的交互入口。`internal` 是运行时上报或协议处理入口。
- `POST /api/codex-providers/:providerId/v1/responses` 仅供本机 Codex 运行时使用。Chat Completions 桥接返回 `400: 工具调用与结果未配对` 时核对同批调用是否共用一条 `assistant` 消息，以及每个 `tool_call_id` 是否有对应结果。
- 有平台 AI 工具的对话可按 `endpoint_id` 查 `platform_capabilities`，再按定义使用 `platform_request` 或对应专用工具。

### 用当前 agent 身份调用

`call-api` 从标准输入接收 JSON 对象。使用目录中的 `endpoint_id`，在 `path_params` 中填路径变量，查询值在 `query` 中用字符串表示，正文放在 `body`。读取返回 `data`。写入须提供独立的 `request_id`，超时先用 `operation` 查原回执，再核对目标。回执的 `responded` 表示接口已响应，按 `data` 的业务字段确认执行或排队状态。接口返回拒绝时从回执读取业务错误。以下命令读取项目详情。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/projects/:id","path_params":{"id":"项目 ID"}}
JSON
```

读取授权项目里的大日志时，用对话链接的原文件行号作为 `line`。超过 5 MiB 的文本每侧最多返回 1,000 行，内容也受长度限制。响应中的 `lineWindow.firstLine`、`lastLine` 和 `targetLine` 都从 1 开始，长行以省略号标出截断位置。超出文件行数返回 416。省略 `line` 请求超过 5 MiB 的全文时返回 413。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/files/read","query":{"project_id":"项目 ID","path":"/授权项目/server.log","line":"1500"}}
JSON
```

查看原生 Codex Engine 状态时调用 `GET /api/agent-management/:agentId/providers/:providerId`，将路径变量分别填为 `codex` 和 `native`。接口需要 Agent API 和设置的读取权限，只有原生协议初始化成功才会报告就绪。短暂断连由平台后台恢复。具备设置写权限的用户可以显式停止 Engine，暂停当前后端进程的恢复，之后用启动或重启恢复监测。

修改原生 Codex 模型前核对 `provider.authentication.mode`。`account` 的模型目录只读，直接修改返回 409。`api` 模式用 `GET /api/agent-management/:agentId/model-configs` 读取 `provider=native` 的模型配置，包含保存的停用模型。`PUT` 同路径的 `models` 数组可按 `provider` 和 `model` 修改目录中已有模型的 `contextWindow` 和 `supportsImages`。

保存原生 API 模型表需要 Agent API 和设置写权限，先确认绑定任务空闲。`availableModels` 包含所有保留的模型，`models` 是启用项，`defaultModel` 必须已启用。上下文、图片覆盖以 JSON 字符串传递。以下请求会保存目录并重启 Engine，替换示例模型后通过 `platform_api.call` 提交。需要进度流时使用同路径的 `/update-stream`。

```json
{"endpoint_id":"PUT /api/agent-management/:agentId/providers/:providerId","path_params":{"agentId":"codex","providerId":"native"},"body":{"fields":{"models":["model-a"],"availableModels":["model-a","model-b"],"defaultModel":"model-a","modelContextOverrides":"{\"model-a\":{\"context_window\":128000}}","modelImageOverrides":"{\"model-a\":true}"}}}
```

独立 Codex Provider 的 Engine 离线时，把环境 ID `provider:<id>` 中的 `<id>` 填入 `providerId`。先用同一 GET 接口核对 Socket 握手状态。经用户授权并具备 Agent API 和设置写权限后调用 `POST /api/agent-management/:agentId/providers/:providerId/action`，请求体为 `{"action":"start"}`。启动保留原 Provider 的配置和会话绑定，已有可连接的 Engine 会继续运行。仍有进程但握手失败时返回 409，先查对应 Provider 的运行信息。停止或重启需要确认绑定 agent 的任务均已结束。需要读取进度时使用同路径下的 `action-stream` 端点和文件传输工具。

查询某个 Codex 账号近期的项目消耗时把同一个请求对象用于 `platform_api.call` 或 `call-api`。日期按响应的 `usage.timezone` 解释，包含开始与结束日。使用 `usage.next_offset` 翻页并保留其余查询参数。每页的 `quota_hours` 都覆盖同一日期范围，汇总时只计一次。项目和模型的 `actual_quota` 是按请求预估费用分摊的百分点。

明细读取后台生成的内存报表。普通 HTTP 请求可通过 `Accept-Encoding: gzip` 协商压缩。MCP 查询大范围历史时继续按日期分页。首次生成时 `usage.report_pending` 为 `true`，空行表示报表尚未就绪。读取就绪报表时可用 `usage.report_generated_at` 核对各页属于同一代。API 钱包分组通过 `GET /api/codex/balance-groups/:group/insights` 读取，`path_params.group` 使用 Engine 列表的 `balance_group`，可传 `granularity=hour`。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/codex/environments/:id/insights","path_params":{"id":"native"},"query":{"granularity":"hour","from":"2026-11-27","to":"2026-11-30","limit":"100"}}
JSON
```

### 恢复已绑定的原生会话

用 `POST /api/sessions/:id/resume` 恢复指定会话，需要 agent 写权限和绑定 Engine 的使用权限。平台沿用保存的账号与原生线程，已运行的轮次继续执行。会话记录返回 `can_recover_on_open: true` 时工作区打开会尝试自动重连。显式恢复可省略请求体。按自动重连条件调用时传 `automatic: true` 和从当前会话记录读到的 `expected_native_id`。收到 503 时 Engine 暂不可用可重试。收到 409 时按错误核对状态，已主动停止的会话需要显式恢复。成功后用 `GET /api/sessions/:id` 确认原生会话 ID 和状态。

```json
{"endpoint_id":"POST /api/sessions/:id/resume","path_params":{"id":"agent ID"},"request_id":"恢复操作的唯一 ID"}
```

原先从终端创建且已绑定原生 Agent 的旧标签，所有者可调用 `POST /api/sessions/:id/reload` 在同一个 agent 上切到对话。调用需要项目对应 Agent 的对话权限、agent 写权限和 Engine 使用权限。切换保留历史并加载平台工具。返回 202 和 `scheduled: true` 表示正在等本轮结束。通过 `GET /api/sessions/:id` 核对 `mode` 已变为 `session`。

```json
{"endpoint_id":"POST /api/sessions/:id/reload","path_params":{"id":"agent ID"},"request_id":"重载操作的唯一 ID"}
```

### 今日用量

登录网页后在对话阅读工具栏查看今日 Token 用量摘要。汇总按浏览器时区计算，包含本人各原生会话已记录的模型请求和工具调用，继承的历史请求只计入原会话。总 Token 后显示预计费用。单个 Codex Engine 有可用的当天额度观测时同一括号也显示预计耗用的周额度百分比。有 Agent API 读权限的浏览器在后台写入额度或余额后自动重读账号状态。用量报表发布后管理员打开的报表也会自动刷新。

点击 Token 用量摘要打开当天明细，可按模型、项目或 Engine 账号分组，再展开其他两级。切号前的请求仍计入原 Engine。Claude 按请求原始绑定的 `claude-provider:<id>` 分组，原生和旧版 `native` 记录合并到 `claude-provider:anthropic`。Claude API 费用按原币种汇总。没有可确认或可访问的项目、Engine 名称时用量计入未归属行。Engine 名后的括号显示有权查看的当前周额度余额或 API 钱包余额。

在接口目录搜索「我的今日用量」。`GET /api/auth/me/daily-usage?timezone=Asia%2FTaipei&group_by=model` 使用浏览器会话，返回 UTC 日界 `start_at` 和 `end_at`、用量 `usage`、`estimated_credits`、`estimated_credits_complete` 和 `estimated_quota_percent`。管理员使用 `group_by` 时另返回全平台 `reconciliation` 对账汇总，包含已归属请求 `assigned`、其中缺少项目绑定的 `missing_project`、未归属请求 `unassigned`、其 Token 合计 `unassigned_tokens`（有缺失时为 `null`）、排除的继承请求 `inherited` 和已排除副本 `copies`。无绑定回执与已归属回执的 agent 类型、请求 ID、时间和五类 Token 全部一致且总量已知时，单列为副本，不再计入未归属。未改写归属，不返回来源身份，个人合计保持不变。可选 `group_by=model|project|engine` 返回 `breakdown.dimensions` 和嵌套的 `breakdown.rows`，每行有 `key`、`name`、用量、费用和 `children`。按 Engine 分组时项目行的 `estimated_quota_percent` 按该账号下的订阅费用分摊。有相同 Codex 请求的账本凭据时缺失关联的用量可按注册目录归入有访问权的项目。`include_engines=true` 继续提供以 `environment_id` 标识的平面 Engine 列表。浏览器收到本人的 `user.daily-usage` 时刷新摘要和已打开的明细。目录登记为 `transport: user`。

## Claude Provider 用量和余额

有 `agent_api` 读权限的管理员先调 `GET /api/claude/environments`，将返回的 `id` 传给下列接口。权限不足返回 403，环境不可用返回 404。

- 搜索「查询 Claude Provider 用量报表」，用 `platform_api.call` 调用 `GET /api/claude/environments/:id/insights`，例如 `path_params={"id":"anthropic"}`、`query={"dimension":"day","from":"2026-11-01","to":"2026-11-30","page":"0"}`。`dimension` 支持 `hour/day/week/month/total/project/model`。本地日期含首尾，周从周一开始，周和月扩展到自然周期。`search` 查项目、目录或模型，`project` 和 `model` 精确匹配 ID。用 `sort=total&direction=desc` 排序，`filters` 传 JSON 字符串，例如 `{"total":{"min":"1000"}}`。旧调用 `granularity=day|hour` 读取平铺的 `rows`。
- 读取 `usage.groups`，按 `total` 翻页，`limit` 默认 10，最多 100。带回 `version` 和从 0 开始的 `page`，展开时用 `parent` 传分组 `key` 并重置页码。版本变化后从新首页读取。`summary` 覆盖所选范围，`sources` 反映全部来源，`inventory` 记录 Claude 扫描。核对 `partial`、缺价原因、未归属和原生来源待确认数。`api_pricing.today` 独立统计今日，历史 USD 与 CNY 按原值合计。
- 搜索「查询 Claude Provider 钱包余额」。例如 `GET /api/claude/environments/anthropic/balance?refresh=1` 强制刷新，默认复用 60 秒内的成功值。`status=available` 时读取 `amount` 和可选的 `todayActualCost`。`stale` 时标明 `lastSuccessAt`。`unsupported` 表示缺少余额协议，`unavailable` 表示读取失败。无效参数返回 400，读取期间配置变化返回 409，队列繁忙返回 503。`provider.usage.updated` 仅向有权的管理员浏览器通知变化的环境。

## Codex 消费 Credits 余额

从 `GET /api/codex/environments` 取得账号环境 ID。管理员使用以下请求对象调用 `platform_api.call`，或将它传给 `python3 scripts/platform_api.py call-api`。接口读取五分钟后台缓存，`checked_at` 和 `stale` 表示采集时间和新鲜度。

```json
{"endpoint_id":"GET /api/codex/environments/:id/reset-credits","path_params":{"id":"native"}}
```

`usageCredits.balance` 是上游返回的数字字符串，`"0"` 表示余额为零。`usageCredits.unlimited: true` 表示不限量。`usageCredits: null` 表示上游尚未提供可展示的余额。`resets.availableCount` 是独立的重置卡数量。

### 文件传输、事件流与敏感结果

`call-transport` 接收相同的 `endpoint_id`、`path_params`、`query` 和可选 `body`。使用 `--upload` 从本地文件流式上传二进制，或用 `--json` 从本地文件发送较大的 JSON。输出只能写入新的文件，权限为 `0600`。凭据结果保存在私有目录。`--lines` 可限制 SSE 或 NDJSON 读取行数。`--timeout` 是连接和读取等待上限。直接传输沿用原接口的结果与重试语义，写入不明时先通过平台状态核对。

```sh
python3 scripts/platform_api.py call-transport --output ./export.zip <<'JSON'
{"endpoint_id":"GET /api/files/export","query":{"path":"平台提供的授权目录","project_id":"项目 ID"}}
JSON
```

### WebSocket

查询 agent 状态时可直接调用 `GET /api/sessions/:id`。订阅 `WS /api/stream` 后收到 `session.lifecycle`、`session_end` 或 `session_resume` 时以事件的 `session_id` 重新读取该会话。收到 `scheduled-task.changed` 时用 `scheduled_tasks.list` 或 `runs` 重新读取本人的定时任务。该事件只发送给任务所有者。`user.daily-usage`、`codex.account-status.updated` 和 `codex.insights.updated` 是浏览器专用刷新通知，Agent 凭据不会收到。断线重连后重新读取关注的会话和任务。

在 Node.js 22 的受管运行时中使用 `call-socket`。传 `endpoint_id`、`path_params`、`query`，可选 `frames`、`until_type`、`max_messages` 和 `timeout_ms`。客户端输出逐行事件。终端被动观察用 `passive=1`，主动连接要先发送 `resize`，再按原协议提交输入。等待特定确认时使用 `until_type` 或消息数量上限，写入超时后先核对实际状态。

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/terminal/:sessionId","path_params":{"sessionId":"agent ID"},"query":{"passive":"1"},"until_type":"ready","timeout_ms":10000}
JSON
```

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/stream","until_type":"session.lifecycle","timeout_ms":10000}
JSON
```

查看实时工具调用详情时，从 `snapshot.activities` 或 `patch.state.activities` 按原生调用 ID 跟踪状态和结果。

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/sessions/:id/conversation/stream","path_params":{"id":"agent ID"},"query":{"protocol":"2"},"max_messages":20,"timeout_ms":10000}
JSON
```

## Codex 重置额度

管理员在网页的 Codex 账号详情打开「重置卡」，点击「重置额度」并确认账号。兑换成功使用一张可用卡，随后立即采集该账号的额度窗口、下次重置时间和剩余卡数。结果未知时使用页面上的「核对重置结果」复用同一次请求。

网页使用 `POST /api/codex/environments/:id/reset-credits/redeem`，请求体包含 `expected_email` 和用于同一次兑换的 UUID `request_id`。响应的 `outcome` 是兑换结果，`refreshed` 表示是否取得最新快照，`status` 包含额度窗口和重置卡。该接口需要管理员浏览器会话。Agent 可用 `GET /api/codex/environments/:id/reset-credits` 读取已采集的结果。

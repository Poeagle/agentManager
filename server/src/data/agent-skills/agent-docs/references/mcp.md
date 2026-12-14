# 平台 MCP 工具

受管 agent 自动连接平台 MCP。从运行时工具表按动作和参数直接调用。工具使用 agent 身份，服务端按实际操作复核用户、项目和目标权限。以下示例把 `agents.list` 写作工具名 `agents` 加参数 `{"action":"list"}`。工具或动作不可用时按 [agent-docs](../SKILL.md) 使用对应备用命令或查找其他已发布的 API。

网页平台 AI 和绑定的外部消息渠道共用这些工具名与动作。渠道用 `agents.whoami` 确认当前消息对话，`history` 默认回查该对话。需要活动 agent 上下文时先用 `agents.list`，然后在请求中显式带上该用户自己的 `context_tab_id`。例如 `{"action":"inbox","context_tab_id":"目标agentID"}`。核对写回执时沿用同一个 `context_tab_id` 和原始 `request_id`。受管 agent 的 MCP 和备用命令自动使用所在 agent 身份。

## 按需加载工具

`feedback`、`history` 和 `scheduled_tasks` 的参数定义按需读取。已知参数可以直接调用。以下两行各是一次 `platform_api` 调用，第二行使用同一发布动作的参数。

```jsonl
{"action":"describe_tool","tool":"scheduled_tasks","tool_action":"runs"}
{"action":"invoke_tool","tool":"scheduled_tasks","arguments":{"action":"runs","task_id":"TASK_ID"}}
```

渠道需要 `context_tab_id` 时放在 `invoke_tool` 外层。反馈和归档同样可用，例如 `{"action":"invoke_tool","tool":"history","arguments":{"action":"search","query":"验收","limit":5}}`。 `describe_tool` 返回工具名、说明和参数定义。省略 `tool_action` 时读取整个工具。已加载旧工具声明的会话可继续使用原工具名。批量调用的每项仍直接使用工具名和其 `arguments`。

| 工具 | 主要动作 | 后续操作 |
|---|---|---|
| `agents` | `{"action":"list","project_name":"dolphindb_manager","include_latest":true}` 查项目进展。 | 用返回的 `tab_id` 调指定动作。`state` 是当前执行状态，`session_status` 是已保存的生命周期。 |
| `memory` | `{"action":"search","scope":"project"}` 查项目记忆。 | `read` 传结果的 `scope`，以及 `id`（作为 `item_id`）。 |
| `skill` | `{"action":"list"}` 查可用 Skill。 | `read` 传结果中的 `source` 和 `id`（作为 `skill_id`），以及 `file:"SKILL.md"`。 |
| `platform_api` | 已知允许通用调用的接口可直接调用。读取只传路径和查询参数，如 `{"action":"call","endpoint_id":"GET /api/settings"}`。未知接口用 `search`，传 `query_text`。 | `describe` 传选中的 `endpoint_id`。按 `transport` 调用；`query` 是 `call` 的 HTTP 查询参数。 |
| `feedback` | `record` 新增影响明显且可复验的流程或 Skill 改进，用原 `record_id` 和 `base_revision` 更新。 | 用户要求或定时任务触发时用 `list/read` 整理，按授权用 `delete` 清理已处理的记录。[记录与整理](agent-feedback.md) |
| `history` | `{"action":"search","limit":5}` 查当前 agent 最近归档。 | `read` 传返回的 `id`（作为 `message_id`）。 |
| `projects` | `{"action":"list","query":"OctoAlly"}` 按名称查项目。 | `read` 传结果的 `id` 作为 `project_id`。用 `next_offset` 翻页。 |
| `scheduled_tasks` | `{"action":"list"}` 查有权访问的定时任务。 | `runs` 或 `read` 传结果的 `id`（作为 `task_id`）。[创建和修改](scheduled-tasks.md) |

查项目、记忆、归档和定时任务的概览时可省略 `query`。`platform_api.search` 需要 `query_text`。收到空列表表示查询完成且当前范围无匹配。参数错误、权限错误和连接故障均有单独的返回。

工具按 `action` 校验当前动作使用的字段。缺失、类型错误或传入其他动作的字段时按 `fields` 修正。嵌套字段用点号表示，例如 `execution.model_id`。

## 回执与恢复

需要 `request_id` 时使用 1 至 100 个字母、数字、下划线或连字符。重试同一请求时沿用原 ID 和参数。

| 结果待核对的动作 | 如何恢复 |
|---|---|
| agent 写入、定时任务或 `platform_api.call` 写入 | 查 `agents.operation` 或 `scheduled_tasks.operation`，传原 `request_id`。渠道调用沿用同一个 `context_tab_id`。核对业务状态后再决定下一步。 |
| 记忆、Skill 内容写入或失败经验记录 | 用原 `request_id` 和相同参数重试，取得各自的写入回执。 |
| 失败经验删除 | 用原 `record_id` 和 `base_revision` 重试，再用 `list` 核对指定记录。 |
| `memory` 或 `skill` 授权变更 | 用 `access` 查看当前授权名单。 |
| 企微通知续接 | 用 `agents.channel_notices` 核对原消息与路由 ID。 |
| 批量请求 | 逐项按对应动作核对回执或目标状态。 |

## 核对已有交付

已知源 agent 或历史详情页 ID 时直接读取。有进展摘要但缺原始依据时用 `agents.read` 定位目标，再以 `platform_api.call` 调用 `GET /api/sessions/:id/conversation`。在 `path_params.id` 传目标 agent ID 或可访问的历史会话记录 ID。核对 `native_id`、原需求和对应轮次的最终消息。当前 agent 自己的归档可用 `history.search` 和 `history.read`。

从原消息取得附件引用或当时交付的文件链接。项目文件先用 `GET /api/files/stat` 核实 `path` 和 `project_id`，再按 `GET /api/files/preview` 的 HTTP 传输入口预览或下载。用文件大小、页数或完整性核对实际交付。`404`、`403`、归档待处理或找不到文件时记录具体缺项，按已有授权继续查证。

例如派工回执提示「原模型当前不可用」，但目标只是验收此前已发布的 PDF。用原历史会话读到需求和最终交付消息，再从同一个授权项目打开 PDF 并核对版本和页数。历史读取独立于当前模型。原结论或附件确有缺口且任务要求补做时才核对执行权限和模型并派工。提交结果未知时先查原回执。

## agents

| 工作 | action 和参数 |
|---|---|
| 读取身份和权限 | `whoami`。 |
| 查找可用于协作的 agent | `list`，按 `project_id` 筛选可访问的项目。查直属子 agent 传 `children: true`，查看已结束的 agent 传 `include_ended: true`。翻页传 `cursor`。 |
| 查看 agent 在做什么，包括其他项目 | `read`，传 `list` 返回的 `tab_id`，取得状态和少量近期公开消息。有写权限时 `has_unreturned_task` 提示是否有派工待回传。 |
| 查启动选项或当前模型配置 | `execution_options` 可传 `agent_id`、`include_quota`。`controls` 传 `tab_id`。 |
| 创建直属子 Agent | `create`，传 `name` 和 `request_id`。可带 `initial_message`、`execution`、`batch_id` 和 `retain_child_tab_ids`。默认继承所在 agent 的 Agent、Provider 和账号。 |
| 派工或投递跟进 | `send`，传 `target_tab_ids`、`text`、`request_id`。可传 `intent`、`batch_id`、`retain_child_tab_ids`，以及 `after_current_turn: true` 通过支持的会话队列投递。 |
| 回传结果或阻塞 | `reply`，传原始 `reply_to`、`text`、`request_id`。按情况传 `intent: "result"` 或 `"blocker"`。 |
| 读取收件箱和正文 | `inbox` 可传 `cursor`。`read_message` 传 `message_id`。 |
| 调整自己有权控制的 agent 模型、强度或服务档位 | `update_controls`，传 `tab_id`、`execution`、`request_id`。先查 `controls`。 |
| 切换已有 Codex agent 的账号 | `environments` 传 `tab_id`。`switch_environment` 传 `tab_id`、`request_id`、目标 `environment_id` 和 `expected_native_id`。默认保留模型和强度。[换号与验收](allocation.md#切换已有-codex-agent-的账号) |
| 查找和接续企微通知 | `channel_notices` 返回符合当前来信的候选。`continue_channel_notice` 传返回的 `message_id` 和 `route_id`。 |
| 停止已确认的执行轮次 | `stop`，传直属子 agent 的 `tab_id`、原生 `native_id`、`turn_id`、`request_id`。收到接受状态后查看实际进展。 |
| 验收后回收 | `close`，传 `tab_id`、`request_id`，并用已验收的 `reviewed_result_id` 核对结果。关闭保留对话记录。 |
| 查询写操作回执 | `operation`，传原始 `request_id`。请求超时或结果未知时先查回执。 |
| 并行回传汇总 | `open_batch` 传 `request_id`，可传 `timeout_seconds`。`read_batch` 传 `batch_id`。`seal_batch` 传 `batch_id` 和独立的 `request_id`。 |

发消息和回传支持同一用户在有权访问的项目中的 agent。收发时分别校验两个项目及目标 agent 权限。创建、停止和回收直属子 Agent 时按各自操作的归属校验执行。

创建和派工遇到 `child_cleanup_required` 时根据结果中的 `cleanup_candidates` 验收，决定回收或在原操作中传入 `retain_child_tab_ids`。复用已有子 agent 直接用 `send`。完整流程见[协作](collaboration.md)和[批次](batches.md)。

## memory

记忆和 Skill 共用 `project`、`platform`、`private-project`、`private-platform` 四个作用域。个人范围包括自己拥有和获授权的条目。读取其他用户授予的条目时传搜索或列表返回的 `owner_id`。Skill 文件入口的 `source` 使用列表返回值。

共享记忆用于可以复用的事实、约定和长期纠正。保存前先搜索现有条目。

- `search` 用字符串 `query` 查找，可另传 `scope` 和 `limit`。`keywords` 是 `add`、`update` 和 `merge` 可选的条目标签。遇到相关的启动记忆标题时用它作为 `query` 并指定对应作用域。省略范围时搜索所有当前可访问的作用域，合计默认最多 5 条。结果包含累计 `agent_read_count`。
- 用 `projects.list` 返回的 `project_id` 搜索或读取另一个有权访问的项目。写入使用当前 agent 的项目或平台作用域。
- `read` 传 `item_id` 和相应的 `scope`，成功取得正文会增加读取次数。具备写权限时可用 `history: true` 读取当前元数据，包括已归档条目。
- `add` 和 `update` 写入 `title`、`description` 和完整的 `content`。标题说明适用情形，正文只留结论和必要条件。更新时改原条目并删去重复和过时内容。可带 `keywords` 和 `message_id`。[写法与示例](knowledge.md#提炼并直接保存)
- `delete` 归档当前条目。恢复归档时 `restore` 的 `revision` 和 `base_revision` 都使用当前变更编号。[恢复合并前的记忆](knowledge.md#恢复合并前的记忆)时 `revision` 使用 `history` 中保留的旧编号。
- `memory.search` 和 `skill.search` 收到 `next_offset` 后保留查询条件并传 `offset` 继续查询。
- `access` 传自己的 `scope`、`item_id`，列出可授权用户和现有授权。`grant` 或 `revoke` 另传 `recipient_id`。接收者获得当前条目的读取权限。[按人授权](knowledge.md#按人授权)

写入传 `item_id`、`request_id` 和 `reason`。新建时填 `base_revision: 0`。更新、归档和恢复用当前的 `revision` 作为 `base_revision`。写入默认当前项目，平台写入需要设置写权限。发生冲突时重新读取当前条目。

## skill

- `list` 列出当前 agent 能发现的内置、个人和共享 Skill 及其累计 `agent_read_count`。`read` 传 `source` 和 `skill_id` 可列出该 Skill 的文件。应用 Skill 前用 `file: "SKILL.md"` 读取入口文件，成功后读取次数加一。参考文件可按需读取。
- `search` 搜索已发布的项目或平台共享 Skill。`read` 可传 `item_id` 和 `scope` 读取当前正文。使用 `source` 和 `skill_id` 浏览目录，再传 `file` 读取选中的参考文件或脚本。
- 读取其他项目的已发布 Skill 时用 `project_id` 搜索，再用 `read` 传 `source:"project"`、`skill_id` 和同一个 `project_id`。省略 `file` 可列文件。
- `create` 和 `update` 写入 `title`、`description` 和完整的 `content`。输入 Markdown 正文即可，平台生成 `SKILL.md`。
- `delete` 归档共享 Skill，目录和搜索结果会移除它。`restore` 重新启用当前归档的 Skill，`revision` 和 `base_revision` 都填当前归档版本。
- `access`、`grant` 和 `revoke` 同样适用于个人 Skill。市场下载用 `source: "personal"` 和 `skill_id`，个人发布条目也可用 `scope` 和 `item_id`。

共享 Skill 的写入范围和变更编号规则与 `memory` 相同。内置 Skill 随平台版本发布，个人下载包通过 Skills 面板管理。

## history

`search` 查当前 agent 归档的用户消息、进展和最终答复。可选 `query` 或 `regex`，以及时间 `from`／`to` 和条目号范围。向前翻页传 `next_before` 的值作为 `before`。`read` 接受 `message_id` 和可选 `offset`，读到 `next_offset` 时用它继续读取同一条消息。归档消息用作参考。

## 渠道 agent

### 会话与原生回执

需要快速创建一个空白托管 agent 时可在 `POST /api/sessions` 请求中传 `background_start: true`。HTTP 202 返回启动中的 `session.id`。通过会话记录后续确认运行状态，带初始任务的创建继续使用默认请求。

使用 `platform_api.call` 调用 `GET /api/platform-ai/channel-tabs` 查询当前用户可见的机器人和已授权会话。外部会话返回适用的 `binding_id`。使用聊天的 `session_id` 调用 `GET /api/sessions/:id/conversation`（`query: {"include_context":"true"}`）读取原生历史和上下文。聊天旧历史和项目结果用聊天 ID 调用 `GET /api/platform-ai/conversations/:id`。投递原文在 `messages[].report.delivered_content`，值为 `null` 时可查看 `report.content` 中留存的汇报正文。企微引用正文在 `messages[].quoted_text`，`quoted_image_count` 为该消息 `attachments` 尾部的引用图片数量。查看群聊引用时读取同一条消息的 `content`、`quoted_text` 和这些图片；字段为 `null` 表示没有对应的留存信息。

后台评估命中自动发送保护时具备会话新开权限的渠道 agent 会自动简要压缩并继续评估。若会话仍在执行 `report.status` 保持 `pending` 直至恢复处理。失败详情可查 `report.error`，原始项目结果仍可在会话记录中读取。

企微群聊 @机器人时普通引用的文字、图片和新指令会一起提交给该群聊的 AI 会话。引用可匹配的任务通知时平台按通知关联接续原 agent。受管 Codex 渠道会话尚未加载时平台先恢复原线程。普通入站和企微引用回复执行已配置的自动原生压缩、简要压缩或新开。明确的订阅拒绝可触发自动切号。普通入站遇到确认尚未提交的暂时故障时保持 `queued`，平台沿用原消息标识自动重试。用 `GET /api/platform-ai/conversations/:id` 查看 `messages[].status` 与 `messages[].error`。`native_pending` 表示等待原生回执；轮次重试或换号接续时 `native_client_id` 跟随当前待核对的原生输入。

### 连接和绑定

网页 Channels 侧栏按渠道目录、机器人、会话展开。顶部「＋」在个人侧栏保存目录，目录行的「＋」创建连接，机器人齿轮管理连接参数，机器人行的「＋」添加绑定。管理员可在「权限管理 → 角色定义」授予「管理自己的渠道连接」（`channels:write`）。获授权的用户可以创建和管理自己的企微、QQ、微信公众号等平台连接，绑定自己的平台身份。跨用户身份映射、共享连接和自定义出站地址的通用 Webhook 由具备平台设置与角色写权限的渠道管理员配置。

在网页保存连接后通过 `GET /api/platform-ai/channels` 传 `query: {"channel_id":"<id>"}` 核对当前管理范围内的连接及绑定。网页通过 `POST /api/platform-ai/bindings` 提交 `{channel_id, external_user_id, user_id}` 保存身份。选择最近消息来源时同时传该发送者的 `senders[].last_chat_id` 为 `chat_id`，创建或复用对应群聊或私聊。来源变化时返回 409，请刷新后重新选择。个人渠道的 `user_id` 取当前用户。`conversation_id` 只返回给会话归属用户。旧客户端可显式传 `open_conversation:true` 开启私聊，与 `chat_id` 互斥。群通知订阅用 `POST /api/platform-ai/notification-targets` 提交 `{channel_id,user_id}`。Bot Secret 仅由有相应管理权限的网页登录用户按需查看。

QQ 机器人在 QQ 后台和平台使用相同的接入方式。在网页的机器人设置中配置。创建表单通过 `POST /api/platform-ai/channels?create_tab=true` 保存，已有渠道设置通过 `PUT /api/platform-ai/channels/:id` 更新，传 `{name, kind:"qq", enabled, config:{app_id, transport:"websocket"}, secrets:{app_secret}}`。更新时省略凭据可保留原值。WebSocket 主动连接 QQ，不需要公网回调。已有未指定 transport 的配置按 Webhook 读取，显式指定 `transport:"webhook"` 时使用返回的 `callback_path` 配置 QQ 公网 HTTPS 回调。网页的「测试连接」通过 `POST /api/platform-ai/channels/:id/test` 检查在线认证，「重新连接」通过 `POST /api/platform-ai/channels/:id/reconnect` 重启连接。测试不会额外启动一个连接。先在 QQ 发一条文字再按返回的 `senders` 绑定 OpenID。

QQ WebSocket 和签名 Webhook 都支持单聊及已有群 @ 消息的语音附件转写。有效的 `asr_refer_text` 按附件顺序追加到正文。企微智能机器人只读取长连接单聊直接语音的 `voice.content`。缺少有效转写或合计超过 24000 字符时平台记录 `messages[].status=failed`，原因见 `messages[].error`，并在原聊天提示改发文字或重发。回调 `POST /api/platform-ai/callbacks/:id` 由渠道服务验签调用，Agent 通过已有会话接口核对结果。

双击机器人名或会话名可改显示名。外部渠道群聊和私聊的侧栏行提供「删除会话」，由会话归属用户在网页登录后确认。网页调用 `DELETE /api/platform-ai/conversations/:id` 删除该条会话。未关联原生 agent 的会话返回 `200`，已关联的返回 `202` 并在后台完成停止与清理。会话项目订阅和指向该 agent 的定时任务随会话清理，机器人连接、用户绑定及其他聊天可继续使用。清理失败时从网页通知重试。「会话设置」管理当前用户映射和项目订阅。网页使用 `POST /api/platform-ai/channel-tabs` 或 `PUT /api/platform-ai/channel-tabs/:id` 保存 `{channel_id, name, prompt, conversation?: {id, title}, projects: {recipient_id, project_ids}}`，编辑仅提交改动字段。可选的 `conversation` 只修改已授权会话的显示名称。平台网页会话使用 `channel_id: null` 并省略 `recipient_id`。查询当前用户拥有的项目和接收目标使用 `GET /api/platform-ai/project-notifications`，传 `query: {"scope":"owned"}`。网页通过 `POST /api/platform-ai/channel-tabs/conversations/:id/session` 连接原生会话，传 `activate:false` 仅准备只读记录。访问按 `agent_api` 权限、聊天归属和当前绑定校验。

网页平台 AI 输入与追问用 `POST /api/platform-ai/messages`，提交 `content` 和 `request_id`，追问时带网页对话的 `conversation_id`。传入 Channels 原生对话 ID 会收到 `409` 和「请在 Channels 的原生对话中发送」。

QQ、企微普通消息从已绑定的原聊天进线，网页 Channels 打开的原生对话按会话输入流程发送。普通进线和后台项目汇报命中发送提醒时平台自动简要压缩，以原消息 ID 继续投递。等待空闲或暂时无法读取历史时保留在队列。用 `GET /api/platform-ai/conversations/:id` 查看普通消息的 `messages[].status`、`error` 和 `native_client_id`，以及后台汇报的 `messages[].report`。拿到 `native_client_id` 后可在相应原生会话历史匹配用户消息的 `client_id`。普通渠道每个原生轮次投递一条 Final answer。需要分段展示时把段落写进同一份最终回复。

### 追问通知

企微原文随普通会话输入提交。用户可能在追问已送达的通知时用 `agents.channel_notices`，或运行 `platform_api.py channel-notices`。确认目标后用返回的 `message_id` 和 `route_id` 调 `continue_channel_notice`，备用命令为 `platform_api.py continue-channel-notice --message-id "$message_id" --route-id "$route_id"`。平台复核聊天、轮次、账号与项目权限再转发用户原话。候选不唯一时按项目和 agent 澄清。

### 派工与汇报

superAgent 缺少领域数据时直接委派给目标项目。用 `agents.send` 发送 `intent:task` 给可复用 agent，或用 `agents.create` 传 `project_id` 和 `initial_message` 启动独立工作 agent。项目 Agent 用 `agents.reply` 回传 `intent:result`，superAgent 核对并发出结论。常规进展保留在平台。需要后续交互的 agent 保持打开。已验收的空闲临时 agent 可用 `agents.close` 回收，传 `tab_id`、该 agent 的 `cleanup_review.result_message_id` 和独立 `request_id`。平台只允许回收该渠道创建且没有未完成任务的 agent，保留其历史。

一次委派多个需要合并回复的任务时走[批次流程](batches.md)。例如用户问两个项目各有哪些 Jira 待测工单，分别派给各项目 agent 用现有接入核实并回传工单链接。收齐后统一回复；项目报告缺项时再转达具体阻塞。

### 跟进项目会话

从渠道直发给已有项目会话时先确认目标 `session_id`、写权限和当前原生 ID。通过 `platform_api.call` 调用 `POST /api/sessions/:id/input`。正文例如 `{"input":"复验后回传结果","source":"conversation","client_id":"review-01","expected_native_id":"opaque-native-id","after_current_turn":true}`。外层另传本次调用的 `request_id`。仅在要等本轮结束时传 `after_current_turn:true`，给子 agent 派工用 `agents.send`。

目标项目返回 `409` 且带 `submission:"rejected"` 和 `send_guard` 时按 `send_guard.required_action` 识别目标会话的规则。`POST /api/sessions/:id/input-check` 可复核同一输入。命中 `brief` 时网页的「简要压缩」会用 `GET /api/sessions/:id/conversation/brief` 准备历史，再通过 `POST /api/sessions/:id/new-conversation` 在同一 agent 接续，新会话有自己的原生 ID。Codex 启动可以复用对应 Engine 已读取的模型目录，目录刷新在后台执行。模型未在快照中确认可用时，平台会向对应 Engine 核验。新开触发 Codex 自动换号时用回执 `account_handoff.native_id` 和 `account_handoff.environment_id` 核对后续接收。需要保留原生 ID 时具备写权限的管理员会话所有者可在支持的空闲会话用 `POST /api/sessions/:id/compact`，带 `expected_native_id` 请求原生压缩。等压缩完成后重新检查；规则仍命中时报告规则和待处理状态。缺少 `send_guard` 的 `409` 按回执错误核对绑定、重复输入或队列状态。

`202` 的 `queued` 或 `submitted` 是平台提交回执。用 `GET /api/sessions/:id/conversation` 核对返回的 `native_id` 以及相同 `client_id` 的用户消息，记录可用的 `turn_id`。要求原会话接收时原生 ID 必须与预期相同。结果未知时沿用原标识查回执，避免重复投递。

## 批量并行调用

调用 `platform_api` 的 `action:"batch"`。每个 `calls` 元素包含工具名 `tool`、该工具参数 `arguments` 和可选的 `sequence`。每次调用最多 32 项，最多并行 8 项。相同 agent、定时任务或 `sequence` 的操作按输入顺序执行。如果后一步需要前一步返回的 ID 或状态等结果后再提交下一批。渠道批量调用需要源 agent 时在批量请求外层指定一个 `context_tab_id`。

允许使用所列的任一工具。拼错工具名或提交嵌套批量时该项返回 `rejected`，其他项继续执行。每项结果保留 `index` 和可用的 `request_id`。`status:"returned"` 表示接口返回，写入结果查看 `result.result.status`；`rejected` 表示该调用被拒绝；`unknown` 表示需要核对。`truncated:true` 表示载荷已缩略，读取操作可单独再查，写入按上表核对。批量 `agents.controls` 缩略时保留可用的 `loaded` 和 `execution.service_tier`。要核对模型、支持的档位或待生效设置单独调用 `agents.controls`，传该项的 `tab_id`。若返回 `result.state:"not_started"` 和 `result.code:"child_cleanup_required"` 该次派工尚未提交。单独调用以读取完整的候选列表。

32 项是单次调用数量上限。读取反馈、Skill 或历史的完整正文时可从每批 4 条开始，按正文体积调整。逐项查看 `truncated`。遇到 `truncated:true` 时用原工具和参数单独读取该项，再核对对象 ID、归属或作用域、可用的 `revision` 或 `version` 以及完整正文。

批量换号先并行读取各页环境，筛选 `current` 与目标不同且 `can_switch` 的项，将每页返回的 `native_id` 填进下面的请求。示例保留原模型与推理强度。

```json
{"action":"batch","calls":[
  {"tool":"agents","arguments":{"action":"switch_environment","tab_id":"tab-a","request_id":"switch-a","environment_id":"account:target-id","expected_native_id":"native-a"}},
  {"tool":"agents","arguments":{"action":"switch_environment","tab_id":"tab-b","request_id":"switch-b","environment_id":"account:target-id","expected_native_id":"native-b"}}
]}
```

使用备用客户端时将同一 `calls` 对象（移除外层 `action`）传给 `python3 scripts/platform_api.py call-batch`。它用当前普通 agent 凭据调用 `POST /api/agent-docs/invoke-batch`。

# 渠道 agent

## 渠道发信与回执

项目 agent 不支持原样发信到 QQ 私聊。通过 `platform_api.call` 调用 `GET /api/platform-ai/channel-tabs` 仅查询可见机器人和会话。`binding_id` 和 `can_send: true` 都不授予主动外发权限。`agents.send`、`agents.reply` 和会话输入用于平台内协作。

用户要求直发 QQ 时，说明限制并提供可复制正文。未发起投递就说明未发送，已有尝试但缺回执则说明送达情况未知。禁止用本机脚本、机器人凭据、内部接口或写入出站队列绕过限制。用户可从已绑定的 QQ 原聊天提问，由渠道 agent 在该聊天回复。已授权的项目通知按订阅规则触发，可能只发摘要。

用 `GET /api/platform-ai/deliveries` 查本人最近 100 条投递，按 `conversation_id` 和投递 `id` 核对 `status`、`error`。QQ 的 `sent` 表示渠道已接受，不能证明已读。排队、失败或未确认对应回执时不得声称送达，结果不明时不要重发。

## 会话与原生回执

需要快速创建一个空白托管 agent 时可在 `POST /api/sessions` 请求中传 `background_start: true`。HTTP 202 返回启动中的 `session.id`。通过会话记录后续确认运行状态，带初始任务的创建继续使用默认请求。

使用聊天的 `session_id` 调用 `GET /api/sessions/:id/conversation`（`query: {"include_context":"true"}`）读取原生历史和上下文。聊天旧历史和项目结果用聊天 ID 调用 `GET /api/platform-ai/conversations/:id`。项目通知核对 `messages[].report.status` 和 `report.delivered_content`。后者为 `null` 时，不能用 `report.content` 推断实际投递正文。企微引用正文在 `messages[].quoted_text`，`quoted_image_count` 为该消息 `attachments` 尾部的引用图片数量。查看群聊引用时读取同一条消息的 `content`、`quoted_text` 和这些图片；字段为 `null` 表示没有对应的留存信息。

后台评估命中自动发送保护时具备会话新开权限的渠道 agent 会自动简要压缩并继续评估。当前轮或排队输入尚未结束、运行状态未确认时，评估保留在队列中，`report.status` 保持 `pending`。原生评估开始后该渠道 agent 只读，收齐评估回执后按当前授权重新判定写权限。失败详情可查 `report.error`，原始项目结果仍可在会话记录中读取。

企微群聊 @机器人时普通引用的文字、图片和新指令会一起提交给该群聊的 AI 会话。引用可匹配的任务通知时平台按通知关联接续原 agent。受管 Codex 渠道会话尚未加载时平台先恢复原线程。普通入站和企微引用回复执行已配置的自动原生压缩、简要压缩或新开。明确的订阅拒绝可触发自动切号。普通入站遇到确认尚未提交的暂时故障时保持 `queued`，平台沿用原消息标识自动重试。用 `GET /api/platform-ai/conversations/:id` 查看 `messages[].status` 与 `messages[].error`。`native_pending` 表示等待原生回执；轮次重试或换号接续时 `native_client_id` 跟随当前待核对的原生输入。

核对 QQ 引用时，用 `GET /api/platform-ai/conversations/:id` 查对应追问。例如用户引用通知后发送「具体」，`messages[].content` 是「具体」，`quoted_text` 是本聊天匹配到的原文。`quote_unavailable: true` 表示有引用但缺少原文，需按用户提供的信息确认。旧记录缺少引用标识时无法回填。事件流使用相同字段。引用不会自动转派任务。

排查 QQ 分享卡片和追问错位时，用 `GET /api/platform-ai/conversations/:id` 按 `messages[].channel_time_ms` 核对正文和顺序，再用 `native_client_id` 匹配原生输入。例如卡片在 08:41 收到、08:42 才启动轮次时，渠道仍在 08:41 显示。该字段为 Unix 毫秒，优先使用 QQ 发送时间，旧记录回退到接收时间，缺失时为 `null`。事件流沿用此字段。WebSocket 和签名回调的 QQ 消息先入库，预留 250 毫秒按发送时间排序，同一时间按到达顺序处理。

## 连接和绑定

在网页左侧点击「SuperAgent」进入 Channels 工作区。侧栏按渠道目录、机器人、会话展开。顶部「＋」在个人侧栏保存目录，目录行的「＋」创建连接，机器人齿轮管理连接参数，机器人行的「＋」添加绑定。管理员可在「权限管理 → 角色定义」授予「管理自己的渠道连接」（`channels:write`）。获授权的用户可以创建和管理自己的企微、QQ、微信公众号等平台连接，绑定自己的平台身份。跨用户身份映射、共享连接和自定义出站地址的通用 Webhook 由具备平台设置与角色写权限的渠道管理员配置。

在网页保存连接后通过 `GET /api/platform-ai/channels` 传 `query: {"channel_id":"<id>"}` 核对当前管理范围内的连接及绑定。网页通过 `POST /api/platform-ai/bindings` 提交 `{channel_id, external_user_id, user_id}` 保存身份。选择最近消息来源时同时传该发送者的 `senders[].last_chat_id` 为 `chat_id`，创建或复用对应群聊或私聊。来源变化时返回 409，请刷新后重新选择。个人渠道的 `user_id` 取当前用户。`conversation_id` 只返回给会话归属用户。旧客户端可显式传 `open_conversation:true` 开启私聊，与 `chat_id` 互斥。群通知订阅用 `POST /api/platform-ai/notification-targets` 提交 `{channel_id,user_id}`。Bot Secret 仅由有相应管理权限的网页登录用户按需查看。

QQ 机器人接入方式须与 QQ 后台一致。网页用 `POST /api/platform-ai/channels?create_tab=true` 创建，`PUT /api/platform-ai/channels/:id` 更新 `{name,kind:"qq",enabled,config:{app_id,transport:"websocket"},secrets:{app_secret}}`，更新可省略凭据。WebSocket 主动连接，Webhook 用返回的 `callback_path` 配置 HTTPS 回调。测试认证与重连分别用 `POST /api/platform-ai/channels/:id/test`、`POST /api/platform-ai/channels/:id/reconnect`。先在 QQ 发文字再按 `senders` 绑定 OpenID。

QQ WebSocket 和签名 Webhook 都支持单聊及已有群 @ 消息的语音附件转写。有效的 `asr_refer_text` 按附件顺序追加到正文。企微智能机器人只读取长连接单聊直接语音的 `voice.content`。缺少有效转写或合计超过 24000 字符时平台记录 `messages[].status=failed`，原因见 `messages[].error`，并在原聊天提示改发文字或重发。回调 `POST /api/platform-ai/callbacks/:id` 由渠道服务验签调用，Agent 通过已有会话接口核对结果。

网页创建 superAgent、外部聊天绑定 agent 时分配 `workspaces/<agent ID>/`。新开、改名、换 Engine 保留目录，附件和交付物位置不变。目录不可用返回 503。[用量归属](usage.md#codex-账号项目用量)

双击机器人名或会话名可改显示名。「会话设置」管理当前用户映射和项目订阅。网页使用 `POST /api/platform-ai/channel-tabs` 或 `PUT /api/platform-ai/channel-tabs/:id` 保存 `{channel_id, name, prompt, conversation?: {id, title}, projects: {recipient_id, project_ids}}`，编辑仅提交改动字段。可选的 `conversation` 只修改已授权会话的显示名称。平台网页会话使用 `channel_id: null` 并省略 `recipient_id`。查询当前用户拥有的项目和接收目标使用 `GET /api/platform-ai/project-notifications`，传 `query: {"scope":"owned"}`。网页通过 `POST /api/platform-ai/channel-tabs/conversations/:id/session` 连接原生会话，传 `activate:false` 仅准备只读记录。访问按 `agent_api` 权限、聊天归属和当前绑定校验。

删除平台 agent 时，在 SuperAgent 的平台目录点对应行的「删除 agent」。外部群聊和私聊点「删除会话」。仅归属用户可在网页确认，需 `agent_api` 写权限及 `platform_ai` 删除权限，外部聊天还需有效绑定。网页用 `GET /api/platform-ai/channel-tabs` 返回的 `conversations[].id` 调用 `DELETE /api/platform-ai/conversations/:id`。未关联原生会话时返回 `200`，已关联时返回 `202`，表示已关闭并排队清理。核对侧栏、项目订阅和指向它的定时任务，清理失败从网页通知重试。其他 agent、机器人连接和用户绑定保留。

网页平台 AI 输入与追问用 `POST /api/platform-ai/messages`，提交 `content` 和 `request_id`，追问时带网页对话的 `conversation_id`。传入 Channels 原生对话 ID 会收到 `409` 和「请在 Channels 的原生对话中发送」。

QQ、企微从已绑定的原聊天进线。网页「SuperAgent」输入走原生会话流程。普通进线和后台项目汇报命中发送提醒时平台自动简要压缩，以原消息 ID 继续投递。等待空闲或暂时无法读取历史时保留在队列。用 `native_client_id` 匹配原生历史中的 `client_id`，仅确认输入。每个普通渠道轮次投递一条最终回复，分段写在同一份回复中。QQ 正文超过 1850 字节时优先按换行分条编号，全部确认才记为 `sent`。中断时先核对原聊天已收到的编号。

## 追问通知

企微原文随普通会话输入提交。用户可能在追问已送达的通知时用 `agents.channel_notices`，或运行 `python3 scripts/platform_api.py channel-notices`。确认目标后用返回的 `message_id` 和 `route_id` 调 `agents.continue_channel_notice`，备用命令为 `python3 scripts/platform_api.py continue-channel-notice --message-id "$message_id" --route-id "$route_id"`。平台复核聊天、轮次、账号与项目权限再转发用户原话。候选不唯一时按项目和 agent 澄清。

## 派工与汇报

superAgent 缺少领域数据时直接委派给目标项目。用 `agents.send` 发送 `intent:task` 给可复用 agent，或用 `agents.create` 传 `project_id` 和 `initial_message` 启动独立工作 agent。项目 Agent 用 `agents.reply` 回传 `intent:result`，superAgent 核对并发出结论。常规进展保留在平台。需要后续交互的 agent 保持打开。已验收的空闲临时 agent 可用 `agents.close` 回收，传 `tab_id`、该 agent 的 `cleanup_review.result_message_id` 和独立 `request_id`。平台只允许回收该渠道创建且没有未完成任务的 agent，保留其历史。

一次委派多个需要合并回复的任务时走[批次流程](batches.md)。例如用户问两个项目各有哪些 Jira 待测工单，分别派给各项目 agent 用现有接入核实并回传工单链接。收齐后统一回复；项目报告缺项时再转达具体阻塞。

## 跟进项目会话

从渠道直发给已有项目会话时先确认目标 `session_id`、写权限和当前原生 ID。通过 `platform_api.call` 调用 `POST /api/sessions/:id/input`。正文例如 `{"input":"复验后回传结果","source":"conversation","client_id":"review-01","expected_native_id":"opaque-native-id","after_current_turn":true}`。外层另传本次调用的 `request_id`。仅在要等本轮结束时传 `after_current_turn:true`，给子 agent 派工用 `agents.send`。

目标项目返回 `409` 且带 `submission:"rejected"` 和 `send_guard` 时按 `send_guard.required_action` 识别目标会话的规则。`POST /api/sessions/:id/input-check` 可复核同一输入。命中 `brief` 时网页的「简要压缩」会用 `GET /api/sessions/:id/conversation/brief` 准备历史，再通过 `POST /api/sessions/:id/new-conversation` 传 `brief:true` 在同一 agent 接续，新会话有自己的原生 ID。Codex 启动可以复用对应 Engine 已读取的模型目录，目录刷新在后台执行。模型未在快照中确认可用时，平台会向对应 Engine 核验。新开触发 Codex 自动换号时用回执 `account_handoff.native_id` 和 `account_handoff.environment_id` 核对后续接收。需要保留原生 ID 时具备写权限的管理员会话所有者可在支持的空闲会话用 `POST /api/sessions/:id/compact`，带 `expected_native_id` 请求原生压缩。等压缩完成后重新检查；规则仍命中时报告规则和待处理状态。缺少 `send_guard` 的 `409` 按回执错误核对绑定、重复输入或队列状态。

`202` 的 `queued` 或 `submitted` 是平台提交回执。用 `GET /api/sessions/:id/conversation` 核对返回的 `native_id` 以及相同 `client_id` 的用户消息，记录可用的 `turn_id`。要求原会话接收时原生 ID 必须与预期相同。结果未知时沿用原标识查回执，避免重复投递。

[按项目、agent 或定时任务设置通知](notices.md)

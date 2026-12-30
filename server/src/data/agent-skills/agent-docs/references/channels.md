# 渠道 agent

## 渠道发信与回执

项目 agent 不支持原样发信到 QQ 私聊。通过 `platform_api.call` 调用 `GET /api/platform-ai/channel-tabs` 仅查询可见机器人和会话。`binding_id` 和 `can_send: true` 都不授予主动外发权限。`agents.send`、`agents.reply` 和会话输入用于平台内协作。

项目 agent 被要求主动发给指定 QQ 私聊时，说明限制并提供可复制正文。未发起投递就说明未发送，已有尝试但缺回执则说明送达情况未知。禁止用本机脚本、机器人凭据、内部接口或写入出站队列绕过限制。用户可从已绑定的 QQ 原聊天提问，由渠道 agent 在该聊天回复。已授权的项目通知按订阅规则触发，可能只发摘要。

用 `GET /api/platform-ai/deliveries` 查本人最近 100 条投递，按 `conversation_id` 和投递 `id` 核对 `status`、`error`。QQ 的 `sent` 表示渠道已接受，不能证明已读。排队、失败或未确认对应回执时不得声称送达，结果不明时不要重发。

## 会话与原生回执

agent 只可读取与自身绑定的渠道对话正文和事件流。查找其他对话的历史原文请由用户在网页操作。

空白托管 agent 可在 `POST /api/sessions` 传 `background_start: true`。202 返回启动中的 `session.id`，再查会话状态。带初始任务时使用默认请求。

使用聊天的 `session_id` 调用 `GET /api/sessions/:id/conversation`（`query: {"include_context":"true"}`）读取原生历史和上下文。聊天旧历史和项目结果用聊天 ID 调用 `GET /api/platform-ai/conversations/:id`。项目通知核对 `messages[].report.status` 和 `report.delivered_content`。后者为 `null` 时，不能用 `report.content` 推断实际投递正文。企微引用正文在 `messages[].quoted_text`，`quoted_image_count` 为该消息 `attachments` 尾部的引用图片数量。查看群聊引用时读取同一条消息的 `content`、`quoted_text` 和这些图片；字段为 `null` 表示没有对应的留存信息。

后台评估命中自动发送保护时具备会话新开权限的渠道 agent 会自动简要压缩并继续评估。当前轮或排队输入尚未结束、运行状态未确认时，评估保留在队列中，`report.status` 保持 `pending`。后台事件的协作权限见[派工与汇报](#派工与汇报)，管理写入仍受限。失败详情可查 `report.error`，原始项目结果仍可在会话记录中读取。

企微群聊 @机器人时普通引用的文字、图片和新指令会一起提交给该群聊的 AI 会话。引用可匹配的任务通知时平台按通知关联接续原 agent。受管 Codex 渠道会话尚未加载时平台先恢复原线程。普通入站和企微引用回复执行已配置的自动原生压缩、简要压缩或新开。明确的订阅拒绝可触发自动切号。普通入站遇到确认尚未提交的暂时故障时保持 `queued`，平台沿用原消息标识自动重试。用 `GET /api/platform-ai/conversations/:id` 查看 `messages[].status` 与 `messages[].error`。`native_pending` 表示等待原生回执；轮次重试或换号接续时 `native_client_id` 跟随当前待核对的原生输入。

核对 QQ 引用时，用 `GET /api/platform-ai/conversations/:id` 查对应追问。例如用户引用通知后发送「具体」，`messages[].content` 是「具体」，`quoted_text` 是本聊天匹配到的原文。`quote_unavailable: true` 表示有引用但缺少原文，需按用户提供的信息确认。旧记录缺少引用标识时无法回填。事件流使用相同字段。引用不会自动转派任务。

QQ 分享卡片与追问按 `GET /api/platform-ai/conversations/:id` 的 `messages[].channel_time_ms` 核对正文及顺序。时间取 QQ 发送时间，旧记录回退到接收时间，都缺失为 `null`。单位为 Unix 毫秒，事件流沿用。WebSocket 和签名回调先入库，预留 250 毫秒按发送时间排序，同一时间按到达顺序处理。用 `native_client_id` 匹配原生输入。

## 连接和绑定

左侧「SuperAgent」打开 Channels。侧栏依次展开目录、机器人、会话。顶部「＋」建个人目录，目录行「＋」建连接，机器人齿轮改参数、行内「＋」加绑定。管理员在「权限管理 → 角色定义」授予「管理自己的渠道连接」（`channels:write`），用户即可管理个人企微、QQ、微信公众号连接并绑定本人。跨用户映射、共享连接及自定义出站地址的通用 Webhook 需渠道管理员有平台设置与角色写权限。

保存连接后用 `GET /api/platform-ai/channels` 传 `query: {"channel_id":"<id>"}` 核对绑定。网页用 `POST /api/platform-ai/bindings` 提交 `{channel_id, external_user_id, user_id}`。最近来源需将 `senders[].last_chat_id` 传给 `chat_id` 创建或复用聊天。409 时刷新重选。个人渠道取当前用户，仅归属用户收到 `conversation_id`。旧客户端的 `open_conversation:true` 开私聊，与 `chat_id` 互斥。群通知订阅用 `POST /api/platform-ai/notification-targets` 提交 `{channel_id,user_id}`。Bot Secret 限授权网页登录用户查看。

QQ 机器人接入方式须与 QQ 后台一致。网页用 `POST /api/platform-ai/channels?create_tab=true` 创建，`PUT /api/platform-ai/channels/:id` 更新 `{name,kind:"qq",enabled,config:{app_id,transport:"websocket"},secrets:{app_secret}}`，更新可省略凭据。WebSocket 主动连接，Webhook 用返回的 `callback_path` 配置 HTTPS 回调。测试认证与重连分别用 `POST /api/platform-ai/channels/:id/test`、`POST /api/platform-ai/channels/:id/reconnect`。先在 QQ 发文字再按 `senders` 绑定 OpenID。

QQ WebSocket 和签名 Webhook 都支持单聊及已有群 @ 消息的语音附件转写。有效的 `asr_refer_text` 按附件顺序追加到正文。企微智能机器人只读取长连接单聊直接语音的 `voice.content`。缺少有效转写或合计超过 24000 字符时平台记录 `messages[].status=failed`，原因见 `messages[].error`，并在原聊天提示改发文字或重发。回调 `POST /api/platform-ai/callbacks/:id` 由渠道服务验签调用，Agent 通过已有会话接口核对结果。

网页创建 superAgent、外部聊天绑定 agent 时分配 `workspaces/<agent ID>/`。新开、改名、换 Engine 保留目录，附件和交付物位置不变。目录不可用返回 503。[用量归属](usage.md#codex-账号项目用量)

双击机器人名或会话名可改显示名。「会话设置」管理当前用户映射和项目订阅。网页使用 `POST /api/platform-ai/channel-tabs` 或 `PUT /api/platform-ai/channel-tabs/:id` 保存 `{channel_id, name, prompt, conversation?: {id, title}, projects: {recipient_id, project_ids}}`，编辑仅提交改动字段。可选的 `conversation` 只修改已授权会话的显示名称。平台网页会话使用 `channel_id: null` 并省略 `recipient_id`。查询当前用户拥有的项目和接收目标使用 `GET /api/platform-ai/project-notifications`，传 `query: {"scope":"owned"}`。网页通过 `POST /api/platform-ai/channel-tabs/conversations/:id/session` 连接原生会话，传 `activate:false` 仅准备只读记录。访问按 `agent_api` 权限、聊天归属和当前绑定校验。

删除平台 agent 时，在 SuperAgent 的平台目录点对应行的「删除 agent」。外部群聊和私聊点「删除会话」。仅归属用户可在网页确认，需 `agent_api` 写权限及 `platform_ai` 删除权限，外部聊天还需有效绑定。网页用 `GET /api/platform-ai/channel-tabs` 返回的 `conversations[].id` 调用 `DELETE /api/platform-ai/conversations/:id`。未关联原生会话时返回 `200`，已关联时返回 `202`，表示已关闭并排队清理。核对侧栏、项目订阅和指向它的定时任务，清理失败从网页通知重试。其他 agent、机器人连接和用户绑定保留。

SuperAgent 的「通知记录」可查本人历史。旧网页对话只读，`GET /api/platform-ai/conversations` 传 `query:{"scope":"platform"}`。旧任务用 `GET /api/platform-ai/tasks`。用户在「平台设置 → 辅助模型」测试文本响应和配置自动命名、记忆整理。

QQ、企微从已绑定的原聊天进线。网页「SuperAgent」输入走原生会话流程。普通进线和后台项目汇报命中发送提醒时平台自动简要压缩，以原消息 ID 继续投递。等待空闲或暂时无法读取历史时保留在队列。用 `native_client_id` 匹配原生历史中的 `client_id`，仅确认输入。每个普通渠道轮次投递一条最终回复，分段写在同一份回复中。QQ 正文超过 1850 字节时优先按换行分条编号，全部确认才记为 `sent`。中断时先核对原聊天已收到的编号。

QQ、企微中途回复用 `agents.channel_update`。仅用户指定直发时派工附 `direct_reply:true`。见[示例](messages.md#中途回复与派工)。

## 追问通知

企微原文随普通会话输入提交。用户可能在追问已送达的通知时用 `agents.channel_notices`，或运行 `python3 scripts/platform_api.py channel-notices`。确认目标后用返回的 `message_id` 和 `route_id` 调 `agents.continue_channel_notice`，备用命令为 `python3 scripts/platform_api.py continue-channel-notice --message-id "$message_id" --route-id "$route_id"`。平台复核聊天、轮次、账号与项目权限再转发用户原话。候选不唯一时按项目和 agent 澄清。

## 派工与汇报

只有用户通过渠道交办的任务可联系项目 agent。用 `agents.send` 派工或 `agents.create` 新建。项目 agent 用 `agents.reply` 回传。平台核对用户原消息与委派关系。普通通知、定时结果或无法关联的回传只判断是否通知用户。遇 403 不换入口重试。例如开发报告合入提交时，不要要求 UI 核对。

[批次](batches.md)封批或派工后立即答复。保留需跟进的 agent。回收本渠道创建且已验收的空闲 agent 用 `agents.close`，传 `tab_id`、`cleanup_review.result_message_id` 和独立 `request_id`，保留历史。

## 后台回收临时 agent

只有用户在原聊天直接发送的指令能授权。首行单独写 `/回收本次新建agent` 或 `允许回收本批新建agent`，下一行写任务。已创建时，用户首行写 `/回收任务 <initial_message_id>` 或 `/回收批次 <batch_id>`。撤销用 `/取消回收任务 <initial_message_id>` 或 `/取消回收批次 <batch_id>`。按最后一条匹配指令执行。自由文本、引用、事件和 agent 转述均不能授权。

1. superAgent 用 `agents.create` 带 `initial_message`，保存返回的 `project_id`、`tab_id` 和 `initial_message_id`。创建时未派工、复用、另派任务或直发的 agent 均不走后台回收。
2. 项目 agent 完成清理并核实后，只向原委派提交一次结果，例如 `{"action":"reply","reply_to":"<initial_message_id>","intent":"result","cleanup_completed":true,"text":"临时进程已退出，目录已移除。","request_id":"cleanup-01"}`。普通结果省略该字段。备用命令 `send-message` 从标准输入读取同一 JSON，移除 action。
3. superAgent 在关联的单项或批次回传中用 `agents.read_message` 核对原委派、`cleanup_completed` 和完成证据。查 `agents.list` 确认目标空闲且 `can_delete=true`。验收后调用 `{"action":"close","tab_id":"<tab_id>","reviewed_result_id":"<cleanup_review.result_message_id>","request_id":"close-01"}`。只保留历史，确认 `closed` 和 `history_status=retained`。
4. 有后续工作、队列、待答、活动后代或已启用的定时任务时保留目标。授权失效或 403 时停止。结果未知先查原操作回执，重试沿用原请求 ID 和参数。

## 跟进项目会话

从渠道直发给已有项目会话时先确认目标 `session_id`、写权限和当前原生 ID。通过 `platform_api.call` 调用 `POST /api/sessions/:id/input`。正文例如 `{"input":"复验后回传结果","source":"conversation","client_id":"review-01","expected_native_id":"opaque-native-id","after_current_turn":true}`。外层另传本次调用的 `request_id`。仅在要等本轮结束时传 `after_current_turn:true`，给子 agent 派工用 `agents.send`。

目标项目返回 `409` 且带 `submission:"rejected"` 和 `send_guard` 时按 `send_guard.required_action` 识别目标会话的规则。`POST /api/sessions/:id/input-check` 可复核同一输入。命中 `brief` 时网页的「简要压缩」会用 `GET /api/sessions/:id/conversation/brief` 准备历史，再通过 `POST /api/sessions/:id/new-conversation` 传 `brief:true` 在同一 agent 接续，新会话有自己的原生 ID。Codex 启动可以复用对应 Engine 已读取的模型目录，目录刷新在后台执行。模型未在快照中确认可用时，平台会向对应 Engine 核验。新开触发 Codex 自动换号时用回执 `account_handoff.native_id` 和 `account_handoff.environment_id` 核对后续接收。需要保留原生 ID 时具备写权限的管理员会话所有者可在支持的空闲会话用 `POST /api/sessions/:id/compact`，带 `expected_native_id` 请求原生压缩。等压缩完成后重新检查；规则仍命中时报告规则和待处理状态。缺少 `send_guard` 的 `409` 按回执错误核对绑定、重复输入或队列状态。

`202` 的 `queued` 或 `submitted` 是平台提交回执。用 `GET /api/sessions/:id/conversation` 核对返回的 `native_id` 以及相同 `client_id` 的用户消息，记录可用的 `turn_id`。要求原会话接收时原生 ID 必须与预期相同。结果未知时沿用原标识查回执，避免重复投递。

[按项目、agent 或定时任务设置通知](notices.md)

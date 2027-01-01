# 发送消息与回传

## 投递机制

写操作需要 `request_id` 以支持结果未知时的回执查询。可用 `python3 -c 'import uuid; print(uuid.uuid4())'` 生成，或使用平台提供的其他 UUID 方式。重试同一请求时沿用原 ID 和参数。

`POST /messages` 对应 `send-message`。目标 ID 来自 [查找 agent](tabs.md#查找现有-agent)。请求必填 `request_id`、非空且去重的 `target_tab_ids` 和 `text`。平台根据会话授权附上 `source_tab_id` 和唯一的 `message_id`，将消息作为普通会话输入交付。接收方在会话卡片里看到来源 agent 和正文。

多个目标及并行发送请求共用投递队列，单实例最多同时处理 4 条。队列满时相应目标回执为 `rejected`。等待期间可用原 `request_id` 查看逐目标回执。调用超时时先查询原请求，再按已明确拒绝和结果待确认的状态处理。

直接发送统一采用即时投递。目标空闲时开始新一轮，运行中仅支持插话的引擎可接收新输入。先用 `agents.list` 的 `can_receive` 核对权限和能力。例如 Freehand 空闲时可接收回传。Pi 发出任务后，接收方可用 `agents.reply` 指定原 `reply_to` 回传 `note` 或 `result`。目标明确无法接收时返回 `rejected`，结果未知时用原 `request_id` 查回执，避免重复派工。

```sh
# request_id 在执行前生成并记录。
: "${request_id:?先生成并记录本次请求 ID}"
python3 - "$request_id" "$ui_tab_id" "$docs_tab_id" <<'PYTHON' |
import json, sys
request_id, *targets = sys.argv[1:]
print(json.dumps({
    "request_id": request_id,
    "target_tab_ids": targets,
    "intent": "task",
    "text": "以候选提交为准，按各自职责核对空结果与错误状态。完成全部检查后一次回传结论、证据和待处理项。共用环境冲突且自行处理无果时，告诉我需要协调的资源，先继续可独立完成的检查。",
}, ensure_ascii=False))
PYTHON
python3 scripts/platform_api.py send-message
```

不同目标需要不同内容时分别发送并使用不同请求 ID。并行任务需要等齐汇总时设置 `intent: "task"` 并附上 [`batch_id`](batches.md)。带其他 Agent 文件内容或日志时只包含当前任务需要的证据。

`agents.send` 通过 `target_tab_ids` 指定接收方。`blocker` 用 `agents.reply` 并引用原消息。已知目标可直接发送，也可[查找可复用的 agent](tabs.md#按需复用与关闭)。有写权限时 `agents.read` 的 `has_unreturned_task` 会指出是否有派工待回传。即使目标空闲，待回传任务仍会阻止新派工触发简要压缩。

目标已回复并等待通知时，原派工方用 `agents.reply` 引用目标在派工后发来的 `note`、`progress` 或 `blocker`。仅当目标有唯一一条已确认投递且来自当前派工方的待回传任务，平台才允许这条补充通知触发简要压缩。多项待回传或投递待确认时先查原回执。接收方用原委派 ID 核对任务，完成后对原委派回传一次 `result`。补充通知不结案。

```json
{"action":"reply","reply_to":"target-note-id","intent":"note","request_id":"release-confirmed-01","text":"已上线，请按原委派完成复验。"}
```

Agent 间消息沿用「平台设置 → 发送保护」中适用于目标 Provider 的上下文及闲置规则。目标正在执行时跳过普通发送提醒；明确配置的自动规则仍在提交前检查，无法执行要求的操作时返回未投递。目标空闲且允许接续时，命中提醒或自动规则可在同一 agent 内自动简要压缩，归档并删除旧对话。发送时先使用当前账号。Codex 原生接口明确因订阅额度耗尽或当前 ChatGPT 账号不支持所选模型而拒绝提交后，平台整理历史并按顺序尝试备用订阅账号，再用同一消息 ID 投递。切换保留原模型，核对环境权限、官方订阅身份和路由。提交再次收到同类账号拒绝时继续尝试，其他明确拒绝在当前账号最多指数退避重试 5 次。结果未知时最多核对 5 次原消息回执。逐个核对目标的提交回执。批次中的普通回传立即入箱，实际唤醒父 agent 时应用发送保护。

[发送保护](sessions.md#发送保护)默认关闭。网页的 `POST /api/sessions/:id/input-check` 使用同一套规则。目标正在执行且未命中自动规则时，检查返回 `needs_confirmation: false` 和 `cache_miss_estimate: null`。

## 收件箱与回传

每条委派接受一次 `result`。同一 `request_id` 和相同参数重试返回原回执。原结果已接收或投递待确认时，换 ID 重复回传会得到 `status: "rejected"` 和 `code: "result_already_reported"`。用原请求 ID 查 `agents.operation`。原投递明确被拒绝后排除原因再用新 ID 回传。已提交的结论需要紧急更正时引用同一 `reply_to` 发 `blocker`，说明原结论和更正证据，复验使用新的委派消息。

`GET /inbox` 对应 `inbox`，按收件顺序返回近期协作消息。每条包含 `message_id`、`source_tab_id`、`source_label`、正文预览、投递状态和可选的原消息引用。要比较多个请求的范围时按需用 `read-message` 读取当前 agent 已收到的完整正文。标记为待确认的记录用于核对投递状态，等收到完整来信再开展任务。多项测试可以依次执行，也可以合并共同步骤。要为每个原消息分别保留结果和证据。

```sh
python3 scripts/platform_api.py inbox
python3 scripts/platform_api.py read-message -- "$original_message_id"
```

回复时使用 `send-message` 的 `reply_to`，填当前 agent 收到的原 `message_id`。平台通过原消息定位发送方和批次，无须填写 `target_tab_ids` 或 `batch_id`。API 会拒绝引用其他 agent 的来信。每项任务验收后用一次 `result` 请求回传。父 Agent 要求的进展或可稍后协调的阻塞用 `progress`，需立刻协调的阻塞用 `blocker`。保留工单号或其他交付物标识方便对方汇总。通过 `reply_to` 回传时批次内普通消息立即入箱并集中通知，紧急阻塞会尝试提前唤醒父 Agent。批次外按当前接收能力投递。向忙碌且不支持插话的项目 agent 回复原任务时，返回 `stored` 和 `wake_status=not_attempted`。结果已入箱，未唤醒引擎，不会自动排队或重发。其他新输入须等目标空闲。

平台观察到子 Agent 的原生提问、授权请求或执行报错时，将详情作为内部 `blocker` 写入直属父 agent 的收件箱。收到「有待协调事项」时用提示中的 `message_id` 读完整内容。需要回复子 Agent 时引用该条消息。处理原则见[问题与报错如何上报](collaboration.md#问题与报错如何上报)。

```sh
# reply_request_id 在回传前生成并记录。
: "${reply_request_id:?先生成并记录本次回传请求 ID}"
python3 - "$reply_request_id" "$original_message_id" <<'PYTHON' |
import json, sys
request_id, original_message_id = sys.argv[1:]
print(json.dumps({
    "request_id": request_id,
    "reply_to": original_message_id,
    "intent": "result",
    "text": "DBM-1234 验收通过。检查了窄屏与键盘操作，证据见本项目验收记录。",
}, ensure_ascii=False))
PYTHON
python3 scripts/platform_api.py send-message
```

## 状态解释

批量响应的 `result.results` 按目标列出 `tab_id` 和 `status`。进入投递流程后附上 `message_id`，拒绝时可附原因。自动简要压缩后成功直接投递时回执包含 `guard_action: "brief"`。早期的操作记录可能返回 `guard_action: "new"`。

| 状态 | 含义 |
|---|---|
| `accepted` | 收到 Agent 接收回执。 |
| `queued` | 仅见于旧协作记录，表示当时已进入原生队列。 |
| `submitted` | 已交给运行时，尚无 Agent 接收回执。 |
| `stored` | 忙碌且不支持插话时可收取原任务回执。用 `agents.inbox` 找到回执，再用 `agents.read_message` 按其消息 ID 读取。渠道 progress、blocker、result 触发[后续协调或指定直发](#中途回复与派工)，note 只留在收件箱。 回传已进入收件箱，带来源和原任务引用。项目内紧急阻塞另外返回 `wake_status`，Channels 的紧急阻塞走优先汇报队列。 |
| `rejected` | 已确认未交付。查看该目标的原因。 |
| `unknown` | 交付结果待确认。保留原请求 ID。 |

收到权限、发送保护或目标会话变化错误时按错误处理并重新确认目标。整批请求失败或超时时也优先核对原操作。

## 操作核对

`GET /operations/{request_id}` 对应 `operation`。响应包含 `request_id`、操作状态 `pending` 或 `settled`，以及当前可确认的创建或逐目标投递结果。读取次数和保留窗口以能力响应为准。查本次回传使用本次已记录的请求 ID，填写 `reply_to` 使用收到的原消息 ID。查不到记录时保留不确定状态，避免再次创建或发送。

```sh
python3 scripts/platform_api.py operation -- "$request_id"
```

接收方的运行状态用于了解它是否空闲或正在执行。需要确认任务是否已做完时，以引用原消息的 `result` 和附带证据为准。消息正文建议见 [协作规范](collaboration.md#消息约定)。

收件箱和正文可查 7 天。原委派的任务关联及防重回执保留 90 天，前提是双方 agent 仍可访问。跨周结果继续沿原 `reply_to` 回传。结果待确认时先用原请求 ID 核对。重启后若回执含 `interrupted`，逐项核对 `results` 或 `initial_message_status`，不要重复派发。网页「任务跟踪」由本人核对并验收。

## 中途回复与派工

仅在本人绑定的 QQ 或企微机器人原聊天处理当前输入时，superAgent 可调用 `agents.channel_notices` 取得 `message_id`，再调用 `agents.channel_update`（目录动作 `channel_notice.send_update`）。备用命令 `python3 scripts/platform_api.py channel-update` 从标准输入读同一 JSON，去掉 action。对应 `POST /api/agent-docs/channel-update`。

正文 1 至 600 字，无需指定收件人。仅当前有写权限的渠道 agent 可用。无当前输入、已结束、跨聊天或绑定失效时不可用。返回 `result.status=queued` 和 `delivery_id`，按投递 ID 核对。结果未知查原 request_id，不要换标识重发。平台也会尝试展示首条完整公开进展，避免重复发送相同内容。

用户直接或通过定时任务交办修复时，按需用 `agents` 回复原聊天或派给项目 agent。以下各行独立调用，替换消息、目标和请求 ID。

```jsonl
{"action":"channel_update","message_id":"<message_id>","request_id":"<request_id>","text":"订单库备份失败了。我正在核对最近一次可恢复的备份。"}
{"action":"send","target_tab_ids":["<tab_id>"],"intent":"task","request_id":"<request_id>","text":"昨晚订单库备份超时。请查明原因并修复，保留现有备份。在隔离环境验证能否恢复，回传验证结果和剩余风险。"}
```

派工或封批后立即把接手人和提交状态告诉用户，结束本轮，无需等结果。仅用户明确要求该任务回传直达原聊天时，在 `agents.send` 的 task 或 `agents.create` 的 initial_message 上附 `direct_reply:true`。例如 `{"action":"send","intent":"task","target_tab_ids":["目标ID"],"text":"核实测试结果","request_id":"check-01","direct_reply":true}`。项目 agent 不能用 reply 改写直发设置或目标。

后台事件先看[原委派与通知边界](channels.md#派工与汇报)。只在用户交办的任务内协作。新任务用 task，给未完成任务补充信息用 note。最终答复直接写给用户，无需通知时仅回复 `NO_REPLY`。提前向原聊天发信可用 `agents.channel_update`，该事件沿用原投递记录，最终答复不再重复发出。定时通知遵循既有格式。后台事件不授予修改平台设置等额外权限。

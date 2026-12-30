# 并行协作批次

一批是父 agent 本轮要一起验收的任务。范围按委派消息确定。同一个子 agent 接到两条独立委派时这一批需要两项结论。

## 派发和封批

1. 执行 `agents.open_batch`，传入新 `request_id` 和可选的 `timeout_seconds`。从 `result.batch_id` 取得批次 ID。等待时限自开批开始，默认 30 分钟，最大值见 `capabilities`。长任务按项目约定设置。
2. 用 `agents.create` 加 `initial_message` 或 `agents.send` 加 `intent: "task"` 派发。每次请求用独立的 `request_id` 并带上同一个 `batch_id`。一次发给多个 agent 每个目标算一项。分别核对启动和投递回执。
3. 完成派发后执行 `agents.seal_batch`。封批后停止接收新的委派。父 agent 有与用户目标直接相关且未委派的工作时可以继续做，否则结束当前轮次等平台通知。

```sh
python3 scripts/platform_api.py open-batch <<JSON
{"request_id":"$open_request_id","timeout_seconds":1800}
JSON

python3 scripts/platform_api.py send-message <<JSON
{"request_id":"$task_request_id","batch_id":"$batch_id","target_tab_ids":["$child_id"],"intent":"task","after_current_turn":true,"text":"完成本项全部复验后，一次回传结论、证据和受阻项。"}
JSON

python3 scripts/platform_api.py seal-batch --request-id="$seal_request_id" -- "$batch_id"
```

## 回传与汇总

子 agent 用原任务的 `message_id` 作为 `reply_to`。完成并验证整项委派后用一次 `result` 回传。父 agent 要求的进展和任务结果即时入箱。遇到无法自行解决的阻塞确需父 agent 立刻介入时才用 `blocker`，平台会另外尝试即时通知。等待协调时继续独立工作。收尾时仍无法完成的部分在 `result` 里写明缺失条件和未验证范围。

派发结束后全部任务已有结果或明确投递失败时平台唤醒父 agent 一次。到了截止时间也会通知一次，尚无结论的任务仍列为待回传。过时回传依旧入箱可按需读取。

Channels 的 superAgent 用同样的 `agents.open_batch`、派发带 `batch_id`、`agents.seal_batch` 三步。结果按原委派消息即刻入箱，平台按批次 ID 排队一次汇总交付。紧急阻塞立即排到普通汇报前面。到期汇报排队后的迟到结果单独处理。要求整批直发时每项均传 `direct_reply:true`，平台发送汇总与结果节选。完整结果保留在 `agents.read_batch` 和 `agents.read_message` 供后续查验。单独派发的任务按原渠道汇报方式返回。

```sh
python3 scripts/platform_api.py read-batch -- "$batch_id"
python3 scripts/platform_api.py read-message -- "$result_message_id"
```

`read-batch` 返回每项的委派 `message_id`、目标、状态和可用的 `result_message_id`。读取结果正文可核对来源及证据。若批次到期按读到的状态汇报。若唤醒被拒绝或结果不明用 `wake_status`、`wake_error` 及收件箱核对，避免重复派发。渠道唤醒会分别提示访问权限变化、账号环境切换或原生会话切换。已入箱的结果仍按原批次核对，平台不会向切换后的会话补发旧汇总。父 agent 核对每项结果在汇总前[关闭已验收且无后续工作的空闲直属子 agent](lifecycle.md#验收后关闭)。待回传或待复验的 agent 继续保留。

批次汇总截止时间和回传期限独立。正文过期后只沿原委派 ID 核对关联与状态，详见[消息和回传](messages.md)。

## 提前唤醒与验收

`agents.seal_batch` 可在最终通知之外设置一次提前通知。例 `{"action":"seal_batch","request_id":"seal-1","batch_id":"<id>","wake_when":{"event":"dependencies","message_ids":["<任务消息 ID>"]}}`。其他事件有首个结果 `any`、结构化进展或结果 `evidence` 和 `{"event":"budget","remaining_seconds":90}`。等待期间可用新请求号重新指定条件。`read_batch` 查 `milestone_status`、`wake_status`、`remaining_ms`、任务进展和结果。通知未知先核对回执。

`agents.reply` 在 progress 或 result 可加 `delivery`，例如 `{"status":"ready","version":"r12","evidence":"42 项通过","gaps":"待测重启","dependency":"迁移"}`。status 可用 ready、partial、completed、blocked、failed。父 agent 按任务独立验收，七天内对每个结果调用一次 `{"action":"review_batch","request_id":"review-1","batch_id":"<id>","message_id":"<结果消息 ID>","verdict":"accepted","evidence":"复测通过"}`。返工用 rework，拒绝用 rejected。可据此提交 `memory.use`。

`agents.meter` 返回上下文余量、累计用量和最近 12 条验收，附可核实的派工模型、推理强度、时长、Token 和费用。`read_batch` 中各 `meter` 为任务期间的子树计数差，可能包含并行活动，重叠区间不能相加。缺测为 null 或 complete=false。结合剩余时间、用户预算和历史验收调整分工。备用命令 `meter`、`seal-batch <id> --request-id seal-1 --wake-when '{"event":"any"}'`、`review-batch <id>`（JSON 标准输入）。

# agent 生命周期

接口路径相对于平台提供的协作 API 地址。`capabilities` 声明当前会话可使用的操作和限制。

用户可在 Dashboard 直接点击「关闭并永久删除」。服务端受理时撤销该 agent 的定时投递和分享链接，后台完成 Token 核算与独占数据清理。Agent 发起关闭时使用本页的协作入口及其回执。

先按[派工前核查](tabs.md#派工前核查)确认目标和待回传工作。创建用 `agents.create`，停止直属子 agent 的指定轮次用 `agents.stop`，验收后用 `agents.close` 并传已核对的 `reviewed_result_id`。

## 继续原会话

回传后需要补证据或复验时，用原 agent 派发跟进任务。运行中的子 agent 有队列能力时可用 [轮后派发](messages.md#投递机制) 把跟进安排在当前轮结束后。需要调整模型、推理强度或 Fast 时使用 [原地更新](allocation.md#修改已有-agent-的模型)。

收到原生交互阻塞后，若该轮次无法继续，可以停止直属子 agent 的对应轮次。`stop-child-turn` 调用 `POST /tabs/{tab_id}/stop`，使用同一条内部阻塞消息里的原生会话 ID 和执行轮次 ID。回执 `accepted` 表示停止请求已受理，用 `read-tab` 确认执行已停止后再派发。结果待确认时用原请求 ID 查询。

```sh
python3 scripts/platform_api.py stop-child-turn --request-id="$request_id" \
  --native-id="$native_id" --turn-id="$turn_id" -- "$child_tab_id"
```

## 创建并交付任务

`POST /tabs` 对应 `create-tab`。新 agent 继承创建者的 Agent 类型、Provider 和账号。先按[派工前核查](tabs.md#派工前核查)确认暂无合适的现有 agent，再按[派工上限](allocation.md#派工上限)在同一 Provider 内选配置。用有辨识度的任务或角色命名，例如 Jira 工单号。

```sh
# Codex 示例。先确认当前 Provider 支持所列配置。
: "${request_id:?先生成并记录本次请求 ID}"
python3 scripts/platform_api.py create-tab <<JSON
{
  "request_id": "$request_id",
  "name": "DBM-1234 排查",
  "execution": {"model_id": "gpt-6.2-sol", "reasoning_effort": "high", "service_tier": "default"},
  "initial_message": "排查 DBM-1234。复现并记录环境、证据和影响范围，完成后回传结论。"
}
JSON
```

- `request_id` 和 `name` 必填。`initial_message` 可省略，省略时创建空白 agent。首条任务附有平台生成的 `message_id` 与发起方 `source_tab_id`。接收方用原 `message_id` 作为 `reply_to`。
- 首条任务属于 [并行协作批次](batches.md)时，同时提交 `initial_message` 和 `batch_id`。
- 创建 Codex 子 agent 时通过 `execution` 显式填写符合派工上限的 `model_id`、`reasoning_effort` 和 `service_tier`。其他 Agent 按当前 Provider 提供的能力填写。若请求仍带 `agent_id` 或 `environment_id`，其值与创建者匹配，平台会拒绝跨 Provider 或跨账号的创建。
- 用响应 `result` 里的 `tab_id`、`launch_status`、`applied_execution` 和 `initial_message_status` 分别核对 agent、启动、配置和首条任务。返回的 `parent_tab_id` 为本次创建者。启动状态可为 `ready`、`starting`、`rejected` 或 `unknown`。未提交首条任务时其状态为 `null`。已进入投递流程的首条任务带有 `initial_message_id`。投递状态见 [消息投递](messages.md)。
- 已有 `tab_id` 且首条任务明确被拒绝时，解决原因后向这个 agent 补发。明确拒绝的启动按错误类型处理，例如权限不足、配置不可用、达到 agent 上限。启动或首条任务结果待确认时用原请求 ID 查询。

```sh
python3 scripts/platform_api.py operation -- "$request_id"
```

## 验收后关闭

渠道 superAgent 处理后台事件时，按[后台回收临时 agent](channels.md#后台回收临时-agent)核验授权和清理回执。渠道跨项目创建的 agent 可以没有父 ID。

单项结果、批次回传或接手已有协作后，先核对该项证据。验收通过且没有跟进或明确待命用途时，在本轮汇总前关闭空闲的直属子 agent。通过 `list-tabs --children --include-ended` 查 `cleanup_review`，用其中的 `result_message_id` 关闭：

```sh
python3 scripts/platform_api.py delete-tab --request-id="$request_id" \
  --reviewed-result-id="$result_message_id" -- "$child_tab_id"
```

平台检查直属关系、最新结果、未回传任务、后代、当前执行与队列，关闭后保留历史。待子 Agent 的回传轮次结束前可能返回 `child_close_not_ready`。先处理其他验收项，再核对状态，用新的请求 ID 重试。仍未关闭的只记录具体原因，后续继续收尾。只把明确还有用途的 agent 保留到下次。

## 关闭或删除 agent

`POST /tabs/{tab_id}/delete` 对应 `delete-tab`。根据用户或项目授权确认目标，优先用 `list-tabs --include-ended` 核对名称、ID、父级与 `can_delete`。接口处理当前用户在当前项目中有权操作的其他 agent。关闭会结束目标 agent 正在进行的工作。每次只处理指定 agent。

任务收尾走[验收后关闭](#验收后关闭)。以下不带结果 ID 的命令用于明确要求关闭指定 agent 的场景。

```sh
python3 scripts/platform_api.py delete-tab --request-id="$request_id" -- "$target_tab_id"
```

- 默认关闭 agent 并保留会话历史。回执显示 `status: "closed"` 和 `history_status: "retained"`，用户可以从项目历史找回。
- 如果回执为 `status: "rejected"`、`code: "scheduled_tasks_enabled"`，先用 `scheduled_tasks.list` 找到 `target_session_id` 对应该 agent 的已启用任务。经用户授权后用 `scheduled_tasks.update` 将这些任务的 `enabled` 设为 `false`，核对结果后用新的 `request_id` 重试关闭。[MCP 和 Python 定时任务用法](scheduled-tasks.md)
- 用户明确要求永久删除历史时加 `--delete-history`，对应 JSON 参数 `delete_history: true`。收到 `history_status: "pending"` 表示 agent 已关闭且清理已排队，此时外层操作可已是 `state: "settled"`。用 `operation` 查询到 `deleted` 后再报告已永久删除。出现 `failed` 时报告清理失败和保留的记录，出现 `unknown` 时保留原请求并核对状态。
- 父 agent 关闭或永久删除后，其子 agent 继续工作。在导航中仍打开的子 agent 会移到项目这一层，并保留创建来源标记。需要清理多个 agent 时逐个核对并提交各自的 ID。

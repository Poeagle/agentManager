# agent 生命周期

接口路径均相对于平台提供的协作 API 地址。`capabilities` 声明当前会话可使用的操作和限制。

用户可在 Dashboard 直接点击「关闭并永久删除」。服务端受理时撤销该 agent 的定时投递和分享链接，后台完成 Token 核算与独占数据清理。Agent 发起关闭时使用本页的协作入口及其回执。

## 查找现有 agent

`GET /tabs` 对应 `list-tabs`。结果包含 `tabs`，每个条目提供 `tab_id`、`name`、`agent_id`、`can_receive`、`can_queue_follow_up`、`can_delete` 和 `parent_tab_id`。默认查找活跃 agent。用 `--children` 只查当前 agent 创建的直属子 agent，可与 `--include-ended` 一起使用。用 `--include-ended` 同时查找已经结束的 agent，适合按名称定位要清理的历史会话。直接由用户创建的 agent 其父级为空。子 agent 的 `parent_tab_id` 指向创建者，关闭父级后这个 ID 仍保留。结果中的 `next_cursor` 非空时，按需读取下一页。

```sh
python3 scripts/platform_api.py list-tabs
python3 scripts/platform_api.py list-tabs --children
python3 scripts/platform_api.py list-tabs --cursor "$next_cursor"
python3 scripts/platform_api.py list-tabs --include-ended
python3 scripts/platform_api.py list-tabs --project-name dolphindb_manager --include-latest
```

查询项目概览时，按项目名或 ID 调用 `agents.list`。设置 `include_latest:true` 会附带最近用户输入、本轮 Agent 消息和最近一次结论。结合消息的 `phase` 和 `timestamp` 判断进展，较早的结论可能属于前一轮。精确同名项目有多个时用返回的项目 ID。需要补充证据时读取单个 agent 详情。多个独立查询放入 `platform_api.batch`。

| 字段 | 含义 |
| --- | --- |
| `state` | 当前执行状态。常用值为 `running`、`idle`、`waiting_for_input` 和 `unknown`，也可为 `ready`、`failed` 或 `interrupted`。 |
| `session_status` | 会话生命周期，如 `running`、`released` 或 `cancelled`。 |
| `state_source` | 读取到原生状态时为 `agent_runtime`，使用活动终端时为 `terminal`，无法确认时为 `unavailable`。 |
| `state_observed_at` | 状态观测时间，以 ISO 格式返回。没有观测结果时为 `null`。 |

统计当前执行中的 agent 用 `state=running`。空闲 agent 仍可能有待完成的项目事项，需根据任务记录核对。

没有名称的项目会话完成首轮问答后，平台可能用已配置的模型生成简短名称。重新查询可读取最新的 `name`，已有名称和手动保存的名称优先。继续通过 `tab_id` 关联同一个 agent。

按名称和当前任务确认目标。名称重复时，结合 Agent 类型、状态和用户指定的角色确认，仍有歧义时向用户说明可选项。提交消息前使用条目里的 `tab_id`。

## 派工前核查

派工或开批前先用 `list-tabs --children --include-ended`，按 `next_cursor` 查完直属子 agent。先按角色、任务依据和当前状态找适合复用的 agent，有需要再改模型参数。忙碌但适合接续的 agent 可以按能力安排轮后投递。只有找不到合适 agent 时才新建，新一批任务也可以沿用上一批的 agent。

`cleanup_review` 包含父 agent 发出的 `task_message_id` 和收到的 `result_message_id`，表示在近期可核对的派工记录中已有结果且无待回传任务。也会提示仍显示在项目中的已结束的 agent。用 `read-message` 核对结果；需要确认是否仍在做其他工作时用 `read-tab`。核查后按用途处理：

- **沿用。** 按[派工上限](allocation.md#派工上限)核对匹配的 agent 的设置后派工，它是本次目标，无须另行列为保留。
- **关闭。** 已验收、无后续工作且具备权限时，用默认的 `delete-tab` 关闭并保留历史。
- **保留。** 仍需待命、承担其他职责，或状态有待核实的 agent 继续保留。在本次派工或创建 JSON 的 `retain_child_tab_ids` 中填写已核查且需保留的 ID。

创建 agent 或通过 `intent: "task"` 直接派工前，服务端会重查。若还有候选未处理，返回 HTTP 409，`code: "child_cleanup_required"`、`state: "not_started"` 和 `cleanup_candidates`。本次尚未创建 agent、投递消息或登记批次任务。候选项包含与列表一致的 `state` 和 `session_status`。按响应逐个核对，处理完可使用原 `request_id` 重新提交。若 `more_cleanup_candidates` 为真，按原列表分页继续核查。同批已分配的 agent 留到本批收尾时处理。

## 读取进展

用 `agents` 的 `read` 读取同一组状态字段和少量近期用户与 Agent 消息。消息包括时间和已有的阶段，`commentary` 表示进展，`final` 表示该轮答复。目标可以是当前用户在有权访问的项目里创建或获直授只读权限的 agent。从 `list` 取得 `tab_id`，已知 ID 时直接读取。直授写入和删除还分别受项目级别约束。返回的节选用于了解当前工作，任务的验收结论仍由执行方回传。MCP 不可用时，对应接口为 `GET /tabs/{tab_id}`。

```sh
python3 scripts/platform_api.py read-tab -- "$target_tab_id"
```

## 继续原会话

回传后需要补证据或复验时，用原 agent 派发跟进任务。运行中的子 agent 有队列能力时，可用 [轮后派发](messages.md#投递) 把跟进安排在当前轮结束后。需要调整模型、推理强度或 Fast 时，使用 [原地更新](allocation.md#修改已有-agent-的模型)。

收到原生交互阻塞后，若该轮次无法继续，可以停止直属子 agent 的对应轮次。`stop-child-turn` 调用 `POST /tabs/{tab_id}/stop`，使用同一条内部阻塞消息里的原生会话 ID 和执行轮次 ID。回执 `accepted` 表示停止请求已受理，用 `read-tab` 确认执行已停止后再派发。结果待确认时，用原请求 ID 查询。

```sh
python3 scripts/platform_api.py stop-child-turn --request-id="$request_id" \
  --native-id="$native_id" --turn-id="$turn_id" -- "$child_tab_id"
```

## 创建并交付任务

`POST /tabs` 对应 `create-tab`。新 agent 继承创建者的 Agent 类型、Provider 和账号。先按[派工前核查](#派工前核查)确认暂无合适的现有 agent，再按[派工上限](allocation.md#派工上限)在同一 Provider 内选配置。用有辨识度的任务或角色命名，例如 Jira 工单号。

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
- 创建 Codex 子 agent 时，通过 `execution` 显式填写符合派工上限的 `model_id`、`reasoning_effort` 和 `service_tier`。其他 Agent 按当前 Provider 提供的能力填写。若请求仍带 `agent_id` 或 `environment_id`，其值必须与创建者匹配，平台会拒绝跨 Provider 或跨账号的创建。
- 用响应 `result` 里的 `tab_id`、`launch_status`、`applied_execution` 和 `initial_message_status` 分别核对 agent、启动、配置和首条任务。返回的 `parent_tab_id` 为本次创建者。启动状态可为 `ready`、`starting`、`rejected` 或 `unknown`。未提交首条任务时，其状态为 `null`。已进入投递流程的首条任务带有 `initial_message_id`。投递状态见 [消息投递](messages.md)。
- 已有 `tab_id` 且首条任务明确被拒绝时，解决原因后向这个 agent 补发。明确拒绝的启动按错误类型处理，例如权限不足、配置不可用、达到 agent 上限。启动或首条任务结果待确认时，用原请求 ID 查询。

```sh
python3 scripts/platform_api.py operation -- "$request_id"
```

## 验收后关闭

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
- 用户明确要求永久删除历史时，加 `--delete-history`，对应 JSON 参数 `delete_history: true`。收到 `history_status: "pending"` 表示 agent 已关闭且清理已排队，此时外层操作可已是 `state: "settled"`。用 `operation` 查询到 `deleted` 后再报告已永久删除。出现 `failed` 时报告清理失败和保留的记录，出现 `unknown` 时保留原请求并核对状态。
- 父 agent 关闭或永久删除后，其子 agent 继续工作。在导航中仍打开的子 agent 会移到项目这一层，并保留创建来源标记。需要清理多个 agent 时，逐个核对并提交各自的 ID。

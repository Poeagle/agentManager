# 查询 agent 与派工前核查

问哪些项目在跑，直接用 `projects.running`，可传 `project_id`。每页最多检查 100 个项目 agent，按项目分组返回确认执行中的 agent。返回 `checked_count`、`running_count`、`unknown_count`。有 `next_cursor` 时即使本页为空也传 `cursor` 继续，同一项目可能跨页，按 ID 合并。备用命令 `running-projects [--project-id ID] [--cursor CURSOR]`。一次调用返回执行概览，无需逐个读取会话。状态来自实时事件或已核验的原生记录，断连且无法核验时计入 `unknown_count`，不要据此断言全部空闲。只关心一个项目时传 `project_id`。需要具体工作内容再按目标查进度。

排查账号占用时用 `codex_account.usage`，传 `path_params.id`，可选取 `verified`、`busy`、`tabs.id`、`tabs.busy`。只有 verified 为 true 且 busy 为 false 才确认空闲，单项 null 表示未知。查询项目活动优先用运行概览。`GET /api/sessions/:id/state` 返回运行中或已分离会话的原生状态。

查看自身的最近公开消息用 `session.messages`，只需要最后一组已完成的用户提问和最终答复用 `session.completed_turn`。两者传 `path_params.id`，返回前复核权限和原生绑定。404 表示会话已变更或无权访问，503 表示暂时无法读取。空结果不能证明任务已完成。

## 查找现有 agent

`GET /tabs` 对应 `list-tabs`。结果包含 `tabs`，每个条目提供 `tab_id`、`name`、`agent_id`、`can_receive`、`can_delete` 和 `parent_tab_id`。默认查找活跃 agent。`can_receive` 表示当前可发送新输入。对不支持插话的引擎，仅确认空闲可接收时为真。[原任务回执](messages.md#状态解释)可单独入箱。用 `--children` 只查当前 agent 创建的直属子 agent，可与 `--include-ended` 一起使用。用 `--include-ended` 同时查找已经结束的 agent，适合按名称定位要清理的历史会话。直接由用户创建的 agent 其父级为空。子 agent 的 `parent_tab_id` 指向创建者，关闭父级后这个 ID 仍保留。结果中的 `next_cursor` 非空时传入 `cursor` 读取下一页。

```sh
python3 scripts/platform_api.py list-tabs
python3 scripts/platform_api.py list-tabs --children
python3 scripts/platform_api.py list-tabs --cursor "$next_cursor"
python3 scripts/platform_api.py list-tabs --include-ended
python3 scripts/platform_api.py list-tabs --project-name dolphindb_manager --include-latest
```

查询项目概览时按项目名或 ID 调用 `agents.list`。设置 `include_latest:true` 会附带最近用户输入、本轮 Agent 消息和最近一次结论。结合消息的 `phase` 和 `timestamp` 判断进展，较早的结论可能属于前一轮。精确同名项目有多个时用返回的项目 ID。需要补充证据时读取单个 agent 详情。多个独立查询放入 `platform_api.batch`。

| 字段 | 含义 |
| --- | --- |
| `state` | 当前执行状态。常用值为 `running`、`idle`、`waiting_for_input` 和 `unknown`，也可为 `ready`、`failed` 或 `interrupted`。 |
| `session_status` | 会话生命周期，如 `running`、`released` 或 `cancelled`。 |
| `state_source` | 读取到原生状态时为 `agent_runtime`，无法确认时为 `unavailable`。 |
| `state_observed_at` | 状态观测时间，以 ISO 格式返回。没有观测结果时为 `null`。 |

统计当前执行中的 agent 用 `state=running`。空闲 agent 仍可能有待完成的项目事项，需根据任务记录核对。

没有名称的项目会话完成首轮问答后，平台可能用已配置的模型生成简短名称。重新查询可读取最新的 `name`，已有名称和手动保存的名称优先。继续通过 `tab_id` 关联同一个 agent。

按名称和当前任务确认目标。名称重复时结合 Agent 类型、状态和用户指定的角色确认，仍有歧义时向用户说明可选项。提交消息前使用条目里的 `tab_id`。

## 读取进展

用 `agents` 的 `read` 读取同一组状态字段和少量近期用户与 Agent 消息。消息包括时间和已有的阶段，`commentary` 表示进展，`final` 表示该轮答复。目标可以是当前用户在有权访问的项目里创建或获直授只读权限的 agent。从 `list` 取得 `tab_id`，已知 ID 时直接读取。直授写入和删除还分别受项目级别约束。跨 agent 仅保留最近至多四条协作摘要，每条提问最多 240 字符、答复最多 360 字符，截断时标记 `text_truncated`。不能由此翻页、检索或读取其他 agent 的历史原文。返回的节选用于了解当前工作，任务的验收结论仍由执行方回传。MCP 不可用时对应接口为 `GET /tabs/{tab_id}`。

```sh
python3 scripts/platform_api.py read-tab -- "$target_tab_id"
```

按每个 agent 的本轮进展、阻塞和最终回传区分执行中、待协助、待验收和已完成。缺少证据时标明待核实。

## 派工前核查

派工或开批前用 `list-tabs --children --include-ended`，按 `next_cursor` 查完直属子 agent。先按角色、任务依据和当前状态找适合复用的 agent，有需要再改模型参数。用 `can_receive` 核对[即时投递](messages.md#投递机制)能力和权限，提交结果以回执为准。只有找不到合适 agent 时才新建，新一批任务也可以沿用上一批的 agent。

`cleanup_review` 包含父 agent 发出的 `task_message_id` 和收到的 `result_message_id`，表示在近期可核对的派工记录中已有结果且无待回传任务。也会提示仍显示在项目中的已结束的 agent。用 `read-message` 核对结果；需要确认是否仍在做其他工作时用 `read-tab`。核查后按用途处理：

- **沿用。** 按[资源分配](allocation.md#资源分配)核对匹配的 agent 的设置后派工，它是本次目标，无须另行列为保留。
- **关闭。** 已验收、无后续工作且具备权限时，用默认的 `delete-tab` 关闭并保留历史。
- **保留。** 仍需待命、承担其他职责，或状态有待核实的 agent 继续保留。在本次派工或创建 JSON 的 `retain_child_tab_ids` 中填写已核查且需保留的 ID。

创建 agent 或通过 `intent: "task"` 直接派工前，服务端会重查。若还有候选未处理，返回 HTTP 409，`code: "child_cleanup_required"`、`state: "not_started"` 和 `cleanup_candidates`。本次尚未创建 agent、投递消息或登记批次任务。候选项包含与列表一致的 `state` 和 `session_status`。按响应逐个核对，处理完可使用原 `request_id` 重新提交。若 `more_cleanup_candidates` 为真，按原列表分页继续核查。同批已分配的 agent 留到本批收尾时处理。

继续任务用 [消息投递](messages.md)，需要创建、停止或关闭时见[生命周期](lifecycle.md)。

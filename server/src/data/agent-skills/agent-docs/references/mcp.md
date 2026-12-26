# 平台 MCP 工具

受管 agent 自动连接平台 MCP。从运行时工具表按动作和参数直接调用。工具使用 agent 身份，服务端按实际操作复核用户、项目和目标权限。以下示例把 `agents.list` 写作工具名 `agents` 加参数 `{"action":"list"}`。工具或动作不可用时按 [agent-docs](../SKILL.md) 使用对应备用命令或查找其他已发布的 API。

网页平台 AI 和绑定的外部消息渠道共用这些工具名与动作。渠道用 `agents.whoami` 确认当前消息对话，`history` 默认回查该对话。需要活动 agent 上下文时先用 `agents.list`，然后在请求中显式带上该用户自己的 `context_tab_id`。例如 `{"action":"inbox","context_tab_id":"目标agentID"}`。核对写回执时沿用同一个 `context_tab_id` 和原始 `request_id`。受管 agent 的 MCP 和备用命令自动使用所在 agent 身份。

## 按需加载工具

新加载的受管会话可直接发现 `feedback`。Codex 已加载的线程可能沿用原生 MCP 连接的工具表。用当前可见的 `platform_api.invoke_tool` 调用反馈，照常完成任务。原线程冷恢复并建立新 MCP 连接时会重新发现工具。`history` 和 `scheduled_tasks` 的参数定义按需读取。已知参数可以直接调用。以下两行各是一次 `platform_api` 调用，第二行使用同一发布动作的参数。

```jsonl
{"action":"describe_tool","tool":"scheduled_tasks","tool_action":"runs"}
{"action":"invoke_tool","tool":"scheduled_tasks","arguments":{"action":"runs","task_id":"TASK_ID","view":"summary","limit":5}}
```

渠道需要 `context_tab_id` 时放在 `invoke_tool` 外层。反馈和归档同样可用，例如 `{"action":"invoke_tool","tool":"history","arguments":{"action":"search","query":"验收","limit":5}}`。 `describe_tool` 返回工具名、说明和参数定义。省略 `tool_action` 时读取整个工具。已加载旧工具声明的会话可继续使用原工具名。批量调用的每项仍直接使用工具名和其 `arguments`。

| 工具 | 主要动作 | 后续操作 |
|---|---|---|
| `agents` | `{"action":"list","project_name":"dolphindb_manager","include_latest":true}` 查项目进展。 | 用返回的 `tab_id` 调指定动作。`state` 是当前执行状态，`session_status` 是已保存的生命周期。 |
| `memory` | `{"action":"search","scope":"project"}` 查项目记忆。 | `read` 传结果的 `scope`，以及 `id`（作为 `item_id`）。 |
| `skill` | `{"action":"list"}` 查可用 Skill。 | `read` 传结果中的 `source` 和 `id`（作为 `skill_id`），以及 `file:"SKILL.md"`。预览为 `null` 时按回执[下载原文件](knowledge-use.md#下载-skill-资源)。 |
| `platform_api` | 已知允许通用调用的接口可直接调用。读取只传路径和查询参数，如 `{"action":"call","endpoint_id":"GET /api/settings"}`。未知接口用 `search`，传 `query_text`。 | `describe` 传选中的 `endpoint_id`。按 `transport` 调用；`query` 是 `call` 的 HTTP 查询参数。 |
| `feedback` | `record` 用 `happened`、`impact`、`evidence` 登记线索，用完整 `entry`、原 `record_id` 和 `base_revision` 补充本人记录。 | 用户要求或定时任务触发时用 `list/read` 整理，按授权用 `delete` 清理已处理的记录。[记录与整理](agent-feedback.md) |
| `history` | `{"action":"search","limit":5}` 查当前 agent 最近归档。 | `read` 传返回的 `id`（作为 `message_id`）。 |
| `projects` | `{"action":"list","query":"示例项目"}` 按名称查项目。 | `read` 传结果的 `id` 作为 `project_id`。用 `next_offset` 翻页。 |
| `scheduled_tasks` | `{"action":"list"}` 查有权访问的定时任务。 | `runs` 传 `task_id` 和 `view:"summary"`。用 `tasks[].id` 作为 `task_id`，取 `runs[].id` 作为 `run_id` 查详情。[创建和修改](scheduled-tasks.md) |

查项目、记忆、归档和定时任务的概览时可省略 `query`。`platform_api.search` 需要 `query_text`。专用列表的 limit、offset 传数值，通用调用的 query 值传字符串。有 `next_before` 或 `next_offset` 时按原条件续查，即使本页无匹配。结果中的 `body_search_limited` 或 `archive_state` 表示覆盖范围受限或归档仍在处理。参数错误、权限错误和连接故障均有单独的返回。

`agents.list` 的 `project_id` 和 `project_name` 只能选一个。读 Skill 文件用 `source` 和 `skill_id`，不能和已发布条目的 `item_id`、`scope`、`revision`、`history` 混用。个人条目授权须指定个人来源与对应 ID。通用 GET 不传 body 和 request_id，写入必传 request_id。

工具按 `action` 校验当前动作使用的字段。缺失、类型错误或传入其他动作的字段时按 `fields` 修正。嵌套字段用点号表示，例如 `execution.model_id`。

分页保留原筛选。仅在回执给出非空游标时继续，空页也要检查游标。

| 动作 | 下一次请求 | 结束标志 |
|---|---|---|
| `agents.list`、`agents.inbox` | `next_cursor` → `cursor` | null |
| `history.search`、`feedback.list` | `next_before` → `before` | null |
| `history.read`、`projects.list`、`scheduled_tasks.list` | `next_offset` → `offset` | null |
| `memory.search`、`skill.search` | `next_offset` → `offset` | 字段省略 |
| `scheduled_tasks.runs`、`GET /api/tasks` | `next_before` → `before` | 字段省略 |

## 回执与恢复

需要 `request_id` 时使用 1 至 100 个英文字母、数字、下划线或连字符。重试同一请求时沿用原 ID 和参数。

| 结果待核对的动作 | 如何恢复 |
|---|---|
| agent 写入、定时任务或 `platform_api.call` 写入 | 查 `agents.operation` 或 `scheduled_tasks.operation`，传原 `request_id`。渠道调用沿用同一个 `context_tab_id`。核对业务状态后再决定下一步。 |
| 记忆、Skill 或反馈写入 | 沿用原参数。三项反馈原先省略 `request_id` 时继续省略。按反馈 ID 更新时沿用原 ID 和版本。 |
| 失败经验删除 | 用原 `record_id` 和 `base_revision` 重试，再用 `list` 核对指定记录。 |
| `memory` 或 `skill` 授权变更 | 用 `access` 查看当前授权名单。 |
| QQ、企微中途回复 | 用 `agents.channel_notices` 的 message_id 调 `agents.channel_update`，附独立 request_id 和 text。见[派工直发](messages.md#中途回复与派工)。 |
| 企微通知续接 | 用 `agents.channel_notices` 核对原消息与路由 ID。 |
| 批量请求 | 逐项按对应动作核对回执或目标状态。 |

## 核对已有交付

已知源 agent 或历史详情页 ID 时直接读取。有进展摘要但缺原始依据时用 `agents.read` 定位目标，再以 `platform_api.call` 调用 `GET /api/sessions/:id/conversation`。在 `path_params.id` 传目标 agent ID 或可访问的历史会话记录 ID。核对 `native_id`、原需求和对应轮次的最终消息。当前 agent 自己的归档可用 `history.search` 和 `history.read`。

从原消息取得附件引用或当时交付的文件链接。项目文件先用 `GET /api/files/stat` 核实 `path` 和 `project_id`，再按 `GET /api/files/preview` 的 HTTP 传输入口预览或下载。用文件大小、页数或完整性核对实际交付。`404`、`403`、归档待处理或找不到文件时记录具体缺项，按已有授权继续查证。

例如派工回执提示「原模型当前不可用」，但目标只是验收此前已发布的 PDF。用原历史会话读到需求和最终交付消息，再从同一个授权项目打开 PDF 并核对版本和页数。历史读取独立于当前模型。原结论或附件确有缺口且任务要求补做时才核对执行权限和模型并派工。提交结果未知时先查原回执。

## history

`search` 查当前 agent 归档的用户消息、进展和最终答复。可选 `query` 或 `regex`，以及时间 `from`／`to` 和条目号范围。向前翻页传 `next_before` 的值作为 `before`。`read` 接受 `message_id` 和可选 `offset`，读到 `next_offset` 时用它继续读取同一条消息。归档消息用作参考。

## 相关流程

- [查询进展与派工前核查](tabs.md) · [创建、停止和关闭](lifecycle.md) · [轮后投递和回传](messages.md)
- [渠道与通知](channels.md) · [查知识与授权](knowledge-use.md) · [写入知识](knowledge-write.md) · [协作命令](cli.md)

## 批量并行调用

调用 `platform_api` 的 `action:"batch"`。每个 `calls` 元素包含工具名 `tool`、该工具参数 `arguments` 和可选的 `sequence`。每次调用最多 32 项，最多并行 8 项。相同 agent、定时任务或 `sequence` 的操作按输入顺序执行。如果后一步需要前一步返回的 ID 或状态等结果后再提交下一批。渠道批量调用需要源 agent 时在批量请求外层指定一个 `context_tab_id`。

允许使用所列的任一工具。拼错工具名或提交嵌套批量时该项返回 `rejected`，其他项继续执行。每项结果保留 `index` 和可用的 `request_id`。`status:"returned"` 表示接口返回，有操作回执的写入查看 `result.result.status`，缩略后可用的业务状态在 `result.status`；`rejected` 表示该调用被拒绝；`unknown` 表示需要核对。`truncated:true` 表示载荷已缩略，读取操作可单独再查，写入按上表核对。批量 `agents.controls` 缩略时保留可用的 `loaded` 和 `execution.service_tier`。要核对模型、支持的档位或待生效设置单独调用 `agents.controls`，传该项的 `tab_id`。若返回 `result.state:"not_started"` 和 `result.code:"child_cleanup_required"` 该次派工尚未提交。单独调用以读取完整的候选列表。

32 项是单次调用数量上限。完整 result 合计最多 10,500 字节，外层回执和缩略信息另计，先容纳较小结果，回执按输入顺序排列。被截短的 `describe` 可用 `result.endpoint_id` 单独读取。读取反馈、Skill 或历史的完整正文时可从每批 4 条开始，按正文体积调整。逐项查看 `truncated`。遇到 `truncated:true` 时只对读取操作用原参数单独查询，再核对对象 ID、归属或作用域、可用的 `revision` 或 `version` 以及完整正文。写入先查原操作回执或目标状态，不能因缩略重发。

批量换号先并行读取各页环境，筛选 `current` 与目标不同且 `can_switch` 的项，将每页返回的 `native_id` 填进下面的请求。示例保留原模型与推理强度。

```json
{"action":"batch","calls":[
  {"tool":"agents","arguments":{"action":"switch_environment","tab_id":"tab-a","request_id":"switch-a","environment_id":"account:target-id","expected_native_id":"native-a"}},
  {"tool":"agents","arguments":{"action":"switch_environment","tab_id":"tab-b","request_id":"switch-b","environment_id":"account:target-id","expected_native_id":"native-b"}}
]}
```

使用备用客户端时将同一 `calls` 对象（移除外层 `action`）传给 `python3 scripts/platform_api.py call-batch`。它用当前普通 agent 凭据调用 `POST /api/agent-docs/invoke-batch`。

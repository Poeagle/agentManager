# 平台 MCP 工具

受管 agent 自动连接平台 MCP。从运行时工具表按动作和参数直接调用。工具使用 agent 身份，服务端按实际操作复核用户、项目和目标权限。以下示例把 `agents.list` 写作工具名 `agents` 加参数 `{"action":"list"}`。工具或动作不可用时按 [agent-docs](../SKILL.md) 使用对应备用命令或查找其他已发布的 API。

网页和渠道 superAgent 使用各自原生会话的 MCP。`agents.whoami` 核对当前身份。先用 `history.find` 查本 agent，用户指定或任务需要跨项目时用 `history.global` 查本人 agent，旧网页记录见[渠道历史](channels.md)。

通过 `platform.settings` 读取公开平台设置。有设置写权限时，用 `platform.update_settings` 的 `body.settings` 只提交要修改的键和字符串值。未支持的键会被忽略，按返回的 `settings` 核对结果。`app_font_family` 和 `app_font_size` 仅供旧客户端兼容。当前界面字体和字号由用户在本浏览器的外观设置中按账号选择，写入或读回旧值无法确认界面生效。

## 按需加载工具

`tools/list` 提供动作、参数类型和关键提示。已知参数直接调用。需要了解组合限制或写法时，按动作查用法。例如向 `platform_api` 查询保存项目记忆的参数。

```json
{"action":"describe_tool","tool":"memory","tool_action":"add","select":["example","via"]}
```

需要这项操作的完整参数和约束时，省略 `select`。

```json
{"action":"describe_tool","tool":"memory","tool_action":"add"}
```

只缺某个字段的格式时，可传 `"select":["inputSchema.properties.item_id"]`。一次查询即可，不需要先列工具。需要在客户端预先校验整个工具时，用 `{"action":"describe_tool","tool":"memory"}` 读取包含 `dependencies` 的完整定义。服务端始终校验动作、参数和权限。

`inputSchema.required` 列出必填字段，`properties` 给出类型和格式，组合条件见 `allOf`。`example` 是目标工具的参数示例，替换其中的值再用。按 `via` 调用，`direct` 直接传给目标工具，`platform_api.invoke_tool` 则放入 `arguments`。备用命令为 `python3 scripts/platform_api.py describe-tool memory add`，省略 `add` 可查整个工具。

参数错误时，按 `fields` 和 `usage.hints` 修正原参数，对照 `usage.example` 补缺。未知动作查 `usage.actions`。保留用户原意和真实目标，不照抄示例 ID。权限拒绝、写入结果未知时按[回执与恢复](#回执与恢复)处理。

`feedback` 直接调用。仅 `history` 和 `scheduled_tasks` 通过 `invoke_tool` 调用。以下两行各是一次 `platform_api` 调用，第二行使用同一发布动作的参数。

```jsonl
{"action":"describe_tool","tool":"scheduled_tasks","tool_action":"runs"}
{"action":"invoke_tool","tool":"scheduled_tasks","arguments":{"action":"runs","task_id":"TASK_ID","view":"summary","limit":5}}
```

查询归档用 `{"action":"invoke_tool","tool":"history","arguments":{"action":"search","query":"验收","limit":5}}`。 `describe_tool` 返回工具名、说明和参数定义。省略 `tool_action` 时读取整个工具。批内示例见[批量并行调用](#批量并行调用)。

| 工具 | 主要动作 | 后续操作 |
|---|---|---|
| `projects` | `{"action":"running"}` | 跨项目查实时执行状态，按 next_cursor 翻页 |
| `agents` | `{"action":"list","project_name":"dolphindb_manager","include_latest":true}` 查项目进展。 | 用返回的 `tab_id` 调指定动作。`state` 是当前执行状态，`session_status` 是已保存的生命周期。 |
| `memory` | `{"action":"search","scope":"project"}` 查项目记忆，`memory.use` 和 `skill.use` 记录使用效果。 | `read` 传结果的 `scope`，以及 `id`（作为 `item_id`）。 |
| `skill` | `{"action":"list"}` 查可用 Skill。 | `read` 传结果中的 `source` 和 `id`（作为 `skill_id`），以及 `file:"SKILL.md"`。预览为 `null` 时按回执[下载原文件](knowledge-use.md#下载-skill-资源)。 |
| `platform_api` | 已知允许通用调用的接口可直接调用。例如 `{"action":"call","resource":"project_task","operation":"list","query":{"limit":5}}`。未知接口用 [discover](api.md) 传资源和动作。 | `describe` 传选中的 `endpoint_id`。按 `transport` 调用；`query` 是 `call` 的 HTTP 查询参数。 |
| `feedback` | `record` 用 `happened`、`impact`、`evidence` 登记线索，`verify` 传 `record_id`、`base_revision` 和 `review` 复验本人记录。 | 用户要求或定时任务触发时用 `list/read` 整理，按授权用 `delete` 清理已处理的记录。[记录与整理](agent-feedback.md) |
| `history` | `{"action":"search","limit":5}` 查当前 agent 最近归档。跨项目用 `global` 加 `query`，见[回查](memory.md)。 | `read` 传返回的 `id`（作为 `message_id`）。 |
| `projects` | `{"action":"list","query":"示例项目"}` 按名称查项目。 | `read` 传结果的 `id` 作为 `project_id`。用 `next_offset` 翻页。 |
| `scheduled_tasks` | `{"action":"list"}` 查有权访问的定时任务，`follow_up` 延时复查。 | `runs` 传 `task_id` 和 `view:"summary"`。用 `tasks[].id` 作为 `task_id`，取 `runs[].id` 作为 `run_id` 查详情。[创建和修改](scheduled-tasks.md) |

查项目、记忆、归档和定时任务的概览时可省略 `query`。`platform_api.search` 需要 `query_text`。专用列表的 limit、offset 传数值，通用调用的 query 可传字符串、数值或布尔值。有 `next_before` 或 `next_offset` 时按原条件续查，即使本页无匹配。结果中的 `body_search_limited` 或 `archive_state` 表示覆盖范围受限或归档仍在处理。参数错误、权限错误和连接故障均有单独的返回。

`agents.list` 的 `project_id` 和 `project_name` 只能选一个。读 Skill 文件用 `source` 和 `skill_id`，不能和已发布条目的 `item_id`、`scope`、`revision`、`history` 混用。个人条目授权须指定个人来源与对应 ID。通用 GET 不传 body 和 request_id，写入必传 request_id。

工具按 `action` 校验当前动作使用的字段。缺失、类型错误或传入其他动作的字段时按 `fields` 修正。嵌套字段用点号表示，例如 `execution.model_id`。

分页保留原筛选。仅在回执给出非空游标时继续，空页也要检查游标。

| 动作 | 下一次请求 | 结束标志 |
|---|---|---|
| `projects.running`、`agents.list`、`agents.inbox` | `next_cursor` → `cursor` | null |
| `history.find`、`history.global` | `next_cursor` → `cursor`，另按 `more` 逐项续查 | `complete=true` |
| `history.search`、`feedback.list` | `next_before` → `before` | null |
| `history.read`、`projects.list`、`scheduled_tasks.list` | `next_offset` → `offset` | null |
| `memory.search`、`skill.search` | `next_offset` → `offset` | 字段省略 |
| `scheduled_tasks.runs`、`GET /api/tasks` | `next_before` → `before` | 字段省略 |

## 回执与恢复

需要 `request_id` 时使用 1 至 100 个英文字母、数字、下划线或连字符。重试同一请求时沿用原 ID 和参数。

| 结果待核对的动作 | 如何恢复 |
|---|---|
| agent 写入、定时任务或 `platform_api.call` 写入 | 查 `agents.operation` 或 `scheduled_tasks.operation`，传原 `request_id`。核对业务状态后再决定下一步。 |
| 记忆、Skill 或反馈写入 | 沿用原参数。三项反馈原先省略 `request_id` 时继续省略。按反馈 ID 更新时沿用原 ID 和版本。 |
| 失败经验删除 | 用原 `record_id` 和 `base_revision` 重试，再用 `list` 核对指定记录。 |
| `memory` 或 `skill` 授权变更 | 用 `access` 查看当前授权名单。 |
| 指定 QQ、企微聊天发信 | [查询授权和投递](channels.md#渠道发信与回执) 用 `agents.channel_targets` 和 `agents.channel_send` |
| QQ、企微中途回复 | 用 `agents.channel_notices` 的 message_id 调 `agents.channel_update`，附独立 request_id 和 text。见[派工直发](messages.md#中途回复与派工)。 |
| 企微通知续接 | 用 `agents.channel_notices` 核对原消息与路由 ID。 |
| 批量请求 | 逐项按对应动作核对回执或目标状态。 |

## 核对已有交付

先用 `history.find` 查本 agent，`history.file` 读关联文件，`history.search` 和 `history.read` 核对归档。用户指定或确需跨 agent 时用 `history.global` 查找线索，`history.context` 查看上下文，`history.artifacts` 列目录，`history.artifact` 分块读取制品。

从原消息取得附件引用或当时交付的文件链接。项目文件先用 `GET /api/files/stat` 核实 `path` 和 `project_id`，再按 `GET /api/files/preview` 的 HTTP 传输入口预览或下载。用文件大小、页数或完整性核对实际交付。`404`、`403`、归档待处理或找不到文件时记录具体缺项，按已有授权继续查证。

例如派工回执提示「原模型当前不可用」，但目标只是验收此前已发布的 PDF。按已收到的交付链接在授权项目中打开 PDF 并核对版本和页数。历史读取独立于当前模型。原结论或附件确有缺口且任务要求补做时才核对执行权限和模型并派工。提交结果未知时先查原回执。

## history

`search` 查当前 agent 归档的用户消息、进展和最终答复。`search` 和 `read` 都可用 `tab_id` 指定本人其他 agent。可选 `query` 或 `regex`，以及时间 `from`／`to` 和条目号范围。向前翻页传 `next_before` 的值作为 `before`。`read` 接受 `message_id` 和可选 `offset`，读到 `next_offset` 时用它继续读取同一条消息。归档消息用作参考。

## 相关流程

- [查询进展与按需复用](tabs.md) · [创建、停止和关闭](lifecycle.md) · [即时投递和回传](messages.md)
- [渠道与通知](channels.md) · [查知识与授权](knowledge-use.md) · [写入知识](knowledge-write.md) · [协作命令](cli.md)

## 按需取字段

先选能直接回答问题的动作。读取时可以用 `select` 取 1–16 个结果路径，最多 6 层。数组按原顺序逐行取值。只看项目名时给 `projects` 传以下参数。

```json
{"action":"list","limit":5,"select":["projects.name"]}
```

`platform_api.call` 只允许对 GET 使用 `select`，从 `data` 内部写路径，例如 `tasks.title`。定时任务和归档把 `select` 放在原工具的 `arguments` 中。保留分页游标和运行概览计数。空数组表示该页没有记录，部分行可缺少字段。路径没有匹配时检查字段名，不把错误当空列表。写入和操作回执保留完整结果。

只取标识时，服务端可跳过未请求的运行状态、CLI 或文件差异检查。例如给 `agents` 传 `{"action":"list","select":["tabs.tab_id"]}`。要查实时状态，同时取 `tabs.state`。只取 `codex_account.read` 的 `details.id` 不能判断连接是否可用。核对账号占用用以下调用，只有 `verified` 为真且 `busy` 为假时才能确认空闲。

```json
{"action":"call","resource":"codex_account","operation":"usage","path_params":{"id":"ACCOUNT_ID"},"select":["tabs.id","busy","verified"]}
```

## 批量并行调用

同一问题有专用汇总时直接调用。例如查哪些项目在跑，用 `projects.running`，无需展开项目列表。给多个 agent 发相同内容用 `agents.send` 的 `target_tab_ids`。需要等多个 agent 的结果一起验收，使用[协作批次](batches.md)。

多个独立操作可用 `platform_api.batch`。例如用户同时问哪些项目在跑、有哪些定时任务，按下面的方式查运行状态和第一页任务。批内直接写原工具名，包含 `scheduled_tasks` 和 `history`。嵌套 `batch` 或 `invoke_tool` 会被拒绝。

```json
{"action":"batch","calls":[
  {"tool":"projects","arguments":{"action":"running"}},
  {"tool":"scheduled_tasks","arguments":{"action":"list","limit":5}}
]}
```

分别检查 `results[0].result.next_cursor` 和 `results[1].result.next_offset`，只按需续查未完的项。通用 JSON 调用在批内用 `tool:"platform_api"`，`arguments` 直接填[资源和动作](api.md#查找和调用平台-api)的调用参数。

每批最多 32 项，服务端为批量调用共享 8 个并发位。同批中按已识别的 agent 或定时任务 ID 串行处理。路径、文件名或正文里的目标未必自动识别，需保序的项设置相同的 `sequence`。顺序执行也会在前项失败后继续，不能保证事务回滚。依赖上一项成功、返回的 ID 或版本时，先核对结果再提交下一项。

拼错工具名时该项返回 `rejected`，其他项继续执行。每项结果保留 `index` 和可用的 `request_id`。`status:"returned"` 表示接口返回，有操作回执的写入查看 `result.result.status`，缩略后可用的业务状态在 `result.status`；`rejected` 表示该调用被拒绝；`unknown` 表示需要核对。`truncated:true` 表示载荷已缩略，读取操作可单独再查，写入按上表核对。批量 `agents.controls` 缩略时保留可用的 `loaded` 和 `execution.service_tier`。要核对模型、支持的档位或待生效设置单独调用 `agents.controls`，传该项的 `tab_id`。

32 项是单次调用数量上限。完整 result 合计最多 10,500 字节，外层回执和缩略信息另计，先容纳较小结果，回执按输入顺序排列。被截短的 `describe` 可用 `result.endpoint_id` 单独读取。读取反馈、Skill 或历史的完整正文时可从每批 4 条开始，按正文体积调整。逐项查看 `truncated`。遇到 `truncated:true` 时只对读取操作用原参数单独查询，再核对对象 ID、归属或作用域、可用的 `revision` 或 `version` 以及完整正文。写入先查原操作回执或目标状态，不能因缩略重发。

批量换号先并行读取各页环境，筛选 `current` 与目标不同且 `can_switch` 的项，将每页返回的 `native_id` 填进下面的请求。示例保留原模型与推理强度。

```json
{"action":"batch","calls":[
  {"tool":"agents","arguments":{"action":"switch_environment","tab_id":"tab-a","request_id":"switch-a","environment_id":"account:target-id","expected_native_id":"native-a"}},
  {"tool":"agents","arguments":{"action":"switch_environment","tab_id":"tab-b","request_id":"switch-b","environment_id":"account:target-id","expected_native_id":"native-b"}}
]}
```

使用备用客户端时将同一 `calls` 对象（移除外层 `action`）传给 `python3 scripts/platform_api.py call-batch`。它用当前普通 agent 凭据调用 `POST /api/agent-docs/invoke-batch`。

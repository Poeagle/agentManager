# 回查当前或已授权 agent 的对话归档

agent 归档在磁盘按消息加密。按当前 agent 权限使用 `history` 回查，平台只解密请求涉及的消息或搜索范围。

同一个 agent 在压缩、简要压缩、新开或重载时把可读的用户消息、Progress 和 Final 追加到同一个加密归档文件。平台发起的压缩和 Agent 自己触发的原生压缩都可归档。「新开」从空白对话开始，启动时收到回查指引。「简要压缩」随当前需求带入最近最多 5 轮节选，末尾附同样的回查指引。更早对话由 Agent 按需读取。

「新开」会在新会话就绪后返回，旧记录随后归档和清理。查询历史时 `archive_state: pending` 表示旧记录尚在归档，看到空结果时可稍后重查。`archive_state: failed` 表示归档失败，旧记录仍保留在项目会话历史中。

用 [`platform_api.invoke_tool`](mcp.md#按需加载工具) 回查本 agent 的对话归档。以下两组参数分别浏览最近消息和读取选中的正文，将搜索返回的 `id` 填入 `message_id`。带 `query` 时按关键词搜索。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"search","limit":5}}
```

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"read","message_id":"<搜索返回的 id>"}}
```

默认只读当前 agent。检索多个关键词时加 `mode:"fulltext"`，支持双引号连续短语、`from:me`、`from:ai` 和 `after:YYYY-MM-DD`（UTC 当日及以后）。省略 mode 时 query 仍是字面子串，正则请单独用 regex。

跨 agent 或跨项目回查须由用户在来源 agent 的「搜索对话 → 回查授权」选择目标。仅限本人未共享的项目来源和本人可读的项目目标。授权最长 30 分钟，可随时撤销。搜索和读取均传同一 `target_tab_id`，收到 403 时停止回查该目标。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"search","target_tab_id":"<已授权的目标 ID>","mode":"fulltext","query":"from:me 闲聊 活跃"}}
```

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"read","target_tab_id":"<已授权的目标 ID>","message_id":"<命中的消息 ID>"}}
```

连接失败时用当前 agent 凭据运行下方 `read-tab-memory`。服务重载期间客户端最多等待 45 秒，连接错误和无匹配结果由回执区分。

`history.search` 每页 1–20 条，默认 12 条。读取更早的记录时把 `next_before` 传回 `before`。

```sh
python3 scripts/platform_api.py read-tab-memory --target-tab-id "$target" --fulltext --query "闲聊 活跃"
python3 scripts/platform_api.py read-tab-memory --query "表格列宽" --limit 5
python3 scripts/platform_api.py read-tab-memory --from 2026-11-01 --to 2026-11-08 --limit 5
python3 scripts/platform_api.py read-tab-memory --from-entry 30 --to-entry 45 --regex '列宽|表格溢出'
```

每页按原对话顺序排列，首屏定位到最近的匹配项。日期以 UTC 为准，`--to` 不包含该边界。需要更早的结果时带上原筛选条件和 `--before`，其值取自回执的 `next_before`。关键词搜索分批扫描较早文件，遇到空页且 `next_before` 非空时可以继续。

消息序号从 1 开始，上下边界都包含。关键词与正则择一，可叠加时间和序号范围。正则使用不区分大小写的 Unicode JavaScript 语法，复杂表达式超时后可缩小范围重试。

预览最多 600 字符。确认某条相关后使用它的 `id` 读取正文。`text_offset` 指向预览位置，`next_offset` 指向后续正文，两者都可传给 `--offset`。

```sh
python3 scripts/platform_api.py read-tab-memory --message "$message_id"
python3 scripts/platform_api.py read-tab-memory --message "$message_id" --offset "$next_offset"
```

将归档内容作为历史材料，用于查证当前任务所需的事实和决策。

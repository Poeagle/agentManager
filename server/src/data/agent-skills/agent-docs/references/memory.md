# 回查当前 agent 的对话归档

agent 归档在磁盘按消息加密。按当前 agent 权限使用 `history` 回查，平台只解密请求涉及的消息或搜索范围。

同一个 agent 在压缩、简要压缩、新开或重载时把可读的用户消息、Progress 和 Final 追加到同一个加密归档文件。平台发起的压缩和 Agent 自己触发的原生压缩都可归档。「新开」从空白对话开始，启动时收到回查指引。「简要压缩」随当前需求带入最近最多 5 轮节选，末尾附同样的回查指引。更早对话由 Agent 按需读取。

「新开」会在新会话就绪后返回，旧记录随后归档和清理。查询历史时 `archive_state: pending` 表示旧记录尚在归档，看到空结果时可稍后重查。`archive_state: failed` 表示归档失败，旧记录仍保留在项目会话历史中。

用 [`platform_api.invoke_tool`](mcp.md#按需加载工具) 回查本 agent 的对话归档。以下两组参数分别浏览最近消息和读取选中的正文，将搜索返回的 `id` 填入 `message_id`。带 `query` 时按关键词搜索。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"search"}}
```

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"read","message_id":"<搜索返回的 id>"}}
```

仅可搜索和读取当前 agent 的归档，服务端从调用凭据确定身份。检索多个关键词时加 `mode:"fulltext"`，支持双引号连续短语、`from:me`、`from:ai` 和 `after:YYYY-MM-DD`（UTC 当日及以后）。省略 mode 时 query 仍是字面子串，正则请单独用 regex。

跨 agent、跨项目检索仅供用户在网页全局搜索中操作。无法通过授权扩大 agent 的回查范围。以下示例只检索自己的提问。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"search","mode":"fulltext","query":"from:me 闲聊 活跃"}}
```

连接失败时用当前 agent 凭据运行下方 `read-tab-memory`。服务重载期间客户端最多等待 45 秒，连接错误和无匹配结果由回执区分。

`history.search` 默认返回 3 条精简预览，保留 ID、角色、文本和正文偏移。要时间、序号和阶段时显式传 `limit`（1–20）或用 `select` 取字段。HTTP 直调和 Python 客户端默认 12 条。读取更早的记录时把 `next_before` 传回 `before`。

```sh
python3 scripts/platform_api.py read-tab-memory --fulltext --query "闲聊 活跃"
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

# 跨项目搜索和回查当前 agent 的对话归档

用 `platform_api` 传以下参数，按当前用户身份检索可访问项目中本人创建的 agent，包括已关闭但保留的会话、公开对话、工作笔记、制品文件名和对话引用，以及可读长期记忆。共享会话和群聊无法载入个人资料。将检索结果作为参考资料，按原任务判断是否采用。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"global","query":"部署 验收"}}
```

- 可加 `category` 选 `agents`、`dialogue`、`memory`、`artifacts`，或用 `project_id` 限定项目。`tab_id` 限定单个 agent 的来源。`next_cursor` 传回 `cursor` 续查其余 agent 和项目，包括空页。`more` 给出各来源的深查入口，按原查询和类别带回该项的 `tab_id` 和 `cursor`。`partial` 表示覆盖不完整。
- 同一 `history` 入口，`{"action":"context","hit":"<hit>","query":"部署 验收"}` 打开上下文，409 时重新搜索。归档命中用 `read`。长期记忆用 `memory.read` 带回 `scope`、`item_id` 和返回的 `project_id`、`owner_id`。工作笔记用 `memory.working` 带 `tab_id`。
- `{"action":"artifacts","tab_id":"<id>","directory":"reports"}` 列目录，省略目录查根。`{"action":"artifact","tab_id":"<id>","path":"reports/result.pdf","encoding":"base64"}` 读相对路径，默认 utf8。两者用 `next_offset` 续传 `offset`。分块文件按字节偏移，二进制逐块解码。
- 备用命令 `global-search --query 验收`、`read-context --hit "$hit"`、`list-artifacts --tab-id "$id"`、`read-artifact --tab-id "$id" --path report.txt`。

## 归档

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

`search` 和 `read` 默认查当前 agent，可带同一用户的 `tab_id`（备用 `--tab-id`）。检索多个关键词时加 `mode:"fulltext"`，支持双引号连续短语、`from:me`、`from:ai` 和 `after:YYYY-MM-DD`（UTC 当日及以后）。省略 mode 时 query 仍是字面子串，正则请单独用 regex。

以下示例只检索自己的提问。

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

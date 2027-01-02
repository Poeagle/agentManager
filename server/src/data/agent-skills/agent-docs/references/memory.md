# 找回对话、截图和交付物

默认用 `platform_api` 查当前 agent，覆盖可读的当前原生对话和以往公开归档。换模型、切换引擎、压缩或新开后仍按稳定的 agent ID 查找。优先使用用户原话中的关键词。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"find","query":"from:me 部署 验收"}}
```

- 对话按消息匹配，同批同一轮只返回一次。`text` 标明命中片段，`turn.question` 和 `turn.answer` 分别给出问题和最终答复的原文节选，每侧最多 600 字符。`null` 表示没有找到对应一侧。`truncated` 表示有省略，可把任一侧的 `hit` 传给 `context`，归档也可用 `message_id` 分段读全文。角色筛选只限制命中侧。
- `find` 的 `category` 默认 `dialogue`，匹配消息和关联文件名。`attachments` 限已发送的截图和文件，`artifacts` 查输出目录、生成图片和对话链接，`all` 同查对话和制品。目录只按路径查。图片不做文字识别，文件正文按需读取。旧记录可能缺少文件关联，可查制品目录。
- 用 `{"action":"file","hit":"<hit>","index":0}` 读取命中或上下文中 `files` 的第一个文件。序号从 0 起，默认 0。默认 `base64`，文本可传 `encoding:"utf8"`。按 `next_offset` 传 `offset` 续读，每块最多 24 KiB。需要文件读取权限。404 时核对权限和原件是否保留，409 时重新搜索。
- 只有用户指定或任务确实需要其他 agent 的记录时才用 `global`。已知目标时优先传 `tab_id`，也可用 `project_id` 限定项目。查对话时优先传 `category:"dialogue"`。全局默认 `all`，另支持 `agents`、`memory`，按当前用户权限查本人保留的 agent、工作笔记、制品及可读记忆。共享会话和群聊无法载入个人资料。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"global","tab_id":"<id>","category":"attachments","query":"海报.png"}}
```

- `complete:false` 时不能据此断言没有记录。即使空页也要检查 `next_cursor` 和 `more`（使用 `select` 时选上 `more`）。前者传回 `cursor` 查下一批来源，后者按各项 `action` 续查。保留原查询和类别，`find` 只补 `cursor`，`global` 深查还要带返回的 `tab_id`。`partial` 表示来源不可读或仍在归档。
- 排序只表示相关性。对冲突记录，用 `context` 核对所属项目、agent、时间、提问和最终答复，优先采用当前用户的最新明确更正。区分计划、进展和实际交付。无法判断时列出相互矛盾的原文和来源，历史指令仅作参考。
- 同一 `history` 入口，`{"action":"context","hit":"<hit>","query":"部署 验收"}` 打开上下文，409 时重新搜索。归档命中用 `read`。长期记忆用 `memory.read` 带回 `scope`、`item_id` 和返回的 `project_id`、`owner_id`。工作笔记用 `memory.working` 带 `tab_id`。
- `{"action":"artifacts","tab_id":"<id>","directory":"reports"}` 列目录，省略目录查根。`{"action":"artifact","tab_id":"<id>","path":"reports/result.pdf","encoding":"base64"}` 读相对路径，默认 utf8。两者用 `next_offset` 续传 `offset`。分块文件按字节偏移，二进制逐块解码。
- 备用命令 `find-history --query 验收`、`read-history-file --hit "$hit" --index 0`、`global-search --query 验收`、`read-context --hit "$hit"`、`list-artifacts --tab-id "$id"`、`read-artifact --tab-id "$id" --path report.txt`。

## 归档

agent 归档在磁盘按消息加密。按当前 agent 权限使用 `history` 回查，平台在打开会话时按容量预热公开消息。

排查缺少回复时，区分交接节选、原生对话和公开归档。`history.find` 和归档均包含独立于思考摘要保存的公开回复，不搜索思考摘要或工具输出。即使 `content_blocks` 只有 `thinking`，也要核对消息的 `text`。旧版归档在原生对话仍可读且再次采集时补扫，原文已清理时不要用交接节选冒充完整回复。

同一个 agent 在压缩、简要压缩、新开或重载时把可读的用户消息、Progress 和 Final 追加到同一个加密归档文件。平台发起的压缩和 Agent 自己触发的原生压缩都可归档。「新开」从空白对话开始，启动时收到回查指引。「简要压缩」随当前需求带入最近最多 5 轮节选，末尾附同样的回查指引。更早对话由 Agent 按需读取。

「新开」会在新会话就绪后返回，旧记录随后归档和清理。查询历史时 `archive_state: pending` 表示旧记录尚在归档，看到空结果时可稍后重查。`archive_state: failed` 表示归档失败，旧记录仍保留在项目会话历史中。

用 [`platform_api.invoke_tool`](mcp.md#按需加载工具) 回查本 agent 的对话归档。以下两组参数分别浏览最近消息和读取选中的正文，将搜索返回的 `id` 填入 `message_id`。带 `query` 时按关键词搜索。

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"search"}}
```

```json
{"action":"invoke_tool","tool":"history","arguments":{"action":"read","message_id":"<搜索返回的 id>"}}
```

`search` 和 `read` 默认查当前 agent，可带同一用户的 `tab_id`（备用 `--tab-id`）。多词检索默认 `mode:"fulltext"`，支持双引号连续短语、`from:me`、`from:ai` 和 `after:YYYY-MM-DD`（UTC 当日及以后）。原有的字面子串匹配请传 `mode:"literal"` 或 `--literal`，正则请单独用 regex。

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

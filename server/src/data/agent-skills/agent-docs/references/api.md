# 平台 API 调用

优先使用专用工具。需要其他接口时，由 agent 判断用户授权的目标和动作，已知 JSON 操作和参数时直接用 `platform_api.call`，不熟悉时用 `platform_api.discover`。只传要执行的动作。比如“不要删除，只暂停后续定时任务”选 `scheduled_task` 和 `pause`。停止当前程序选 `stop`，需要运行 ID。

## 查找和调用平台 API

查看用户与会话监控需要监控读权限。先取概况，再把 `details` 换成要查看的会话 ID，多个用逗号分隔，每次最多 100 个。返回的用户、项目和会话范围不变，未采样的运行状态、最近输出和活动时间为空。省略参数会采样全部会话。

```json
{"action":"call","resource":"monitor","operation":"read","query":{"details":"none"},"select":["users.username","users.active_sessions","users.projects.sessions.id"]}
```

查询平台用户用 `user.list`。用户管理（`users`）或项目授权（`project_access`）任一具备读取权限即可满足角色要求，仍须通过功能权限和调用身份校验。

只需要前 5 条待办的 ID 和标题时，直接调用一次。

```json
{"action":"call","resource":"project_task","operation":"list","query":{"limit":5},"select":["tasks.id","tasks.title"]}
```

不确定参数时先查契约。例如暂停未来调度。

```json
{"action":"discover","resource":"scheduled_task","operation":"pause"}
```

1. 已知资源和动作时，一次取回 `endpoints[0]` 的完整契约。空数组表示当前身份或筛选下无匹配，不自动替换动作。只传 `resource` 时查看 `operations`。都省略时列出可见的 `resources`。默认返回最多 64 个资源名或 5 条接口，显式指定 limit 时可取 1–10 条，`next_offset` 非空时作为 `offset` 续查。
2. 仅 `invoke:true` 可用通用调用。按 `request` 中每个字段的 `in`、`type`、`required` 填入 `path_params`、`query` 或 `body`。`output.path` 指明结果位置，`output.fields` 是可能返回的顶层字段，缺少可选值时保留未知。用资源与动作调用时服务端自动应用 `call.body`，此时省略 body。仅用接口 ID 调用时自行传入该值。例如暂停为 `{"enabled":false}`，恢复为 `{"enabled":true}`。写入用独立的 `request_id`。核对 `result.status` 和目标状态，暂停后读回 `enabled`。
3. 例如查项目待办选 `project_task.list`，创建选 `project_task.create`。查看可用技能选 `skill.list`。资源未知时可以用 `search` 加 `query_text` 查关键词，默认只查 GET，其他方法显式传 `method`。搜索结果仅用于定位，再按目标动作查询。已知接口 ID 用 `describe`。

```sh
python3 scripts/platform_api.py discover-api
python3 scripts/platform_api.py discover-api scheduled_task
python3 scripts/platform_api.py discover-api scheduled_task pause
python3 scripts/platform_api.py search-api "项目待办"
```

- `describe-api "METHOD /api/path"` 使用 `GET /apis?endpoint_id=...`，读取单个条目的契约。使用搜索结果中的 `endpoint_id`，例如 `GET /api/agent-docs/scheduled-tasks/:id/runs`。
- 普通 JSON 接口返回 `transport: json` 和 `invoke: true`。优先用 MCP `platform_api.call`，也可用 `call-api`。文件、事件流以及敏感结果使用 [文件传输](files.md)，WebSocket 使用 [call-socket](socket.md)。
- `tab` 对应 Skill 的专用命令，`public` 只需访问公开地址。`user` 需要用户在浏览器中操作。`internal` 是运行时上报或协议处理入口。
- [Provider 协议、共享与授权](providers.md)包含 Grok 与 Gemini 订阅预览及本机代理边界。
- 渠道与受管 agent 共用 `platform_api.discover` 和 `call`。查平台版本用 `GET /api/version-check`，可传 `channel` 为 stable、beta 或 canary。返回 `unavailable` 时无法确认最新版本。`GET /api/update-command` 只读命令文本。服务重启限管理员在网页操作，网络地址提示仅供设置页。
- 遇到 HTTP 400 或工具 `status_code:400` 先读 `error`。提供 `fields` 时按字段修正，部分业务接口只给错误文字。403 表示权限不足，404 表示当前身份找不到接口或资源，不据此推断其他人的资源是否存在。

### 用当前 agent 身份调用

`call-api` 从标准输入接收 JSON 对象，不传 MCP 的 `action`。用 `resource` 和 `operation`，或单独用目录中的 `endpoint_id`，在 `path_params` 中填路径变量，`query` 接受字符串、数值和布尔值，正文放在 `body`。读取返回 `data`。写入须提供独立的 `request_id`，超时先用 `operation` 查原回执，再核对目标。回执的 `responded` 表示接口已响应，按 `data` 的业务字段确认执行或排队状态。业务拒绝时读取 `result.status_code` 和 `result.error`，不能假定有 fields。以下命令读取项目详情。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"resource":"project","operation":"read","path_params":{"id":"项目 ID"}}
JSON
```

读取授权项目里的大日志时，用对话链接的原文件行号作为 `line`。超过 5 MiB 的文本每侧最多返回 1,000 行，内容也受长度限制。响应中的 `lineWindow.firstLine`、`lastLine` 和 `targetLine` 都从 1 开始，长行以省略号标出截断位置。超出文件行数返回 416。省略 `line` 请求超过 5 MiB 的全文时返回 413。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/files/read","query":{"project_id":"项目 ID","path":"/授权项目/server.log","line":"1500"}}
JSON
```

## 回执与重试边界

在工具调用详情中[加载完整命令](socket.md#查看长命令)仅供网页使用。

对话实时流 `WS /api/sessions/:id/conversation/stream?protocol=2`（浏览器读取）可在 `snapshot` 或 `patch.state` 中返回 `native_retry`。由 `message_id` 找到当前重试提示，`started_at` 是平台收到本次提示的时间，`null` 表示本次等待已结束。Codex 会按上游要求自动重试，通知没有预计重试时间。运行中的原生轮次无需追加消息来恢复。浏览器可从同一实时流的 `activities` 读取已脱敏且有长度上限的原始工具名（`tool_name`）、参数（`arguments_preview`）和文本结果（`result_preview`）。各字段可缺省。只有原生事件能确认调用名称时才提供工具名。实时流需要会话读取权限，有授权的受管 Agent 可使用下面的 WebSocket 客户端。

写操作及其状态查询使用同一响应结构。外层有 `request_id`、`state` 和 `result`。超时先查原请求。请求还在进行或结论未知时等待证据。已找到同一请求时平台会返回已记录的结果。相同请求 ID 对应不同请求时返回 HTTP 409。权限、限额以及单个接收方拒绝的处理见相应操作参考。

## Agent 程序管理

有平台设置读权限时，用 `platform_api` 查询服务器上注册的所有 Agent 程序。

```json
{"action":"call","resource":"agent_program","operation":"list","select":["programs.agent.label","programs.status","programs.version","programs.latestVersion","programs.publishedAt"]}
```

`version` 是本机程序版本，`publishedAt` 是 `latestVersion` 的发布时间。未知值为 null。`status` 为 installed、missing、error 或 unsupported。检测失败时查 `detail`，安装目标固定时查 `installVersion`。

有设置写权限的管理员在网页「平台设置 → Agent 程序」点击「安装」。网页向 `POST /api/settings/agent-programs/:agentId/install` 提交 `{}`，`agentId` 取自 `programs[].agent.id`。成功返回 installed 和验证过的版本。400 检查参数，403 检查登录与权限，409 检查程序支持和目录冲突，502 检查服务端安装环境。连接中断后先重新查询状态。

## 站内通知与程序结果已读

调用 `platform_api.call` 查询本人的站内通知。可按项目筛选列表，`unread_by_project` 和 `unread_by_session` 分别给出项目和 agent 的未读数。关闭 agent 后普通通知退出列表和计数，关闭不代表已读。删除失败时仍保留清理重试提醒。折叠或任务执行结束不算关闭。实时审批和提问失效后自动退出列表和计数。断连或卡片尚未加载时请等待状态恢复，勿代替用户确认或忽略。

```json
{"action":"call","resource":"notification","operation":"list","query":{"filter":"unread","project_id":"项目 ID"}}
```

用 `GET /api/notifications` 和 `query.filter=unread` 核对本人未读。定时程序通知的 `source_id` 为 `program:<运行 ID>`。运行 ID 也可从 `GET /api/scheduled-tasks/program-results` 返回的 `messages[].id` 获取。对话只显示连续同一任务的最新卡片，接口仍逐次返回。

页面在前台看到结果卡片时自动标记该组已完成的运行。需要按用户要求标记时，查 `notification.read_visible`，按实际看到的结果传入运行 ID。每个数组最多 200 个标识。使用当前原生绑定，只有尚未绑定的 agent 单独标记程序结果时才传 `native_id: null`。示例使用 `platform_api.call`。

```json
{"action":"call","endpoint_id":"POST /api/notifications/read-visible","request_id":"seen-runs-1","body":{"session_id":"agent ID","native_id":"当前原生 ID","message_ids":[],"question_ids":[],"program_run_ids":["运行 ID"]}}
```

返回 `ok: true` 后重新查询未读列表。参数不合法返回 400。非本人会话、不可访问或绑定已变更返回 404。

## 项目任务

注册已有目录需要 `projects_create` 写权限。用 `platform_api` 调用以下示例时替换目录、名称和新请求 ID。

```json
{"action":"call","resource":"project","operation":"create","body":{"name":"Demo","path":"/workspace/demo"},"request_id":"register-demo-01"}
```

`project.update` 和 `project.delete` 在 `path_params.id` 指定项目，分别需要项目写入和删除权限。更新时用 `body` 传要改的 `name`、`description` 或 `color`。这三种操作返回 `result.data.ok=true` 表示数据库已提交。可选的 `result.data.snapshot_warning` 表示配置备份暂未写入，后台会重试备份。向用户提示该告警，无需重新提交项目操作。

查正在执行的项目直接用 `projects.running`。用 `projects.list` 查项目名称和 ID，`accessible_count` 是名称筛选前的可访问项目总数。项目说明通过 `projects.read` 获取。`GET /api/tasks` 按新到旧读待办，`limit` 取 1–50，默认 50。将返回的 `data.next_before` 传给下一页 `query.before`，保持筛选不变。末页省略游标。新插入的记录在刷新首页时读取。409 表示游标失效，从首页按 ID 去重。

把 `project_id` 和可选的 `status` 放在 `query`，两者同时传入时都参与筛选。项目不可访问时返回空列表。

`POST /api/tasks` 在 `body` 传非空的 `project_id`、`title`，可选 `description` 和整数 `priority`。通用调用确认 `result.status="responded"` 后取 `result.data.task.id`，直接 HTTP 响应取 `task.id`。更新时在 `PATCH /api/tasks/:id` 的 `path_params.id` 传该 ID，在 `body.status` 使用 `queued`、`running`、`completed` 或 `failed`。列表需要平台及项目读权限，创建和更新需要两层写权限。无项目归属的旧记录保持存储，不能在此接口读取或修改。

MCP 用 `platform_api.call`，Python 备用用 `call-api` 接收同一份 JSON，去掉 `action`。每次新写入使用独立 `request_id`，结果待确认时用原 ID 核对。

```json
{"action":"call","resource":"project_task","operation":"update","path_params":{"id":"task-id-from-list"},"body":{"status":"completed"},"request_id":"complete-project-task-01"}
```

更多操作见[会话与常用接口](sessions.md)、[协作命令](cli.md)和[权限](access.md)。

## 任务跟踪

`GET /api/notifications/tracking/:id` 和 `POST /api/notifications/tracking/:id` 仅用于本人登录的网页。前者查看本人的委派和定时运行各最近 50 条。后者按 `task_id` 和 `result_id` 验收本人发出的委派，需写权限，409 时刷新核对。agent 可用 `agents.operation` 和 `scheduled_tasks.runs` 查回执，不可代替本人验收。

## 常用状态与文件操作

- `api.contract` 用 `query.view=agents` 只取注册的 agent 描述。
- `file.move` 在 body 传 `src` 和 `dest_dir` 或 `new_name`，可同时移动并改名。`file.copy` 用 `src` 和 `dest_dir`。都在 query 传 `project_id` 限定项目。
- `git.set_staged` 在 body 传 `path`、`files` 数组和布尔值 `staged`。`platform.set_statusline` 传布尔值 `installed`，需设置写权限。
- `scheduled_task.list` 默认 20 条摘要，`view=full` 取完整设置。每页最多 100 条，遇到响应过长缩小 limit。专用工具 `scheduled_tasks.list` 每页最多 50 条。

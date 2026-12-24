# 平台 API 调用

按用户任务用 `platform_api.search` 传 `query_text`。用 `describe` 读取选中的 `endpoint_id`，核对 `invoke`、`transport` 和身份要求。通用写入后读回目标状态，配置有延迟时核对运行实例。

## 查找和调用平台 API

- `search-api "动作 对象"` 使用 `GET /apis?q=...`。可用 `--method GET` 等方法过滤，默认最多返回 5 条，`--limit` 可取 1 到 10。空结果时用更具体的对象名或接口路径词再查一次。
- `describe-api "METHOD /api/path"` 使用 `GET /apis?endpoint_id=...`，读取单个条目的契约。使用搜索结果中的 `endpoint_id`，例如 `GET /api/agent-docs/scheduled-tasks/:id/runs`。
- 普通 JSON 接口返回 `transport: json` 和 `invoke: true`。优先用 MCP `platform_api.call`，也可用 `call-api`。文件、事件流以及敏感结果使用 [文件传输](files.md)，WebSocket 使用 [call-socket](socket.md)。
- `tab` 对应 Skill 的专用命令，`public` 只需访问公开地址。`user` 需要用户在浏览器中操作。`internal` 是运行时上报或协议处理入口。
- `POST /api/codex-providers/:providerId/v1/responses` 仅供本机 Codex 运行时使用。Chat Completions 桥接返回 `400: 工具调用与结果未配对` 时核对同批调用是否共用一条 `assistant` 消息，以及每个 `tool_call_id` 是否有对应结果。
- `POST /api/claude-providers/:providerId/v1/messages` 仅供本机 Claude Code 运行时使用。顶层 `system` 与 `messages` 内的系统消息（如 `{"role":"system","content":[{"type":"text","text":"提示"}]}`）可使用字符串或文本块，按顺序合并为 Responses 的 `developer` 或 Chat Completions 的 `system` 提示。未知角色或非文本系统块返回 400。共享的 xAI Responses Provider 通过 Codex 本机桥接处理 Grok 订阅。两个本机路由按 Provider 派生凭据鉴权，并继承来源 Provider 的启用状态和用户访问授权，不能作为 Agent 或浏览器调用的通用上游代理。
- Codex 与 Claude 环境列表会显示另一 Agent 中已启用且当前用户有权使用的 Provider。Claude Code 的 Anthropic Messages 请求可经 Responses 或 Chat Completions 上游运行，Codex Responses 请求可经 Anthropic Messages Provider 运行。流式文本、工具调用和工具结果会映射回目标协议。
- 上游是 `api.x.ai` 或 `cli-chat-proxy.grok.com` 且协议为 Responses 时，同一入口会改写 `tools[].type=custom`，并把返回的 `function_call` 恢复成 `custom_tool_call`。保存的地址以 `/responses` 结尾时不会再拼一次。
- Grok 订阅由有设置写权限的用户在 Codex 新增 Provider 页授权。网页在 `/api/agent-management/codex/grok-subscription/` 下依次 POST `start`（`automatic:true`，返回 `sessionId`、`authUrl`、`state`、`automatic`）、`models`（同一用户的 `sessionId`，等待时返回 `pending`，手动授权可附 `callback`，取消传 `cancel:true`）和 `complete`（如 `{"sessionId":"…","models":["grok-4.7"],"defaultModel":"grok-4.7"}`，可附 `providerId`、`name`）。预览后由用户选择并保存，默认模型须在已选列表中。旧客户端仍可直接传 `callback` 完成登录。过期后重新开始，保存后检查 `restarted` 和 `warning`。
- 有平台 AI 工具的对话可按 `endpoint_id` 查 `platform_capabilities`，再按定义使用 `platform_request` 或对应专用工具。

### 用当前 agent 身份调用

`call-api` 从标准输入接收 JSON 对象。使用目录中的 `endpoint_id`，在 `path_params` 中填路径变量，查询值在 `query` 中用字符串表示，正文放在 `body`。读取返回 `data`。写入须提供独立的 `request_id`，超时先用 `operation` 查原回执，再核对目标。回执的 `responded` 表示接口已响应，按 `data` 的业务字段确认执行或排队状态。接口返回拒绝时从回执读取业务错误。以下命令读取项目详情。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/projects/:id","path_params":{"id":"项目 ID"}}
JSON
```

读取授权项目里的大日志时，用对话链接的原文件行号作为 `line`。超过 5 MiB 的文本每侧最多返回 1,000 行，内容也受长度限制。响应中的 `lineWindow.firstLine`、`lastLine` 和 `targetLine` 都从 1 开始，长行以省略号标出截断位置。超出文件行数返回 416。省略 `line` 请求超过 5 MiB 的全文时返回 413。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/files/read","query":{"project_id":"项目 ID","path":"/授权项目/server.log","line":"1500"}}
JSON
```

## 回执与重试边界

对话实时流 `WS /api/sessions/:id/conversation/stream?protocol=2`（浏览器读取）可在 `snapshot` 或 `patch.state` 中返回 `native_retry`。由 `message_id` 找到当前重试提示，`started_at` 是平台收到本次提示的时间，`null` 表示本次等待已结束。Codex 会按上游要求自动重试，通知没有预计重试时间。运行中的原生轮次无需追加消息来恢复。浏览器可从同一实时流的 `activities` 读取已脱敏且有长度上限的原始工具名（`tool_name`）、参数（`arguments_preview`）和文本结果（`result_preview`）。各字段可缺省。只有原生事件能确认调用名称时才提供工具名。实时流需要会话读取权限，有授权的受管 Agent 可使用下面的 WebSocket 客户端。

写操作及其状态查询使用同一响应结构。外层有 `request_id`、`state` 和 `result`。超时先查原请求。请求还在进行或结论未知时等待证据。已找到同一请求时平台会返回已记录的结果。相同请求 ID 对应不同请求时返回 HTTP 409。权限、限额以及单个接收方拒绝的处理见相应操作参考。

## 程序结果已读

用 `GET /api/notifications` 和 `query.filter=unread` 核对本人未读。定时程序通知的 `source_id` 为 `program:<运行 ID>`。运行 ID 也可从 `GET /api/scheduled-tasks/program-results` 返回的 `messages[].id` 获取。对话只显示连续同一任务的最新卡片，接口仍逐次返回。

页面在前台看到结果卡片时自动标记该组已完成的运行。需要按用户要求标记时，搜索「程序结果已读」，按实际看到的结果传入运行 ID。每个数组最多 200 个标识。使用当前原生绑定，只有尚未绑定的 agent 单独标记程序结果时才传 `native_id: null`。示例使用 `platform_api.call`。

```json
{"action":"call","endpoint_id":"POST /api/notifications/read-visible","request_id":"seen-runs-1","body":{"session_id":"agent ID","native_id":"当前原生 ID","message_ids":[],"question_ids":[],"program_run_ids":["运行 ID"]}}
```

返回 `ok: true` 后重新查询未读列表。参数不合法返回 400。非本人会话、不可访问或绑定已变更返回 404。

## 项目任务

用 `projects.list` 确认项目 ID。`GET /api/tasks` 读取有权访问的最近 50 条待办。把 `project_id` 和可选的 `status` 放在 `query`，两者同时传入时都参与筛选。项目不可访问时返回空列表。

`POST /api/tasks` 在 `body` 传非空的 `project_id`、`title`，可选 `description` 和整数 `priority`。从返回的 `task.id` 取得待办 ID。更新时在 `PATCH /api/tasks/:id` 的 `path_params.id` 传该 ID，在 `body.status` 使用 `queued`、`running`、`completed` 或 `failed`。列表需要平台及项目读权限，创建和更新需要两层写权限。无项目归属的旧记录保持存储，不能在此接口读取或修改。

MCP 用 `platform_api.call`，Python 备用用 `call-api` 接收同一份 JSON，去掉 `action`。每次新写入使用独立 `request_id`，结果待确认时用原 ID 核对。

```json
{"action":"call","endpoint_id":"PATCH /api/tasks/:id","path_params":{"id":"task-id-from-list"},"body":{"status":"completed"},"request_id":"complete-project-task-01"}
```

更多操作见[会话与常用接口](sessions.md)、[协作命令](cli.md)和[权限](access.md)。

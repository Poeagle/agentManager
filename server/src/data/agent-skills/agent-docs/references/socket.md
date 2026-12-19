# WebSocket

查询 agent 状态时可直接调用 `GET /api/sessions/:id`。订阅 `WS /api/stream` 后收到 `session.lifecycle`、`session_end` 或 `session_resume` 时以事件的 `session_id` 重新读取该会话。收到 `scheduled-task.changed` 时用 `scheduled_tasks.list` 或 `runs` 重新读取本人的定时任务。该事件只发送给任务所有者。`user.daily-usage`、`codex.account-status.updated` 和 `codex.insights.updated` 是浏览器专用刷新通知，Agent 凭据不会收到。断线重连后重新读取关注的会话和任务。

对话流 `WS /api/sessions/:id/conversation/stream?protocol=2` 的 `{"type":"fresh_interest","native_id":"当前原生会话 ID"}` 仅由网页在前台操作时发送，提示服务端可提前准备空白会话。只有具备写权限和当前账号控制权的管理员所有者可用。提示没有回执，绑定过期、无权限或不支持时忽略。它不提交输入或切换会话，Agent 客户端无需发送。实际切换见[会话操作](sessions.md)。

在 Node.js 22 的受管运行时中使用 `call-socket`。传 `endpoint_id`、`path_params`、`query`，可选 `frames`、`until_type`、`max_messages` 和 `timeout_ms`。客户端输出逐行事件。终端被动观察用 `passive=1`，主动连接要先发送 `resize`，再按原协议提交输入。等待特定确认时使用 `until_type` 或消息数量上限，写入超时后先核对实际状态。

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/terminal/:sessionId","path_params":{"sessionId":"agent ID"},"query":{"passive":"1"},"until_type":"ready","timeout_ms":10000}
JSON
```

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/stream","until_type":"session.lifecycle","timeout_ms":10000}
JSON
```

查看实时工具调用详情时，从 `snapshot.activities` 或 `patch.state.activities` 按原生调用 ID 跟踪状态和结果。

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/sessions/:id/conversation/stream","path_params":{"id":"agent ID"},"query":{"protocol":"2"},"max_messages":20,"timeout_ms":10000}
JSON
```

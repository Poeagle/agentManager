# WebSocket

查询 agent 状态时可直接调用 `GET /api/sessions/:id`。订阅 `WS /api/stream` 后收到 `session.lifecycle`、`session_end` 或 `session_resume` 时以事件的 `session_id` 重新读取该会话。收到 `scheduled-task.changed` 时用 `scheduled_tasks.list` 或 `runs` 重新读取本人的定时任务。该事件只发送给任务所有者。浏览器专用的 `program-log.changed` 只通知本人运行和阶段编号，不含日志正文。用 [scheduled_task.logs](run-results.md#实时日志) 查询输出。`user.daily-usage`、`codex.account-status.updated` 和 `codex.insights.updated` 是浏览器专用刷新通知，Agent 凭据不会收到。断线重连后重新读取关注的会话和任务。

对话流 `WS /api/sessions/:id/conversation/stream?protocol=2` 的 `{"type":"fresh_interest","native_id":"当前原生会话 ID"}` 仅由网页在前台操作时发送，提示服务端可提前准备空白会话，Claude Code 使用共享账号时可预热当前已绑定、已结束上一轮的 SDK。需管理员所有者具备写权限。Codex 还要求账号控制权，OpenCode、dsh、Pi 和 Freehand 按当前 Provider 授权准备。提示没有回执，绑定过期、无权限或不支持时忽略。它不提交输入或切换会话，Agent 客户端无需发送。Claude 共享账号收到首个工具参数增量时可通过 `progress_label` 显示生成进度，参数通过校验并交付或流结束时清除，提示中不含参数。实际切换见[会话操作](sessions.md)。

对话流中的 `retry.stop_reason=quota_model_unavailable` 表示原订阅额度已用尽，备用订阅均不支持原模型。`model_unavailable` 表示原账号和备用订阅均不支持原模型。两者都会停止自动接续并保留原模型。

在 Node.js 22 的受管运行时中使用 `call-socket`。传 `endpoint_id`、`path_params`、`query`，可选 `frames`、`until_type`、`max_messages` 和 `timeout_ms`。客户端输出逐行事件。写入超时后先核对实际状态。

```sh
python3 scripts/platform_api.py call-socket <<'JSON'
{"endpoint_id":"WS /api/sessions/:id/conversation/stream","path_params":{"id":"agent ID"},"query":{"protocol":"2"},"max_messages":20,"timeout_ms":10000}
JSON
```

## 实时预览文件写入

在上述授权对话流中读取 `snapshot` 或 `patch.state`。例如 `{"progress_label":"正在生成 write 的调用参数 · 已接收 38 个字符","write_preview":"<main>示例"}` 表示文件内容仍在生成。openCode、dsh 和 Pi 对单个已声明的 write 或 write_file 调用提供可选的脱敏纯文本末段，最多 2,000 个字符。每次收到状态时替换预览，字段缺失时清除。禁止渲染为网页或把预览当作历史回答。写入是否成功以实际工具结果为准。Agent 凭据只允许读取自身会话。

## 查看长命令

仅网页在当前已授权会话的对话流中使用。Codex、Claude、OpenCode、dsh、Pi 和 Freehand 的命令过长时，活动的 `command_preview` 提供开头 head，可选末尾 tail、工作目录 cwd 和引用 ref。没有 tail 时命令已显示完整。用户点击加载后，网页把收到的 ref 原样放进同一连接的 `{"type":"tool_command","request_id":"read-1","ref":"…"}`。按 request_id 匹配 tool_command_result 的 command。只有最近保留的 8 条长命令可读，每条脱敏后最多 128 KiB。没有 ref、收到 unavailable、切换会话或断开连接时保留预览，不推测缺失内容。读取不会执行命令或写入公开历史。

个人用量变化会向对应用户发送 `user.daily-usage` 刷新通知。支持输入归属的引擎按已确认的发送人分发。未声明该能力的引擎沿用会话绑定。收到通知后重新获取个人统计，避免把通知当作用量增量累加。

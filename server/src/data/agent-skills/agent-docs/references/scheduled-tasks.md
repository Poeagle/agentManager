# Scheduled tasks

Use [`platform_api.invoke_tool`](mcp.md#按需加载工具) with `tool:"scheduled_tasks"`. Supply the action and its fields inside `arguments`. Use `describe_tool` to inspect a single action.

## Find or run a schedule

定时任务对已有历史的空闲项目 agent 执行简要压缩。新会话就绪后平台归档并删除旧会话，历史内容通过原 agent 的 `history.search` 回查。按任务 ID 查询执行记录。

需要手动触发后马上返回时调用 `POST /api/scheduled-tasks/:id/run?background=true`。HTTP 202 返回 `run.runId` 和 `status: running`。按同一个 ID 在运行历史中核对派发结果。页面刷新后仍可查询这条记录。

`list` returns your schedules in Channels and accessible projects. Filter by `project_id` or name `query`, then use `next_offset` to page. The returned task ID is the only argument besides `action` for `read` or `runs`.

## Create or update a schedule

These `arguments` create a daily schedule in the current project agent or bound Channels session. Each task has its own request ID. The conversation toolbar shows schedules for that agent and actions to manage owned tasks.

```json
{
  "action": "create",
  "request_id": "daily-status-20261129",
  "task": {
    "name": "Check project status",
    "prompt": "Summarize the current project status.",
    "schedule_kind": "daily",
    "schedule_value": "09:00",
    "timezone": "Asia/Taipei"
  }
}
```

To target a specific Channels session use its `session_id` from the Channels directory as `task.target_session_id`. Omit `task.project_id` or use `null` when creating a Channels task. For an existing project agent use its `target_session_id` with the matching project ID. When changing scope in an update send both fields. To create a project agent on each run set `task.target_type` to `new` and supply a project explicitly when outside a project agent.

The service checks target ownership and send access at creation and execution. Permanently closing a project agent in the Dashboard removes schedules that target that agent. Scheduled prompts use the current conversation. After a definitive Codex subscription quota or ChatGPT account model rejection the service may preserve history and try authorized alternate subscriptions in the same agent without querying remaining quota. Other definite submission failures retry on the same account up to five times with exponential backoff. If delivery is uncertain the service checks the existing receipt up to five times without resubmitting. External channel replies use its existing route. Project schedules created from a channel link their run notifications to that conversation in both single and batched calls. Prompts to the same agent are submitted in sequence. A run can be skipped if the Agent already has a queued input; check `runs` for the result.

Available settings include schedule windows, start and stop conditions, and runtime and model choices for new agents. For weekly schedules use e.g. `1,3@09:00` (Sunday is 0). Condition groups support four levels, up to 20 entries per group and up to 50 entries per condition tree. Quota, success-count and failure-count conditions belong in `daily_stop_conditions`. Quota thresholds are integer percentages from 1 through 100.

For an existing target `{ "operator": "and", "conditions": [{ "type": "target_idle", "value": true }] }` dispatches when the target is idle. Managed agents use the Agent runtime. A busy turn, blocking interaction or known pending input keeps the guard closed. If state is unknown the task skips or waits according to `condition_unmet_policy`. Use `read` for `waiting_reason` and `runs` for skip reasons.

Use `update` with `task_id` and changed fields under `task`. Set `enabled:false` to pause or `enabled:true` to resume. Use `run` with `task_id` to run once under the task's existing conditions. A `success` receipt means sent and `queued` means accepted for a later turn. Both count toward `successful_runs`, `max_successful_runs` and `successes_today`. Check the target conversation for the Agent's execution result. For uncertain dispatch use `operation` with the original `request_id`, then inspect `runs`. Keep the same ID and arguments when retrying the same write.

### Check whether a scheduled prompt actually ran

1. Use `scheduled_tasks.runs` with only `task_id`. Match the run `id`, `scheduled_for`, and `session_id`. A `queued` receipt remains a record of queue acceptance even when the later turn fails or continues on another account.
2. When the run's `session_id` is available, read `GET /api/sessions/:id/conversation` through `platform_api.call`. Find the scheduled input by timestamp and `input_source`. Check its message ID, `client_id`, native turn and result. After cleanup the run may have a null `session_id`. Use the original agent's `history.search` to look up archived dialogue by time and task text.
3. For a confirmed Codex account rejection also read the current `target_session_id` from `scheduled_tasks.read`. The platform can continue a failed turn once the original is idle, has no final answer, and has no queued input. Its verified backup keeps the selected model and reasoning effort. A continuation uses a new input identity with brief history of the original task. Match the topic and original request in that history, then look for progress or a final answer under the continuation turn. Check `agents.environments` with `tab_id` for the current binding if needed. The current account list only shows present availability.
4. If no turn or receipt confirms the outcome continue with read-only checks. For a manual write use `scheduled_tasks.operation` with the original `request_id`. Running the schedule again creates a new run.

The Python client uses the same agent credential when MCP is unavailable.

```sh
python3 scripts/platform_api.py list-scheduled-tasks
python3 scripts/platform_api.py read-scheduled-task -- "$task_id"
python3 scripts/platform_api.py scheduled-task-runs -- "$task_id"
python3 scripts/platform_api.py write-scheduled-task < scheduled-task.json
python3 scripts/platform_api.py operation -- "$request_id"
```

For `write-scheduled-task` pass the same `create`, `update` or `run` JSON shown by the MCP tool. Inspect `result.status` and the run ID in the returned receipt.

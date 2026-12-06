# Scheduled tasks

Use `scheduled_tasks` directly. `list` returns your Channels schedules and your schedules in accessible projects. Filter with `project_id` or a name `query`; pass `next_offset` as `offset` for the next page. Use the returned task ID for `read` (settings) or `runs` (latest runs).

This call creates a daily task in the current project agent or bound Channels session. The conversation toolbar opens a table of schedules for that agent, with details and actions to edit, pause, resume or delete owned schedules. Editing there keeps the current agent as the delivery target. The input card appears in the transcript when a run sends its prompt. Each conversation can have multiple independent tasks. Use one request ID per task.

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

Use `scheduled_tasks.runs` with only `task_id` to read recent receipts. Pagination fields such as `limit` and `offset` belong to `list`.

To target a specific Channels session, use its `session_id` from the Channels directory as `task.target_session_id`. Omit `task.project_id` or use `null` when creating a Channels task. For an existing project agent, use its `target_session_id` with the matching project ID. When changing scope in an update, send both fields. To create a project agent on each run, set `task.target_type` to `new` and supply a project explicitly when outside a project agent.

The service checks target ownership and send access at creation and execution. Permanently closing a project agent in the Dashboard removes schedules that target that agent. Scheduled prompts use the current conversation. After a definitive Codex subscription quota rejection, the service may preserve history and try authorized alternate subscriptions in the same agent without querying remaining quota. Other definite submission failures retry on the same account up to five times with exponential backoff. If delivery is uncertain, the service checks the existing receipt up to five times without resubmitting. External channel replies use its existing route. Project schedules created from a channel link their run notifications to that conversation in both single and batched calls. Prompts to the same agent are submitted in sequence. A run can be skipped if the Agent already has a queued input; check `runs` for the result.

Available settings include schedule windows, start and stop conditions, and runtime and model choices for new agents. For weekly schedules, use e.g. `1,3@09:00` (Sunday is 0). Condition groups support four levels, up to 20 entries per group and up to 50 entries per condition tree. Quota, success-count and failure-count conditions belong in `daily_stop_conditions`. Quota thresholds are integer percentages from 1 through 100.

For an existing target, `{ "operator": "and", "conditions": [{ "type": "target_idle", "value": true }] }` dispatches when the target is idle. Managed agents use the Agent runtime. A busy turn, blocking interaction or known pending input keeps the guard closed. If state is unknown, the task skips or waits according to `condition_unmet_policy`. Use `read` for `waiting_reason` and `runs` for skip reasons.

Use `update` with `task_id` and changed fields under `task`. Set `enabled:false` to pause or `enabled:true` to resume. Use `run` with `task_id` to run once under the task’s existing conditions. A `success` receipt means sent and `queued` means accepted for a later turn. Both count toward `successful_runs`, `max_successful_runs` and `successes_today`. Check the target conversation for the Agent’s execution result. For uncertain dispatch, use `operation` with the original `request_id`, then inspect `runs`. Keep the same ID and arguments when retrying the same write.

The Python client uses the same agent credential when MCP is unavailable.

```sh
python3 scripts/platform_api.py list-scheduled-tasks
python3 scripts/platform_api.py read-scheduled-task -- "$task_id"
python3 scripts/platform_api.py scheduled-task-runs -- "$task_id"
python3 scripts/platform_api.py write-scheduled-task < scheduled-task.json
python3 scripts/platform_api.py operation -- "$request_id"
```

For `write-scheduled-task`, pass the same `create`, `update` or `run` JSON shown by the MCP tool. Inspect `result.status` and the run ID in the returned receipt.

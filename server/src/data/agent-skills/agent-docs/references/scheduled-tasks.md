# Scheduled tasks

Use `scheduled_tasks` directly. `list` returns your schedules in accessible projects. Filter with `project_id` or a name `query`; pass `next_offset` as `offset` for the next page. Use the returned task ID for `read` (settings) or `runs` (latest runs).

This call creates a daily task in the current tab.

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

Set `task.project_id` and `task.target_session_id` for a tab in another project or when calling from a channel without a source tab. A schedule created from a channel links its run notifications to that conversation, including when created in a batch. Set `task.target_type` to `new` to create a tab on each run. Available settings include schedule windows, start and stop conditions, and new-tab Agent and model choices. For weekly schedules, use e.g. `1,3@09:00` (Sunday is 0). Condition groups support four levels, up to 20 entries per group and up to 50 entries per condition tree. Quota, success-count and failure-count conditions belong in `daily_stop_conditions`. Quota thresholds are integer percentages from 1 through 100.

Use `update` with `task_id` and changed fields under `task`. Set `enabled:false` to pause or `enabled:true` to resume. Use `run` with `task_id` to run once under the task’s existing conditions. A `queued` run is accepted for a later turn. For uncertain results, use `operation` with the original `request_id`, then inspect `runs`. Keep the same ID and arguments when retrying the same write.

The Python client uses the same tab credential when MCP is unavailable.

```sh
python3 scripts/platform_api.py list-scheduled-tasks
python3 scripts/platform_api.py read-scheduled-task -- "$task_id"
python3 scripts/platform_api.py scheduled-task-runs -- "$task_id"
python3 scripts/platform_api.py write-scheduled-task < scheduled-task.json
python3 scripts/platform_api.py operation -- "$request_id"
```

For `write-scheduled-task`, pass the same `create`, `update` or `run` JSON shown by the MCP tool. Inspect `result.status` and the run ID in the returned receipt.

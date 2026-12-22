# Scheduled tasks

Use [`platform_api.invoke_tool`](mcp.md#按需加载工具) with `tool:"scheduled_tasks"`. Supply the action and its fields inside `arguments`. Use `describe_tool` to inspect a single action.

## Find or run a schedule

定时任务对已有历史的空闲项目 agent 执行简要压缩。新会话就绪后平台归档并删除旧会话，历史内容通过原 agent 的 `history.search` 回查。按任务 ID 查询执行记录。

需要手动触发后马上返回时调用 `POST /api/scheduled-tasks/:id/run?background=true`。HTTP 202 返回 `run.runId` 和 `status: running`。按同一个 ID 在运行历史中核对派发结果。页面刷新后仍可查询这条记录。

`list` returns your schedules in Channels and accessible projects. Filter by `project_id` or name `query`, then use `next_offset` to page. The returned task ID is the only argument besides `action` for `read` or `runs`.

## Create or update a schedule

用户未指定其他 agent 时，省略 `target_type` 和 `target_session_id`，普通任务和定时程序都绑定发消息的 agent。不要另建或另选结果会话。只有用户指定了其他 agent 或要求每次新建时才改目标。创建后用 `read` 核对目标、时区和下次运行时间。

```json
{
  "action": "create",
  "request_id": "daily-status-20261129",
  "task": {
    "name": "Check project status",
    "prompt": "Summarize the current project status.",
    "schedule_kind": "daily",
    "schedule_value": "09:00,13:30,17:00",
    "timezone": "Asia/Taipei"
  }
}
```

同一任务每天执行多次时，只建一条计划。每天用 `09:00,13:30,17:00`，每周一至五用 `1,2,3,4,5@09:00,13:30,17:00`（周日为 0）。每个选中日共用 1–40 个不重复的 HH:mm 时间，按任务时区升序执行。修改时间时用 `update` 传完整的新 `schedule_value`，保留任务 ID 和历史。已有的开始和停止条件仍生效，单个条件的时间只填一个 HH:mm。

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

## 定时运行程序与读取结果

程序支持 Linux（bubblewrap）和 macOS（sandbox-exec），需要安装所选运行时。macOS 的临时目录随运行结束清理，程序不能直接管理宿主服务。当前用户需具有执行项目的终端权限及本人目标会话的写权限。仅在用户要求执行可信程序时创建。结果在该 agent 对话中独立展示，不自动进入模型上下文。支持项目 agent 和 Channels，不支持 Terminal。程序任务的执行项目和结果会话创建后固定。以下参数通过 `platform_api.invoke_tool` 传给 `scheduled_tasks`。示例先暂停，手动执行验收通过后再启用。

```json
{"action":"create","request_id":"program-demo","task":{"name":"项目检查","schedule_kind":"interval","schedule_value":"15","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"python","source":"print('OK')","timeout":30,"display":"merge","notify":"alerts","analyze":"never"}}}
```

在 Channels 创建程序时，先用 `projects.list` 核对用户指定的项目或脚本所属项目。将下例的 `PROJECT_ID` 替换为该项目 ID。无法确定执行目录时只需确认执行项目。结果卡片与任务列表均留在原渠道会话。渠道程序创建时只传 `task.project_id` 也可指定执行项目，读回为 `project_id:null` 和 `program.execution_project_id`。

```json
{"action":"create","request_id":"channel-demo","task":{"name":"渠道巡检","schedule_kind":"daily","schedule_value":"09:00","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"python","execution_project_id":"PROJECT_ID","source":"print('OK')"}}}
```

- 用 `script:"scripts/check.py"` 替代 source 运行项目文件。runtime 可选 python、node、shell（Bash），args 为字符串数组，cwd 和 interpreter 为项目相对路径，可用 .venv/bin/python。程序可写项目文件，允许网络，不继承服务凭据。超时 1–3600 秒，默认 300。同一任务不并发。更新时完整替换 program，执行方式及绑定不可更改。
- display 可选 each、merge、alerts、digest（period 为 hour 或 day）、silent。notify 可选 never、alerts、always。用户明确指定同步通知时再开启 channel_notify，将同一摘要加入已订阅本项目完成通知的渠道队列，不向渠道发送文件和原始日志。analyze 可选 never、alerts、signal（输出 trigger_agent 为 true）、always。prompt 是可选分析指令。通知和分析默认关闭。
- stdout 支持普通文本或一个版本 1 的 JSON 对象。示例 `{"version":1,"level":"warning","summary":"负载偏高","content":[{"type":"metrics","items":[{"label":"CPU","value":92,"unit":"%"}]}]}`。支持 text、markdown、code、log 的 text 字段，table 的 columns 与 rows，chart 的 labels 与 values，file 或 image 的工作目录相对 path。输出总计最多 64 KiB，每次最多 12 个附件、合计 8 MiB。
- `run` 使用 task_id 和新的 request_id，程序返回 running 与 runId。用 `runs` 查近期运行状态。成功表示退出码为零，业务异常看 level，分析派发看 analysis。通过 `platform_api.call` 请求 `GET /api/scheduled-tasks/:id/runs`，path_params.id 指定任务，query.run_id 指定运行，读取 result、stdout、stderr。列表可用 offset 翻页。按“刚才的结果”查询时先用 `GET /api/scheduled-tasks/program-results`，query.session_id 填当前 agent，按 published_at 和任务名定位。附件用带身份的 HTTP GET `/api/scheduled-tasks/:id/files/:runId/:index`，index 取内容项的 index。按任务保留最近 2000 次且总计不超过 64 MiB 的详情和附件。
- 停止当前程序用 `POST /api/scheduled-tasks/:id/stop` 和 body.run_id，附 request_id。读回 stopped。409 时核对该次是否已结束，停止运行不会暂停后续计划。重启后 unknown 不自动重跑。

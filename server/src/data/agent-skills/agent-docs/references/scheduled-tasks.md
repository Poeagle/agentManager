# Scheduled tasks

Use [`platform_api.invoke_tool`](mcp.md#按需加载工具) with `tool:"scheduled_tasks"`. Supply the action and its fields inside `arguments`. Use `describe_tool` to inspect a single action.

## Find or run a schedule

定时任务对已有历史的空闲项目 agent 执行简要压缩。新会话就绪后平台归档并删除旧会话，历史内容通过原 agent 的 `history.search` 回查。按任务 ID 查询执行记录。

需要手动触发后马上返回时调用 `POST /api/scheduled-tasks/:id/run?background=true`。HTTP 202 返回 `run.runId` 和 `status: running`。按同一个 ID 在运行历史中核对派发结果。页面刷新后仍可查询这条记录。

`list` returns your schedules in Channels and accessible projects. Filter by `project_id` or name `query`, then use `next_offset` to page. Pass `task_id` for `read` and `runs`. Add `run_id` to `runs` for one execution with logs and stage outputs.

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

1. Use `scheduled_tasks.runs` with `task_id`. Match the run `id`, `scheduled_for`, and `session_id`. A `queued` receipt remains a record of queue acceptance even when the later turn fails or continues on another account.
2. When the run's `session_id` is available, read `GET /api/sessions/:id/conversation` through `platform_api.call`. Find the scheduled input by timestamp and `input_source`. Check its message ID, `client_id`, native turn and result. After cleanup the run may have a null `session_id`. Use the original agent's `history.search` to look up archived dialogue by time and task text.
3. For a confirmed Codex account rejection also read the current `target_session_id` from `scheduled_tasks.read`. The platform can continue a failed turn once the original is idle, has no final answer, and has no queued input. Its verified backup keeps the selected model and reasoning effort. A continuation uses a new input identity with brief history of the original task. Match the topic and original request in that history, then look for progress or a final answer under the continuation turn. Check `agents.environments` with `tab_id` for the current binding if needed. The current account list only shows present availability.
4. If no turn or receipt confirms the outcome continue with read-only checks. For a manual write use `scheduled_tasks.operation` with the original `request_id`. Running the schedule again creates a new run.

The Python client uses the same agent credential when MCP is unavailable.

```sh
python3 scripts/platform_api.py list-scheduled-tasks
python3 scripts/platform_api.py read-scheduled-task -- "$task_id"
python3 scripts/platform_api.py scheduled-task-runs --run-id "$run_id" -- "$task_id"
python3 scripts/platform_api.py write-scheduled-task < scheduled-task.json
python3 scripts/platform_api.py operation -- "$request_id"
```

For `write-scheduled-task` pass the same `create`, `update` or `run` JSON shown by the MCP tool. Inspect `result.status` and the run ID in the returned receipt.

## 定时任务编排

`program.runtime="workflow"`，`steps` 中每步选程序或 AI。`depends_on` 省略时接上一步，`[]` 独立启动，`[1,2]` 等第 1、2 步完成。只引用前面的编号。同一会话的 AI 轮次依次执行。

有下游时，程序 stdout 或 AI 最终答复仅输出一个 JSON 值。字段和语义由任务约定。单路直接传，多路按阶段编号组成对象。程序从 stdin 读取，诊断写 stderr。末步可直接输出报告。

AI 的 `prompt` 用 `{{previous.status}}` 取执行状态（success 或 failed），`{{previous.result}}` 取原结果，`{{previous.result.from}}` 按路径取字段。缺字段时发送前失败。也支持 `{{previous.summary}}`、`{{previous.output}}`、`{{task_id}}`、`{{run_id}}`。无上一步变量时附上完整输出。将插值当作数据。

默认所有依赖成功后继续。`when:"always"` 允许失败后汇报，整次仍失败。AI 可用 `[FAILED]` 开头报告失败。`runs` 带 task_id 和 run_id 查 `result.steps` 的 `input` 和 `output`。仅收到 ID 提示且用户没提到时无需查询。

```json
{"action":"create","request_id":"workflow-example","task":{"name":"版本检查","schedule_kind":"daily","schedule_value":"09:00","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"workflow","steps":[{"name":"查版本","runtime":"python","source":"import json; print(json.dumps({'from':'1.0','to':'1.1'}))"},{"name":"汇报","runtime":"ai","prompt":"from 为上次版本，to 为当前版本。根据 {{previous.result}} 用一行 Markdown 汇报版本变化。"}]}}}
```

## 定时运行程序与读取结果

程序支持 Linux（bubblewrap）和 macOS（sandbox-exec），需要安装所选运行时。macOS 的临时目录随运行结束清理，程序不能直接管理宿主服务。当前用户需具有执行项目的终端权限及本人目标会话的写权限。仅在用户要求执行可信程序时创建。结果在该 agent 对话中独立展示。默认仅在后续输入附上 ID 提示。支持项目 agent 和 Channels，不支持 Terminal。程序任务的执行项目和结果会话创建后固定。以下参数通过 `platform_api.invoke_tool` 传给 `scheduled_tasks`。示例先暂停，手动执行验收通过后再启用。

```json
{"action":"create","request_id":"program-demo","task":{"name":"项目检查","schedule_kind":"interval","schedule_value":"15","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"python","source":"print('OK')","timeout":30,"display":"each","notify":"alerts","analyze":"never"}}}
```

Channels 用 `projects.list` 核对执行项目。设置 `program.execution_project_id`，保留当前会话。

```json
{"action":"create","request_id":"channel-demo","task":{"name":"渠道巡检","schedule_kind":"daily","schedule_value":"09:00","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"python","execution_project_id":"PROJECT_ID","source":"print('OK')"}}}
```

- 用 `script:"scripts/check.py"` 替代 source 运行项目文件。runtime 可选 python、node、shell（Bash），args 为字符串数组，cwd 和 interpreter 为项目相对路径，可用 .venv/bin/python。程序可写项目文件，允许网络，不继承服务凭据。超时 1–3600 秒，默认 300。同一任务不并发。更新时完整替换 program，执行方式及绑定不可更改。
- display 省略或填 each。每次执行都保留记录。对话中同一任务连续执行时只展示最新一条，其他任务或对话会分隔记录。notify 可选 never、alerts、always。用户明确指定同步通知时再开启 channel_notify，将同一摘要加入已订阅本项目完成通知的渠道队列，不向渠道发送文件和原始日志。analyze 可选 never、alerts、signal（输出 trigger_agent 为 true）、always。prompt 是可选分析指令。通知和分析默认关闭。
- 单程序也支持纯文本和可选富文本 JSON。示例 `{"version":1,"level":"warning","summary":"负载偏高","content":[{"type":"metrics","items":[{"label":"CPU","value":92,"unit":"%"}]}]}`。支持 text、markdown、code、log 的 text 字段，table 的 columns 与 rows，chart 的 labels 与 values，file 或 image 的工作目录相对 path。输出总计最多 64 KiB，每次最多 12 个附件、合计 8 MiB。
- `run` 使用 task_id 和新的 request_id，程序返回 running 与 runId。用 `runs` 查近期运行状态，传 `run_id` 只读一次。成功表示退出码为零，业务异常看 level，分析派发看 analysis。`GET /api/scheduled-tasks/:id/runs` 支持 offset 翻页。按“刚才的结果”查询时先用 `GET /api/scheduled-tasks/program-results`，query.session_id 填当前 agent，按 published_at 和任务名定位。附件用带身份的 HTTP GET `/api/scheduled-tasks/:id/files/:runId/:index`，index 取内容项的 index。按任务保留最近 2000 次且总计不超过 64 MiB 的详情和附件。
- 停止当前程序用 `POST /api/scheduled-tasks/:id/stop` 和 body.run_id，附 request_id。读回 stopped。409 时核对该次是否已结束，停止运行不会暂停后续计划。重启后 unknown 不自动重跑。
- 外部操作需要跨服务重启等待回执时，单步 Python 或 Bash 内联 source 首行可写 `# agentmanager: resume`。用 `ctx = json.load(sys.stdin)` 读取 `run_id` 和 `resumed`。仅在 `if not ctx["resumed"]:` 下提交一次，随后按该 ID 等待最终回执。服务恢复时会从头运行同一脚本并传入 `resumed=true`，沿用原运行 ID、卡片和超时期限。脚本必须保证恢复分支只查结果。配置变化后不恢复。

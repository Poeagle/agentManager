# 定时任务

按用户希望得到的结果选择执行方式。固定统计、采集和报表优先用[单程序](program.md)，先检查接口能否提供所需粒度。只有异常时需要解释，可在程序中设 `analyze:"alerts"`。需要判断或研究时发送提示词。存在明确的多步依赖时用[编排](workflow.md)，纯程序流程省略 AI 步骤。

[`platform_api.invoke_tool`](mcp.md#按需加载工具) 用 `tool:"scheduled_tasks"`，动作和参数放入 `arguments`。用 `describe_tool` 查单个动作。

用户创建任务即授权按配置执行。自动运行和手动重跑发送给同一 agent 的消息，沿用用户直接发消息时的当前权限。比如定时巡检要求派工时，superAgent 可用 `agents.send` 委派复验，或用 `agents.create` 新建项目 agent。仅查询进度时不派工。确认取消排队消息后，该条消息的授权结束。任务结果通知本身不授予派工权限。程序调用平台 API 仍按[程序授权](program-api.md)执行。

## 查找、检查和保存

查最近状态先用 `{"action":"list","query":"巡检","limit":5}`。按名称包含匹配，支持全角和半角。找项目同样用 `projects.list` 的 `query` 和 `limit`。两者续页时保留筛选条件，把 `next_offset` 传给 `offset`。

若 `tasks[].latest_run` 已有足够证据，可直接回答。派发结果看 `status`，回答结果看 `state`。缺失或无法解析的执行状态保持未知。要查旧记录或完整证据时再用 [runs](run-results.md)。

1. 修改已有任务先用 `list` 按名称或 `project_id` 查找，用 `next_offset` 翻页。以 `task_id` 调用 `read` 核对归属和配置。相同任务改时间用 `update`，保留 ID 和历史。只传变更字段，程序变更须完整替换 `task.program`。
2. 默认省略 `target_type` 和 `target_session_id`，提示词和程序都绑定发消息的 agent。仅用户指定其他 agent 或要求每次新建时改目标。渠道程序通过 `program.execution_project_id` 指定执行项目。显式改目标时，项目 agent 传项目和会话两个 ID，渠道传会话 ID 和空项目。每次新建用 `target_type:"new"` 并指定项目，`new_mode` 只支持 `session`，可省略。
3. 预检时用 `platform_api.call`，传 `endpoint_id:"POST /api/scheduled-tasks/check"`、独立 `request_id` 和完整任务作为 `body`。查看 `result.data.checks` 和 `times`，不会保存、执行、通知或计数。额度、目标实时状态和脚本行为在运行时确认。
4. 创建或更新后用 `read` 核对目标、时区、下次时间和授权步骤。默认启用。程序示例先暂停，核对后用 `update` 设置 `task.enabled:true`。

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


单次提醒用 `schedule_kind:"once"`，`schedule_value` 填任务时区的未来日期时间，如 `2030-03-05T09:00`。错过计划默认 `missed_policy:"latest"` 合并补跑一次。时效性强可用 `"skip"`，迟到满一分钟跳过。间隔单位为分钟，Cron 使用五段。开始和每天停止条件支持组合，使用 `describe_tool` 查询字段和限制。目标忙或状态不明时，按 `condition_unmet_policy` 跳过或等待，查看 `waiting_reason`。

## 延时复查

授权任务需要稍后确认时，可用 `follow_up`。`after_minutes` 为正整数，执行时间向上取整到 UTC 分钟。`task` 沿用 `create` 的提示词或程序、目标和策略，省略 `schedule_kind`、`schedule_value`、`timezone`。例如在 `arguments` 中传入

```json
{"action":"follow_up","request_id":"check-1","after_minutes":30,"task":{"name":"复查发布","prompt":"检查线上版本和健康状态，报告实测结果。","missed_policy":"latest"}}
```

核对 `result.task.next_run_at`，结果未知时用原参数重试。后续用 `runs` 查看执行证据。可据实际耗时、异常频率和结果用途判断是否调整已有计划。备用命令 `python3 scripts/platform_api.py write-scheduled-task < task.json` 使用相同参数。

## 区分暂停、停止与删除

- 暂停或停用后续计划用 `update` 传 `task:{"enabled":false}`，不会中断本次。
- 停止正在运行的定时程序，按[运行记录](run-results.md)定位运行 ID 并请求停止。后续计划保持原状。
- 仅在明确要求删除时调用 `DELETE /api/scheduled-tasks/:id`，会同时清除运行记录。不要关闭目标会话。
- 立即执行用 `run` 传 `task_id` 和独立 `request_id`。即使计划暂停也会真实运行，执行条件、计数和副作用仍生效。验收时查看[派发、结果和回执](run-results.md)。仅有派发回执时，按会话的 `input_source` 和输入 ID 追查最终答复。

MCP 不可用时，Python 客户端使用相同的 agent 身份。

```sh
python3 scripts/platform_api.py list-scheduled-tasks
python3 scripts/platform_api.py read-scheduled-task -- "$task_id"
python3 scripts/platform_api.py scheduled-task-runs --run-id="$run_id" -- "$task_id"
python3 scripts/platform_api.py write-scheduled-task < scheduled-task.json
python3 scripts/platform_api.py operation -- "$request_id"
```

`write-scheduled-task` 复用 MCP 的 create、follow_up、update 或 run 参数。核对 result.status，手动运行取 result.run.id，运行列表取 runs[].id。

[定时任务渠道通知与接收范围](notices.md)

## 计数和派发冲突

提示词的 `successes_today` 包含已排队，`failures_today` 只计派发失败。按任务时区的运行开始日统计回答完成或执行失败，用 `daily_stop_conditions` 中的 `completed_today` 或 `execution_failures_today`。例如 `{"operator":"or","conditions":[{"type":"execution_failures_today","value":2}]}`。程序继续按退出状态计数。

提示词正在派发时修改、暂停或删除返回 409，结束后重新读取再决定。运行状态 `unknown` 时先查原会话和投递回执，避免重复提交。

## 每次新建 agent

仅在用户要求每次新建时使用 `target_type:"new"`，指定 `project_id`、`new_cli_type`。账号使用 `new_environment_id`，与普通创建的 `environment_id` 相同。引擎声明 `launch_providers` 时必须从授权列表选择。默认模型省略 `new_model_preference`。需要指定参数时可查目录。

```json
{"action":"call","resource":"session","operation":"launch_models","query":{"project_id":"PROJECT_ID","agent_id":"pi","environment_id":"ENVIRONMENT_ID"}}
```

将选中的 `model_id` 填入 `new_model_preference.model`，`effort` 填支持的强度或空字符串，按需附带返回的 `provider` 和 `service_tier`。保存和触发时都检查授权及参数。账号已撤权或模型不可用时不会换账号重试。变更引擎或账号时同时更新依赖的设置，传 null 清除旧值。

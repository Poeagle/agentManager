# 核对定时运行结果

`scheduled_tasks.list` 与 `platform_api.call` 的 `GET /api/scheduled-tasks` 默认返回摘要，每页默认 20 条。仅列本人渠道任务和仍有权访问的项目中的本人任务。撤销项目访问后，摘要与完整列表都隐藏该项目任务，按项目筛选或查询运行记录返回 404。沿用筛选，把 `next_offset` 作为 `offset`，到 null 停止。调度状态变化可能改变排序。单项配置用 `scheduled_tasks.read` 传 `task_id`。通用接口用 `query.view="full"` 读取配置，建议加 `limit`。通用分页从 `data.next_offset` 取值，传入 `query.offset`。直接 HTTP 和通用调用都默认返回分页摘要，完整配置也分页。通用结果超过 960 KiB 时只返回 truncated 和 guidance，须缩小分页。查询模型和额度时，缺参数返回 400 和 fields，项目未授权使用该 Agent 返回 403，项目或环境不可见、Agent 未注册返回 404。

```json
{"action":"call","endpoint_id":"GET /api/scheduled-tasks/codex-models","query":{"project_id":"PROJECT_ID","environment_id":"ENVIRONMENT_ID"}}
```

```json
{"action":"call","endpoint_id":"GET /api/scheduled-tasks/agent-quota","query":{"project_id":"PROJECT_ID","agent_id":"codex"}}
```

列表用 `schedule_kind`、`schedule_value`、`timezone`、`enabled` 和 `last_status` 表示计划与派发状态。最近一次运行的执行状态看 `latest_run.state`，缺失表示未知。快速检查用 `scheduled_tasks.runs` 的精简视图。下列参数放在 `platform_api.invoke_tool` 的 `arguments`，工具名为 `scheduled_tasks`。

```jsonl
{"action":"runs","task_id":"TASK_ID","view":"summary","limit":5}
{"action":"runs","task_id":"TASK_ID","view":"summary","limit":5,"before":"NEXT_BEFORE"}
{"action":"runs","task_id":"TASK_ID","run_id":"RUN_ID"}
```

精简列表每行含 `id`、`started_at`、`status`。有证据时返回 `execution.state`、`business_level`、`deliveries` 和最多 240 字符的错误摘要。缺失字段保持未知。取 `runs[].id` 查单条详情，省略 view、limit 和 before。未匹配的运行返回空数组，末页省略 `next_before`。列表每页 1–50 条，默认返回 10 条摘要，显式指定 `view=full` 默认返回 50 条。收到 `next_before` 就传入下一页的 `before`。游标失效返回 409，从首页按 ID 去重。备用命令把选项放前面，位置参数放在双连字符后，游标和运行 ID 用等号连接，兼容以连字符开头的 ID。

```sh
python3 scripts/platform_api.py scheduled-task-runs --view summary --limit 5 -- "$task_id"
python3 scripts/platform_api.py scheduled-task-runs --before="$cursor" --view summary --limit 5 -- "$task_id"
```

手动请求回执用 `operation` 查原 `request_id`，避免创建重复运行。

- 提示词的 `status:success` 或 `queued` 只证明发送或排队，均计入成功派发。查看 `execution.state`、`input_id`、`turn_id`、`message_id`。只有 completed 有对应最终答复，failed 表示后续出错。旧记录的 `observation` 仅供历史参考。缺失执行证据时按下文核对。
- 当 `status=queued` 且 `execution.state=failed` 时，摘要和单条详情的 `error` 可能包含本轮换号停止原因。例如当前账号额度耗尽且备用订阅均不支持原模型时，保留原模型并报告阻塞。归档后平台仍按失败时的 agent、所有者、原生会话和轮次核对原因。旧记录的会话引用为空时，按任务目标核对 agent。缺少具体原因时不推断账号或模型状态。
- 程序看实际退出状态和 `business_level`。退出码 0 仍可能有业务预警。`deliveries` 按渠道发送队列返回状态，pending 尚未发送，sent 仅表示渠道发送成功。空数组不能证明送达。站内通知另见[程序结果已读](api.md#站内通知与程序结果已读)。

## 提示词与会话

定时任务对已有历史的空闲项目 agent 执行简要压缩。新会话就绪后平台归档并删除旧会话，历史内容通过原 agent 的 `history.search` 回查。按任务 ID 查询执行记录。

需要手动触发后马上返回时调用 `POST /api/scheduled-tasks/:id/run?background=true`。HTTP 202 返回 `run.id` 和 `status: running`。按同一个 ID 在运行历史中核对派发结果。页面刷新后仍可查询这条记录。

创建和执行时均校验归属和发送权限。永久关闭项目 agent 会移除关联计划。同一 agent 的提示词串行派发，已有排队输入可能导致跳过。渠道创建的项目任务保留原回复路径，单次和批量创建均可收到运行通知。

### 如何确认提示词实际执行

1. 用 `scheduled_tasks.runs` 核对 id、scheduled_for 和 session_id。排队回执会保留，即使后续执行失败或切换了账号。
2. 用 `platform_api.call` 读 `GET /api/sessions/:id/conversation`。按时间和 input_source 定位输入，核对消息 ID、client_id、原生轮次和结果。清理后 session_id 可能为空，可从原 agent 的 history.search 按时间和任务正文查归档。
3. Codex 订阅额度或账号模型明确拒绝时，平台可在空闲、无排队且没有最终答复时保留历史，使用授权订阅接续，无需查询余量。通过 scheduled_tasks.read 核对当前 target_session_id。接续使用新输入 ID，保留模型和推理强度。用简要历史的主题、原请求和后续轮次核对最终答复。agents.environments 按 tab_id 只能查当前绑定。
4. 其他明确失败在原账号指数退避重试，最多五次。投递不明时只核对回执，最多五次。缺少证据时继续只读查询，禁止用重新运行来核对旧结果。

## 实时日志

先用 `scheduled_tasks.runs` 找到运行 ID。查询本人的程序输出用 `platform_api.call`，传任务和运行编号。单程序省略 stage，编排传从 1 开始的程序阶段编号。AI 阶段查 runs 的最终答复。

```json
{"action":"call","resource":"scheduled_task","operation":"logs","path_params":{"id":"TASK_ID","runId":"RUN_ID"},"query":{"stage":1,"after":0}}
```

返回 `data.entries`，按 seq 排列，at 是接收时间（Unix 毫秒），stream 为 stdout 或 stderr，text 是文本片段。将 next 作为同一运行、同一阶段的 after。more 为真时还有下一页。reset 为真时清空旧片段，truncated 为真时早期内容已淘汰。空页不表示结束，以 runs 的状态为准。服务仅保留每个程序阶段最新 1 MiB 或 4096 个片段，以先到者为准。原始输出预览每路保留最后 64 KiB，检查 stdout_truncated、stderr_truncated 和 log_error。400 检查阶段和游标，403 核对项目执行与会话权限，404 核对任务归属、阶段和归档是否可用。不要为查日志重跑程序。

## 程序结果与中断

- `run` 使用 task_id 和新的 request_id，按 `result.status` 判断是否已受理，手动运行的 ID 取 `result.run.id`。列表中的 ID 取 `runs[].id`。用 `runs` 查近期运行状态，传 `run_id` 只读一次。成功表示退出码为零，业务异常看 level，分析派发看 analysis。`GET /api/scheduled-tasks/:id/runs` 支持 offset 翻页。按“刚才的结果”查询时先用 `GET /api/scheduled-tasks/program-results`，query.session_id 填当前 agent，按 published_at 和任务名定位。附件用带身份的 HTTP GET `/api/scheduled-tasks/:id/files/:runId/:index`，index 取内容项的 index。按任务保留最近 2000 次且总计不超过 64 MiB 的详情和附件。
- 停止当前程序用 `POST /api/scheduled-tasks/:id/stop` 和 body.run_id，附 request_id。读回 stopped。409 时核对该次是否已结束，停止运行不会暂停后续计划。服务重启时，无法确认结果的程序和编排返回 unknown、result.interrupted=true。先用 scheduled_tasks.runs 传 task_id 和 run_id 核对回执与外部操作，禁止依据中断状态直接重发。
- 外部操作需要跨服务重启等待回执时，单步 Python 或 Bash 内联 source 首行可写 `# agentmanager: resume`。用 `ctx = json.load(sys.stdin)` 读取 `run_id` 和 `resumed`。仅在 `if not ctx["resumed"]:` 下提交一次，随后按该 ID 等待最终回执。服务恢复时会从头运行同一脚本并传入 `resumed=true`，沿用原运行 ID、卡片和超时期限。脚本必须保证恢复分支只查结果。程序配置变化后不恢复。外部服务限制编号格式时，用原 run_id 派生稳定编号，同一轮只提交一次。手动停止不恢复。
- 同一任务只恢复最近一次实际派发且符合恢复条件的运行，跳过的计划不影响判断。按 `run_id` 分开保存回执。遇到旧记录或结果写入未确认的 `unknown`，核对对应外部回执，不能据此重跑。

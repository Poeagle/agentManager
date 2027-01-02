# 会话和常用操作

平台仅启动托管会话。使用 `POST /api/sessions` 时传 `mode=session`。通过 `GET /api/sessions/:id/agent-messages` 查看自己的对话，按消息投递规则发送后续输入。已停用独立 Shell、原始终端及屏幕回放。历史记录保留，关联原生对话的旧记录可按原权限查看。程序任务仍需执行项目的程序执行权限。

## 选择共享 API Key

按 `project.list` 的授权范围和目标引擎的环境列表选择。按授权筛选后，同一上游同名或同凭据的 Key 仅列一次。同名冲突时先在管理页分别改名以明确选择。显示名称可含上游、账号、Key 和分组。若切换引擎，按可选的 `api_key_id` 在目标列表中查找同一 Key，传目标条目的 `id` 作为 `environment_id`。不要拼接绑定或使用管理页的 Key ID 代替环境 ID。各引擎可有独立默认模型，提前初始化列表不限制可选范围。官方账号只按对应引擎的授权环境选择。

## 新建 openCode、dsh、Pi Coding Agent 或 Freehand 会话

授权范围内可用 `conversation.read` 读取当前 agent。用 `messages[].client_id` 匹配同一条输入，`sequence` 确定顺序。将已返回的消息 `id` 传给 `after` 或 `before`，两者互斥。代理凭据只能读取本 agent，越权返回 404。重复文本不能作为重发或去重的依据。

```json
{"action":"call","resource":"conversation","operation":"read","path_params":{"id":"<当前 agent ID>"},"query":{"limit":"10","include_runtime":"false"},"select":["messages.id","messages.role","messages.sequence"]}
```

新回复的 `messages[].statistics` 可含模型请求数、原生工具调用数、Token 和费用估算。缺失表示未知，`complete=false` 表示只收到部分回执。不要把单轮数据当成账号账单。管理员本人在自己创建的项目 agent 中发送时，系统可自动批准当前工具调用，交互提问仍要由用户回答。

调用 `platform_api.call` 的 `project.list`，取项目的 `tool_access.session_clients` 和 `agents`。对允许的 `opencode`、`deepseek`、`pi` 或 `freehand`，从对应的 `launch_providers` 选择有权使用的条目。账号和 API Key 共用一个选择项，空数组表示暂无已授权且目录就绪的来源。可用 `api_key_id` 在引擎之间匹配来源，提交时始终用目标引擎返回的 `id`。

调用 `session.create` 时用实际返回的项目、Provider 和模型替换下面的占位符。省略 `launch_preference` 时使用该 Provider 的默认模型。每次新建使用独立的请求 ID。同步启动明确失败且尚无原生绑定时自动回滚。收到 `submission=unknown` 时按 `session_id` 查状态，避免重复提交。

```json
{"action":"call","resource":"session","operation":"create","request_id":"create-session-example","body":{"project_id":"<项目 ID>","project_path":"<项目目录>","mode":"session","cli_type":"pi","environment_id":"<launch_providers 中的 id>","launch_preference":{"model_id":"<models 中的模型>"}}}
```

指定推理强度时，先取所选来源的 `reasoning_efforts[模型 ID]`，只在该列表包含目标值时传 `launch_preference.reasoning_effort`。省略时沿用原生设置。共享订阅的会话字段 `agent_account_label` 只显示账号名，匹配来源仍用 `api_key_id`。

选择 Pi 时用 `cli_type=pi`，选择 dsh（DeepSeek Harness SDK）时用 `cli_type=deepseek`。缺少环境返回 400，授权失败返回 403，模型不匹配返回 409。重新读取项目和授权后再处理，切勿提交 API Key。发送超时先核对原请求和历史。[切换同一 Provider 里的模型或调整支持的推理强度](allocation.md#修改已有-agent-的模型)从下一轮生效。实时流的 progress_label 是临时阶段提示，生成文件时可按[实时预览文件写入](socket.md#实时预览文件写入)读取 write_preview，公开正文按消息 ID 和偏移增量更新。最终历史以提交的消息为准。未声明的额度能力保持不可用。

### 运行中能否插话或排队

先查询目标 agent 的发送能力：

```json
{"action":"call","resource":"session","operation":"controls","path_params":{"id":"<目标 agent ID>"}}
```

查看 `agent.capabilities`。运行中只在 `immediateInput=true` 时调用 `session.input` 插话，否则等空闲后再发送。仅当明确要下一轮发送且 `followUpInput=true` 时传 `source=conversation, after_current_turn=true`。取消原生排队另看 `cancelQueuedInput`。能力不能代替写权限或回执；结果未知先核对原消息，不自动重发。

Codex 共享引擎重连时，已核验的进程可在其他 agent 工作期间继续使用。`session.input` 若因引擎准备失败返回 409 和 `submission=rejected`，消息尚未发送。需要重启时等同一 Provider 的任务结束后重试，保留原 agent。503 和 `submission=unknown` 时按原 `client_id` 核对 `conversation.read`，避免重复投递。

### 发送图片和文件附件

先查目标会话的 `agent.capabilities.attachments`。OpenCode、dsh、Pi 和 Freehand 支持在 `session.input` 中传附件，Pi 和 Freehand 在运行中也接受同一发送者的带图追问。只用当前会话已上传的文件路径。每条最多 8 个附件、合计 500 MiB，其中图片合计最多 10 MiB。仅发附件时 `input` 可为空。

```json
{"action":"call","resource":"session","operation":"input","path_params":{"id":"<目标 agent ID>"},"request_id":"attach-example-01","body":{"source":"conversation","client_id":"attach-message-01","input":"检查截图","attachments":[{"kind":"image","name":"截图.png","path":"<本会话上传返回的路径>"}]}}
```

图片随原生消息发送，普通文件用 `kind=file` 交付路径引用。已知纯文本模型拒收图片时切换到支持图片的模型。修改内容或附件时使用新的消息 ID。提交后用 `conversation.read` 按 `client_id` 核对附件，回执只确认提交。

### 创建 Freehand

用目标引擎 `freehand` 自己的 `launch_providers`。例如选用已授权的 Codex 订阅或 API 上游。

```json
{"action":"call","resource":"session","operation":"create","request_id":"new-freehand-1","body":{"project_id":"<项目 ID>","project_path":"<项目目录>","mode":"session","cli_type":"freehand","environment_id":"<目标环境 ID>"}}
```

核对返回的 agent、原生会话和 `session.controls` 中的模型。用 `freehand mcp tools agent_manager` 发现平台工具。支持停止、恢复和运行中插话，不支持原生提问卡。

Freehand 宿主直连 Responses 或 Chat Completions 时，模型在输出前明确报过载会自动重试当前请求，最多 3 次。等待时可停止，无需再次发送任务。若提示可能已有输出、执行结果未知或重试已用尽，先用 `conversation.read` 核对本轮回复和工具记录。失败尝试也可能计费，缺少缓存回执时命中率未知。

### Freehand 默认授权

macOS 和 Linux 上，管理员本人登录网页直接发送时，在自有项目登记目录内自己创建的 agent、私人网页 superAgent 和本人独享的 QQ 私聊中，默认使用服务账号的主目录、文件读写和网络权限，命令自动批准。直接发送「列出桌面上的样例资料」即可，无需授权指令。平台工具仍按当前身份核权。

- QQ 须启用、归本人独享、绑定有效且为本人 C2C 私聊。网页直接发送的回复不自动转发 QQ，仍保留在该会话历史中。保密资料建议用独立网页会话。
- 管理员自有项目中由本人创建的 Freehand agent 接收本人自有项目的协作消息（含子 agent 回报）、已授权配对实例投递、本人项目定时任务时，默认以服务账号在宿主机执行，命令自动批准。例如收到子 agent 的阻塞回执后可直接查询详情，无需逐条点击允许。只与可信实例配对。
- 外部入站、普通 API、未核实的代发、群聊及身份不明的输入走沙箱，使用临时 HOME，不能直接联网。不要代发授权或索取凭据。单次 Bash 审批不扩大目录范围，110 秒后过期。
- 已配置 `AGENTMANAGER_FREEHAND_DESKTOP_READ` 的会话保留原有只读限制，合规的网页输入自动生效。macOS 服务启动环境中，纯网页用 `{"<session_id>":"样例资料"}`，自有 QQ 私聊用 `{"<session_id>":{"directory":"样例资料","binding_id":"<本人绑定 ID>","app_id":"<QQ 应用 ID>"}}`。目录限服务账号桌面下本人所有的真实直接子目录。配置无效时保持沙箱。删除对应条目并重启会恢复默认宿主机权限。
- 已在宿主机或已授权目录仍报 EPERM 时，根据 macOS 提示或 TCC 记录核对「系统设置 → 隐私与安全性 → 文件与文件夹」下实际服务责任主体的桌面权限。

## Pi 和 Freehand 运行中插话

同一发送者可用 `session.input` 补充当前任务。仅登录网页在运行中立即追加时跳过自动操作。Agent API 和显式轮后投递仍检查自动规则，遇到 `409` 且 `submission=rejected` 时核对 `send_guard.required_action`。使用新的请求 ID 和消息 ID，沿用当前原生会话 ID，省略 `after_current_turn`。Pi 在当前工具执行完、下一次模型请求前处理追问。Freehand 将文字和图片交给当前运行轮，原轮已结束时拒绝插话。如需立即停止，使用下表中的停止操作。

```json
{"action":"call","resource":"session","operation":"input","path_params":{"id":"<目标 agent ID>"},"request_id":"pi-steer-example-01","body":{"source":"conversation","client_id":"pi-steer-message-01","expected_native_id":"<原生会话 ID>","input":"先汇报已查到的资料"}}
```

`submitted` 表示已接收。按 `client_id` 核对历史中的用户消息及其 `turn_id`。等待审批、提问或停止中会拒绝插话。结果未知时核对原请求和历史，避免重复发送。

## 常用平台接口

通过 [MCP 工具](mcp.md) 查项目或管理定时任务。工具不可用时使用 `list-projects`、`read-project` 和[定时任务 Python 命令](scheduled-tasks.md)。下列路径使用当前用户的 agent 凭据。需要字段定义时用 `describe-api "METHOD /api/path"`。

| 任务 | 调用 |
|---|---|
| 查看会话状态 | 已有会话 ID 时读 `GET /api/sessions/:id/state`。状态来自托管引擎，`unknown` 表示暂时无法确认。需要定位会话时调用 `GET /api/sessions`，可传 `"query":{"project_id":"项目 ID","view":"summary"}` 读取该项目全部可见会话身份和已保存状态。需要原生状态或预览时使用默认视图。只刷新一条自己的会话时传 `"query":{"session_id":"会话 ID"}`。返回 `tab_closed: true` 时永久关闭已经受理，记录只用于跟踪清理。协作 agent 的进展可直接用本 Skill 的 `read-tab`。 |
| 创建对话会话 | 调用 `POST /api/sessions`，传 `project_id`、`project_path`、`mode: "session"` 和授权的 `cli_type`。后台启动返回 202 时先等会话进入 `running` 并确认原生身份。如需输入直接调用 `POST /api/sessions/:id/input` 并传 `source: "conversation"`。Codex 明确因订阅额度耗尽或当前 ChatGPT 账号不支持所选模型而拒绝提交时，平台可在同一 agent 逐个尝试授权的备用订阅。切换保留原模型且无需查询额度，其他明确拒绝在当前账号最多指数退避重试 5 次。结果未知时最多核对 5 次原消息回执。成功回执带 `guard_action: "brief"` 和新 `native_id`。通过对话接口读取进度。 |
| 在同一 agent 新开 | 调用 `POST /api/sessions/:id/new-conversation`。省略 `environment_id` 时先用当前账号。确认 Codex 订阅拒绝或模型不可用后，平台尝试有权操作的备用订阅并保留模型和强度。`account_handoff` 返回新绑定的 `native_id` 和 `environment_id`，后续输入应使用该绑定。`previous_conversation_deletion: pending` 表示新会话已就绪，旧会话已提交后台归档和清理。按需用 `history.search` 查询归档进度。 Codex 后台核验并补充备用线程。缺少匹配备用时，同一次操作自动完成新会话准备，按返回的绑定继续。 |
| 一键关闭并永久删除 | 用户在 Dashboard 点击 agent 的「关闭并永久删除」。浏览器使用 `DELETE /api/sessions/:id/record?close_tab=true`，HTTP 202 表示后台受理。这个查询选项需要浏览器登录。Agent 清理由 `delete-tab` 管理。 |
| 停止当前执行并等待确认 | 调用 `POST /api/sessions/:id/conversation/stop`，传 `{"turn_id":"轮次 ID","expected_native_id":"原生会话 ID","wait_for_idle":true}`。收到 HTTP 200 和 `status: "idle"` 后再执行用户要求的切换或压缩。HTTP 409 或 503 时重新核对会话。停止直属子 agent 仍用 `stop-child-turn`。 |
| 查看项目会话用量 | 调用 GET /api/sessions，传递 query 中的 project_id、view: "summary" 和 include_usage: "1"。每条可见记录的 recorded_usage 汇总当前及保留的历史原生绑定，排除继承的重复请求，提供累计 Token、预计费用、模型请求数和工具调用数。多币种费用通过 costs 分别返回。没有用量时返回 null。403 表示访问权限变化，409 时刷新列表再查，503 时稍后重试或省略 include_usage 先取会话。 |
| 查询模型资料更新时间 | 用 `platform_api.discover` 查 `agent_config.catalog`，调用 `GET /api/agent-management/model-catalog`，无需参数，需设置读取权限。按 `models[].model` 查找条目，例如 `gpt-6.2-sol`。`updated_at` 是平台记录的最近资料变更时间（ISO 8601 UTC），缺失表示未知。`release_date` 为发布日期。`sources[]` 含 `vendor`、最近成功时间 `last_success_at`（UTC，未成功为 null）、`stale`（未成功或已超过两小时）与 `error`（本次进程最近同步错误，成功为 null）。 |
| 联网更新模型资料 | 需设置写权限。`platform_api` 先用 `action=discover` 查 `agent_config.refresh_catalog`，再传 `{"action":"call","resource":"agent_config","operation":"refresh_catalog","request_id":"refresh-models-1"}`，对应 `POST /api/agent-management/model-catalog/refresh`，无需参数。每次新操作使用新的 `request_id`，重试沿用原值。并发触发共用一轮，返回 `sources`，用 `agent_config.catalog` 读取更新后的模型。HTTP 200 时仍须核对各源错误，失败源沿用上次成功资料。收录新模型后，账号能否使用仍取决于授权和配置。 |
| 读取切号模型 | `GET /api/sessions/:id/environments/:environment/models` 读取目标账号的后台模型快照，含 `default_model`、`checked_at` 和 `state`。共享 Key 不一定有后台快照。网页明确选择 Codex 切换目标且 `models` 为空时，先用 `POST /api/sessions/:id/environments/:environment/preflight`（`session.preflight`，需写权限，无需请求体）预检一次。`ok` 为假或仍无模型时查看 `checks`，不要停轮或切号。切换时原样传回列表中的 `environment_id`，如 `provider:_claude_example`。Agent 换号用 `agents.switch_environment`。Claude 返回已配置的模型目录。用 `GET /api/claude/environments` 查询本人有权使用的 Provider，原生条目标识为 `anthropic`。模型读取、预检和切换均检查目标权限，拒绝时返回 403。 |
| 查回答分项模型单价和倍率 | 调用 `conversation.read`，例如 `{"action":"call","resource":"conversation","operation":"read","path_params":{"id":"当前会话 ID"},"query":{"limit":10}}`。回答看 `statistics.conclusion.cost`，单步看 `statistics.interval.cost`。`tariffs[]` 按 `model`、每百万 Token 的 `rates` 和 `multiplier` 分组。`tokens.input` 不含命中和写入，`write5`、`write60` 是两档写入量，`cache` 为命中。按 `cost.unit` 读 `amount` 和 `breakdown`，推理已含在输出中。缺失费率不倒推，非完整记录不作完整账单。 |
| 查看思考摘要及逐轮用量 | 用 `conversation.read` 查询当前用户有权读取的会话。例如 `{"action":"call","resource":"conversation","operation":"read","path_params":{"id":"<agent ID>"},"query":{"limit":10}}`。读取回答的 `content_blocks` 中类型为 `thinking` 的公开摘要，正文在 `text`。openCode、dsh、Pi 和 Freehand 的逐步用量看 `statistics.interval`，实时额度耗用按 `segment.id` 用最新 `progress_statistics.segment` 替换进度消息的 `statistics.segment`。整轮只取 `statistics.conclusion`。例如两步各用 120 Token，整轮为 240。旧消息缺少分步回执、缓存或推理分项时保留未知。遇到 `session_closed` 先检查历史中的工具结果再继续。 |
| 查看会话上下文和启动提示词 | `platform_api.call` 调用 `GET /api/sessions/:id/conversation`，传 `path_params: {"id":"<agent ID>"}` 和 `query: {"include_context":true,"include_runtime":false}`。读取首页 `startup_context`，按 `sequence` 核对各段 `text` 原文。带 `startup_kind` 的记录按类型识别，`system` 为原生基础指令，`project_rules` 为项目规则。其余原生类型包括 `environment`、`model`、`agents`、`skills`、`workspace` 和 `date`。缺少该字段时按原有标签识别。仅展示已留存的内容。openCode、dsh、Pi 和 Freehand 按首轮主请求记录脱敏系统指令和平台提示词。无记录时数组可为空，不能据此判断模型没有收到指令。`managed_knowledge_context` 是当前目录快照。无权访问返回 404。 |
| 追溯后续注入记录 | 需要历史更新时沿用上述路径参数，逐页传 `query: {"context_before":"<返回的游标>"}` 直到游标消失。合并各页 `startup_context`，按 `id` 去重、按 `sequence` 排序。增量消息可携带 `injected_context`。409 时重新读取首页。 |
| 查看简要压缩前后 Token | openCode、dsh、Pi 和 Freehand 在 `conversation.read` 的回答 `statistics` 中提供本轮首个请求的 `first_input_tokens` 和末次请求的 `last_total_tokens`。例如旧会话末次总量 45,000，新会话首轮输入 15,000，分隔线显示 45,000 → 15,000。网页归档行使用 `before_tokens` 和 `after_tokens`。新会话首轮可从 `progress_statistics.progress` 或历史回答补齐输入量。回执缺失时保持未知。 |
| 查看压缩前后的上下文窗口占用率 | 调用 `GET /api/sessions/:id/conversation`，按消息读取 `compaction.before_tokens`、`after_tokens` 和可选的 `before_window`、`after_window`。例：压缩前 75,000 Token，窗口 100,000，占用 75%。浏览器归档的 compact 行保留同名字段。未知窗口不估算，本段合计不参与计算。 |
| 全文检索对话和定位早期消息 | 网页专用 `POST /api/sessions/:id/conversation/search` 传 query、可选 files 和上次的 next 作为 cursor。按命中传 around、native、cursor、query 可取相邻原文。旧归档仅所有者可读。只有用户可在网页按权限跨 agent 和项目检索。原生对话、上下文、历史输出及消息流也限 agent 自己，不能用通用 API 跨 agent 读取。agent 仅用 [history](memory.md) 回查自己的归档。 |
| 向上翻阅新开和简要压缩前的对话 | 所有者在 Projects 或 Channels 的对话中上翻。回答末尾按 final 行的 statistics.conclusion 显示当轮用量。例如 requests 为 3 时显示 3 rounds。缺失时不借用分隔线的本段合计。分隔线的 kind 包括 new、brief、compact 和类型未知的 switch，可显示 duration_ms 和 usage。原生压缩在会话消息的 compaction 里提供同类字段。优先使用原生上下文读数，缺失时以前一请求总量和下一请求输入量作为参考。悬停或轻触分隔线查看本段明细。上一个分界后已记录的请求按 requests、tool_calls、total_tokens 和 tokens 分类统计，complete 为 false 时只覆盖部分数据。例如缓存率为 tokens.cached_input_tokens 除以 tokens.input_tokens。按单位查看 costs[].breakdown，input 为未命中输入，cache 为命中输入，output 已含 reasoning。estimated_quota_percent 按本段已匹配请求的预估金额占覆盖小时内账号预估总额的比例分摊同期周额度。缺失值保持未知。网页专用的 `GET /api/sessions/:id/conversation/archive` 用 `expected_native_id` 校验绑定，沿用响应的 `before` 继续向前翻页。agent 用 [history](memory.md) 查询自己的归档。 |
| 准备简要历史 | 调用 `GET /api/sessions/:id/conversation/brief`，传 `expected_native_id` 和草稿的 UTF-8 字节数 `draft_bytes`。将返回的 `prefix` 原样拼到草稿前，附件偏移量加上 `prefix.length`。历史查询提示在 JSON 的 `history_hint` 字段内，消息边界固定。切换 Engine 后尚未关联首条输入时，节选包含迁移带入的历史，即使原生会话只有启动上下文。准备完成后，可在 brief 为 true 时附带 preparation_ms（整理历史耗时，0 至 120000 的整数毫秒，仅用于计时）。新开请求可传 `{"expected_native_id":"<当前原生 ID>","brief":true}` 标注「简要压缩」。该标记只记录操作类型，仍需将节选和当前输入一起发送到新会话。 |
| 查询 agent 各项预估金额 | `GET /api/sessions/:id/conversation/usage-report` 的 `query.query` 传 JSON 字符串，如 `{"view":"day","timezone":"Asia/Taipei"}`。如有费用分项从行内 `usage.cost.breakdown` 读取；混币种时读取各自的 `usage.costs[].breakdown`。报表按已有访问权限读取，返回前再次核对权限与会话绑定。503 表示暂时不可用，稍后用相同参数重试，不能当作用量为零。 |
| 保存 agent 交付物 | 启动的 agent 平台信息包含实际产物目录。也可从获授权的 `GET /api/sessions/:id/conversation` 响应读取 `artifact_directory`。按[交付文件](files.md#交付文件)核对产物并返回绝对路径链接。 |
| 按行号预览大日志 | 查找并调用 `GET /api/files/read`，查询参数填 `path`、`project_id` 和正整数行号 `line`。超过 5 MiB 时返回有界的上下文，`lineWindow` 给出原文件首行、末行和目标行。5 MiB 以内仍返回全文。 |
| 读取本 agent 的会话历史 | 仅查自己的会话。人工跨 agent 检索在网页中按权限进行。调用 `GET /api/sessions/:id/conversation`，传 `include_runtime=false`。返回消息及分页，`runtime` 为 null。需要执行状态时使用默认读取或订阅现有会话事件。工作区列表可传 `view=workspace&project_id=…` 读取轻量会话记录及已有的原生状态。 |
| 查看 Git 分支 | `GET /api/git/branches` 读取本地及已同步的远端分支。需要更新远端分支时先运行 `POST /api/git/fetch`，再读取分支列表。 |
| 后台重建 Codex 用量 | 管理员调用 `POST /api/codex/environments/:id/insights/rebuild?background=true`。HTTP 202 表示已受理。用 `GET /api/codex/environments/:id/insights` 查看 `rebuild.state` 和已有报表。日用量 `progress` 中的 `pages`、`errors` 和 `collection_error` 描述最近采集，`issues` 按原因列出异常次数，例如 `invalid_counters` 计数不一致、`delta_mismatch` 累计变化不符、`parse` 解析失败、`legacy` 旧版未分类。计数包含旧检查点中已知的异常次数 `carried_errors`。`history_state` 和 `history_error` 单独描述历史校验。`retained` 表示只能核对一部分，旧账完整保留，查看已核对、缺少原始回执、模型及日期差异各有多少。`blocked` 表示仍有校验失败。`history` 可提供最近核对时间 `verified_at`、首末日期 `first_day`、`last_day` 及不完整标记 `partial`。原始回执缺失或计数无法核实会导致重建失败，保留旧账。 |
| 查看会话中生成的图片 | 解析 `GET /api/sessions/:id/conversation` 的 `messages[].generated_image`。通过文件传输命令以对应项目 ID 和返回的 `path` 调用 `GET /api/files/preview?project_id=…&path=…`，`name` 用于显示。实时客户端从 `history` 帧取得同一条目。 |
| 查询 Codex 周额度 | 全局用 `GET /api/agent-quota/:agent`，`path_params.agent` 填 `codex`。定时任务用 `GET /api/scheduled-tasks/agent-quota`，`query` 传 `project_id` 和 `agent_id: codex`。 |
| 查询 Codex 消费 Credits 余额 | 管理员用 `GET /api/codex/environments/:id/reset-credits`，读取 `usageCredits`。[参数与示例](credits.md#codex-消费-credits-余额) |
| 使用 Codex 重置卡并刷新额度 | 管理员在账号详情的「重置卡」中确认「重置额度」。[回执与调用边界](credits.md#codex-重置额度) |
| 查看 Codex 账号的额度消耗分布 | 从 `GET /api/codex/environments` 取得账号 ID。普通列表返回已确认的 `auth_mode` 和有权读取的 `subscription_plan`。管理员按 [用量](usage.md) 的版本分页规则读取 `GET /api/codex/environments/:id/insights`。账号预检的 usage_history 只表示目录可读性，回执完整性见采集详情。 |
| 查看平台设置、健康状态或权限 | 分别定位 `GET /api/settings`、`GET /api/health` 或 `GET /api/rbac/me`。`GET /api/health` 可直接查询。 |

## 上下文占用

查 `session.controls`，用 `platform_api.call` 调用 `GET /api/sessions/:id/controls`，传 `path_params: {"id":"<agent ID>"}`。用 `usage.last.total_tokens` 除以 `usage.window`，例如 43,340 / 1,000,000 约为 4.3%。缺少任一读数时占用未知。Claude 优先使用 Provider 显式窗口，再读取所选模型容量。浏览器按 `native_id` 接收对话实时流的 `usage` 帧。

查看上下文 Token 详情先读 `session.controls`。仅当 `native_id` 已绑定且 `agent.capabilities.contextBreakdown=true` 时用 `platform_api.call`，例如 `{"action":"call","resource":"session","operation":"context","path_params":{"id":"<agent ID>"}}`。按需传 `query:{"refresh":true}`。返回 `context.source` 为 `jsonl`（可见日志）、`model_request`（最近有回执的主请求输入）或 `journal`（最近公开历史片段，不能推断当前上下文）。核对 `observed_at`、`partial`、`warnings`、`exact` 与 `method`。分类空数组表示无样本，估算之和不替代原生用量。404 表示不可访问，409 检查能力和绑定，429 或 503 稍后再读。

查询当前原生会话预估金额（不是 agent 累计或钱包扣费），用 `platform_api` 调用 `{"action":"call","resource":"session","operation":"controls","path_params":{"id":"<session_id>"}}`。openCode、dsh、Pi 和 Freehand 的 `usage.costs[]` 取已结算轮次，按 `unit`、`basis` 分列 `amount`；`complete:false` 表示只覆盖一部分，空或缺失表示未知。实时 usage 帧和重连均返回快照，不要叠加。需会话读取权。

openCode、dsh、Pi 和 Freehand 的底栏使用当前原生会话的回执。若两次请求各用 120 个 Token，`usage.total.total_tokens` 为 240，`usage.last.total_tokens` 为 120。多次工具往返也只用最后一次请求计算上下文占用。`usage.window_source=catalog` 表示按引擎配置和 Provider 或模型目录确定容量。dsh 与 Pi 的配置上限为 128,000，若 Provider 给出更小的窗口则按较小值计算。模型标称容量单列，配置中的最大输出见 `max_output_tokens`。查看 `models[]` 的 `release_date`、`input_modalities`、`api_pricing` 和 `official_context_window`，带 `reference_only` 的价格仅供参考。缺少回执、旧记录缺失字段或模型容量未知时，相应读数可为空。查询状态灯时看 `agent_runtime.state`，空闲释放进程后仍可从记录恢复就绪或已结束状态。中断、失败和状态未知有独立的提示。

## 批量删除会话记录

用户在 Dashboard 打开项目行的「会话记录」，勾选自己的已结束会话并确认批量删除。网页用浏览器登录状态提交 `POST /api/sessions/records/ended`，每个项目一次最多提交 1,000 个会话。HTTP 202 表示至少一条已进入后台队列，网页保留未受理的记录供核对。若队列已满可待后台清理后再次提交剩余记录。

已移除 Provider 的个人已结束会话在 `GET /api/sessions?view=summary&include_usage=1` 中标记 `platform_only_deletion=true`。网页确认后在 `session_ids` 中选中该记录，并将它同时列入 `platform_only_ids`，例如 `{"project_id":"p","session_ids":["old","normal"],"platform_only_ids":["old"]}`。服务端复核归属、删除权限、结束状态及 Provider 缺失，按入队时确认的范围持久化。`old` 仅清理平台记录和保存的输出，保留原始对话文件。`normal` 继续校验环境使用权限并清理原始历史。范围不匹配时拒绝对应记录，重新打开列表确认。

用户要求清理已移除 Provider 的个人记录时，逐条核对 `platform_only_deletion=true`。例如 `{"action":"call","resource":"session","operation":"delete_record","path_params":{"id":"old"},"query":{"platform_only":true},"request_id":"remove-old-1"}`。该选项独立使用。HTTP 202 后按 ID 核对是否消失。`record_deletion=failed` 时查看 `record_deletion_error`，处理原因后重试。归档未完成、仍有启用的定时任务或来源可用时返回 409。

`codex_account.close_agents` 传 `session_ids` 关闭占用并保留历史。网页 Provider 管理页确认删除时额外传 `delete_own_history=true`，仅对有删除权限的本人项目 agent 排队清理，逐项核对 `deletion=pending` 或错误。其他用户及渠道的 agent 保留历史。仍有原生清理任务时删除 Provider 返回 409，需等待完成或在会话记录中重试失败项。

## 原生子会话

在接口目录查 `session.native_children`。有 Agent API 读取权及父会话与环境访问权时，`GET /api/sessions/:id/native-children` 返回最多 100 个子会话。将返回的 `id` 作为同一接口的 `child_id` 查询参数可读取最多 12 条近期助理回复。Claude 本地子会话文件超过 16 MiB 或 SDK 历史超过 4096 条时预览返回 503。状态 `unknown` 表示原生记录无法确认状态。切换绑定后重新读取列表。对话页面通过实时流处理当前提问及重试状态，「会话上下文 → 平台 → 平台 Skills」显示启动时记录的 Skill 目录。

## 恢复已绑定的原生会话

用 `POST /api/sessions/:id/resume` 恢复指定会话，需要 agent 写权限和绑定 Engine 的使用权限。平台沿用保存的账号与原生线程，已运行的轮次继续执行。会话记录返回 `can_recover_on_open: true` 时工作区打开会尝试自动重连。显式恢复可省略请求体。按自动重连条件调用时传 `automatic: true` 和从当前会话记录读到的 `expected_native_id`。收到 503 时 Engine 暂不可用可重试。收到 409 时按错误核对状态，已主动停止的会话需要显式恢复。成功后用 `GET /api/sessions/:id` 确认原生会话 ID 和状态。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/resume","path_params":{"id":"agent ID"},"request_id":"resume-agent-1"}
```

原先从终端创建且已绑定原生 Agent 的旧标签，所有者可调用 `POST /api/sessions/:id/reload` 在同一个 agent 上切到对话。调用需要项目对应 Agent 的对话权限、agent 写权限和 Engine 使用权限。切换保留历史并加载平台工具。返回 202 和 `scheduled: true` 表示正在等本轮结束。通过 `GET /api/sessions/:id` 核对 `mode` 已变为 `session`。

```json
{"action":"call","endpoint_id":"POST /api/sessions/:id/reload","path_params":{"id":"agent ID"},"request_id":"reload-agent-1"}
```

## 发送保护

平台默认由引擎管理上下文。已保存的发送保护设置继续生效。普通消息直接发送，需核对规则时用实际会话 ID 和待发送正文检查。每次新检查换用独立的 `request_id`，从 `result.data` 读取结果。检查不会提交输入。

```json
{"action":"call","resource":"session","operation":"check_input","request_id":"check-input-1","path_params":{"id":"<会话 ID>"},"body":{"input":"继续处理"}}
```

`enabled` 是平台总开关。关闭或当前 Provider 没有启用的适用规则时，`needs_confirmation` 为假，`required_action` 和上下文、闲置读数为空。手动压缩和新开仍由各自接口判断权限与可用性。

## 网页简要压缩的发送复核

仅网页登录的所有者管理员可在 `POST /api/sessions/:id/new-conversation` 中附加纯文本复核，例如 `{"brief":true,"expected_native_id":"原会话标识","brief_check_input":"简要历史与本次草稿的完整文本"}`。文本最多 64 KiB。切换成功后可带回 `send_guard`，只检查新绑定，不提交消息。缺少复核结果时单独调用 `input-check`，不要重复切换。身份变化、自动规则仍命中或未取得确认时保留草稿并停止发送。附件、批量输入和 agent 调用沿用独立检查。未授权的附加复核返回 403，参数无效返回 400。

OpenCode、dsh、Pi 和 Freehand 在长时间闲置后，服务端可能已为命中自动新开或简要压缩规则的项目会话准备好空会话。原绑定保持有效。按原流程提交一次，发送时以当前规则和权限为准。不要为提速另行调用创建接口。

## 网页预备新 agent

浏览器以当前用户身份调用 `POST /api/sessions/prepare`，例如 `{"project_id":"项目ID","project_path":"项目登记路径","cli_type":"codex","environment_id":"native","count":1}`。可带与创建相同的 `launch_preference`。项目目录中 `idle_prepare:true` 表示支持网页预备。Codex 一次可准备 1 至 50 条。OpenCode、dsh、Pi 和 Freehand 一次准备一条，示例为 `{"project_id":"项目ID","project_path":"项目登记路径","cli_type":"pi","environment_id":"获授权的 Provider ID","launch_preference":{"model_id":"已启用的模型"}}`。收到 `ready:true` 只表示预备完成。随后同一账号通过 `POST /api/sessions` 逐个领取，使用相同选项，去掉 `count` 并添加 `require_prepared:true`。缺少匹配预留返回 409，先刷新准备状态。禁止重复提交结果未知的创建请求。

这两个预热入口仅限浏览器登录身份。预备身份只允许 MCP 握手、存活检查和发现工具，不能调用工具。预读的共享目录在领取时复核版本和权限，预备线程不含个人知识或历史。受管 agent 直接调用普通创建接口，等待 `running` 和原生 ID 后再发送。兼容的 `background_start:true` 返回 202 时尚未就绪。

## 跟进项目会话

从渠道直发给已有项目会话时先确认目标 `session_id`、写权限和当前原生 ID。通过 `platform_api.call` 调用 `POST /api/sessions/:id/input`。正文例如 `{"input":"复验后回传结果","source":"conversation","client_id":"review-01","expected_native_id":"opaque-native-id"}`。外层另传本次调用的 `request_id`。agent 之间派工和补充用 [`agents.send`](messages.md#投递机制)。

目标项目返回 `409` 且带 `submission:"rejected"` 和 `send_guard` 时按 `send_guard.required_action` 识别目标会话的规则。`POST /api/sessions/:id/input-check` 可复核同一输入。命中 `brief` 时网页的「简要压缩」会用 `GET /api/sessions/:id/conversation/brief` 准备历史，再通过 `POST /api/sessions/:id/new-conversation` 传 `brief:true` 在同一 agent 接续，新会话有自己的原生 ID。Codex 启动可以复用对应 Engine 已读取的模型目录，目录刷新在后台执行。模型未在快照中确认可用时，平台会向对应 Engine 核验。新开触发 Codex 自动换号时用回执 `account_handoff.native_id` 和 `account_handoff.environment_id` 核对后续接收。具备写权限的管理员会话所有者可对支持的空闲会话调用 `POST /api/sessions/:id/compact`，例如传 `{"expected_native_id":"<当前原生 ID>"}`。仅在压缩后立即发送已准备的草稿时传 `{"expected_native_id":"<当前原生 ID>","before_send":true}`，给发送复核留出时间。该参数不代发消息。返回成功只表示已受理。受管 Codex 完成压缩并空闲后，平台默认在同一 agent 内切换到独立原生会话并排队清理旧记录。未能核实压缩内容或切换失败时保留原记录。发送前等待压缩完成，刷新绑定并重新检查规则。若绑定意外变化，保留草稿并核对回执，避免重复发送。缺少 `send_guard` 的 `409` 按回执错误核对绑定、重复输入或队列状态。

`202` 的 `queued` 或 `submitted` 是平台提交回执。用 `GET /api/sessions/:id/conversation` 核对返回的 `native_id` 以及相同 `client_id` 的用户消息，记录可用的 `turn_id`。要求原会话接收时原生 ID 必须与预期相同。结果未知时沿用原标识查回执，避免重复投递。

### 按账号查询启动模型

`platform_api.call` 传 `resource:"session", operation:"launch_models"` 和 `query.project_id`、`query.agent_id`、`query.environment_id`。项目目录中的 `project_default` 表示默认引擎。`idle_prepare` 和 `idle_default_environment` 供网页预热使用。按返回的 `model_id`、`reasoning_efforts`、`service_tiers` 选择。账号只允许默认启动时，目录可为空。使用默认参数时无需预查。定时新建复用[相同目录](scheduled-tasks.md#每次新建-agent)。

创建携带首条消息的 agent 时，如果收到 409 且 `submission` 为 `unknown`，先用返回的 `session_id` 检查会话和历史。未确认是否提交前不要自动重发。

## 开发重载与共享订阅

现有会话按持久化账号和授权判断可见性。模型目录暂不可用时，session.controls 返回空 models、告警和只读状态。恢复后重新读取再选模型。撤销权限后不能继续读取。运行 npm run verify:dev 核验开发实例，受管开发后端 GET /api/health 的 dev_revision 应与当前后端源码摘要一致，接口目录同版仍须核对。

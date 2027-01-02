# `agent-docs` 全平台能力设计

7.127.0 `upstream.insights` 汇总、分组与趋势的 `toolsPartial=true` 表示工具计数为下限。`tools=null` 表示没有采集证据，零表示有证据且无调用。工具调用不是成功执行次数。查询权限不变。

7.126.0 `upstream.insights` 增加 `provider` 组合维度。使用 `group=provider` 或 `breakdowns=1&interactive=1` 获取可选组合，以返回的 ID 精确匹配账号或渠道及其模型。`interactive=1` 需要 `breakdowns=1`，仅计算交互界面所需维度，`choices` 允许追加同维度选项，其数据不计入当前筛选合计。轨迹的请求和事件上限分别增至 5 万，截断时检查 `limited`。

用量分析通过服务端从 SQLite 读取已采集的请求和分钟额度。轨迹中的 `calls[].output` 可为空，输入与输出均已知时才能相加展示总 Token。

7.125.0 `upstream.insights` 支持可选的 `breakdowns=1`，与 `group`、`timeline` 互斥。一次读取返回当前权限和筛选下各可用维度的区间排名及时间点分布。按用户查看时可选择 `summary` 与 `breakdowns.user.groups`。可选的 `requestSeries` 沿用同一区间汇总，独立返回逐请求采样点、维度 ID、未绘入的结算量和当前明细页。未传新参数时沿用单维度契约。

7.124.0 `upstream.insights` 在汇总、趋势、分组和明细中返回可选的 `weeklyQuota`（Codex 或 Grok 订阅的预估周额度消耗，单位为百分点）。按所选时段覆盖的完整小时汇总账号周额度增量和预估美元费用，再按费用占比分配，筛选不改变分母。多个订阅账号的百分比不相加，`weeklyQuotaMixed=true` 时按账号分组查看。无适用账号时省略，全部缺少依据时为 null，仅部分可估时返回已知小计并标记 `weeklyQuotaPartial=true`。平台内外按账号、原生会话和请求标识去重，时间、轮次或五项 Token 冲突时保留一笔并标记未确认。个人和平台范围的明细上限提高至 35 万条，触顶时检查 `partial`。

7.123.0 `upstream.insights` 的 `options` 候选受其他已选条件约束，允许同维度追加选择。`limited` 表示全时段取样（首尾和分段极值，最多 5000 点），不是最近一段。精确逐笔查询使用 `rows` 翻页；`truncated` 仍表示原始读取不全。

7.122.0 `upstream.insights` 合计与分组不再排除缺少轮次或逐笔依据的记录。`omittedRequests` 仅表示未在图中定位的请求数，`unplaced` 为完全不能定位的记录小计。指定 `group` 时 `points[].groups` 给出同一批请求的分组明细，`points[].moreGroups` 表示截断。[示例](../server/src/data/agent-skills/agent-docs/references/providers.md#上游请求趋势)。

7.121.0 `upstream.insights` 支持 `interval=turn`、多选 `multi`、`origin` 及 `omittedRequests`。全局分析纳入 Codex 账号平台外回执；金额直接合计，保留原单位分项。见[用量统计标准和权限](../server/src/data/agent-skills/agent-docs/references/providers.md)。

7.120.0 `upstream.insights` 新增 `scope=tab&agent=…&timeline=1`，按当前身份读取同一平台 agent 的输入、缓存轨迹与生命周期事件。仅接受时间范围，不接受其他维度筛选。`turn: true` 表示整轮结算。见[示例与限制](../server/src/data/agent-skills/agent-docs/references/providers.md)。

7.119.0 `upstream.insights` 汇总、分组、趋势及明细包含 `costPerRequest`（完整同单位费用除以模型请求数，不可算时为 null）。

7.118.0 扩展 `upstream.insights`：本人、授权 agent、管理员跨账号及原上游范围共用趋势、覆盖率和多维排名。[调用与权限](../server/src/data/agent-skills/agent-docs/references/providers.md)。

7.117.0 支持 `skill.use` 和按版本查看记忆、Skill 的 `effectiveness`，梦境提供 `skill_reviews`。`feedback.verify` 可原位复验，`feedback.list` 可按 `state` 查询。`scheduled_tasks.follow_up` 复用单次调度。原有授权范围不变。

7.115.0 起，`upstream.update` 新增或轮换凭据时，DeepSeek 官方根地址、`/v1`、`/anthropic` 之间及星度根地址、`/v1` 之间分别检查重复凭据。重复返回 409。通过原 Key 的 `fields.modelProtocols` 选择每个模型的协议顺序。

7.114.0 在 `agent_config.list` 和 `upstream.update` 的 `upstreams[].keys[]` 及其 `variants[]` 返回 `modelPricing[]`。按 Key 所属上游与配置的模型 ID 解析，优先上游报价，缺价不推断，读写权限不变。[查询单价](../server/src/data/agent-skills/agent-docs/references/providers.md#上游-key-模型单价)。

7.110.0 将 `customer_key.list` 的 `internal_keys` 限定为实际有连接的账号。最后一个连接关闭后不再返回该行。历史统计迁到 `internal_usage`，按 `account` 匹配 `accounts[].id`，只列有请求的账号，合并等价绑定。`accounts[].sdk` 新增 `agent_id`、`environment_id` 和 `settings_id`，按前两项匹配官方账号，传 `settings_id` 给 `customer_key.update`，无连接时仍可设置。现有手动 Key 和 SDK 设置 ID 保持不变。

7.109.0 新增 `GET /api/agent-docs/memory/find` 和 `GET /api/agent-docs/memory/file`。`history.find` 用 `q`（MCP 用 `query`）默认查本 agent 的对话和关联文件名。指定 `category=attachments` 查输入，`artifacts` 查输出，`all` 合并。`find` 和 `global` 的对话结果按轮次合并，`turn.question` 和 `turn.answer` 各含最多 600 字原文、`truncated` 和 `hit`，缺失侧为 null。`history.file` 以 `hit` 和从零开始的 `index` 读取文件，默认 base64，按字节 `offset` 续读。文件权限单独校验。引用过期返回 409，不可读返回 403 或 404。`global` 增加 `attachments`。查询结果包含 `complete`、`more` 和 `next_cursor`。`history.search` 默认多词全文，旧的字面匹配改传 `mode=literal`。见[使用示例](../server/src/data/agent-skills/agent-docs/references/memory.md)。

7.108.0 监控读权限可通过 `monitor.resources` 查询磁盘总量、已用和可用字节。macOS 的 `used_bytes` 按总量减可用空间计算，`volume_used_bytes` 保留挂载卷占用。监控页和资源推送使用同一采样。`monitor.breakdown` 新增可选的 `progressive=true`，仅适用于 `kind=disk`。扫描中返回 `scanning=true`、`partial=true` 和已完成的目录。完成后 `scanning` 缺省，`partial` 表示读取受限或超时。详见[磁盘占用](../server/src/data/agent-skills/agent-docs/references/monitor.md#磁盘占用)。

7.107.0 明确 `session.input` 在 Codex 共享引擎准备阶段失败时返回 409 和 `submission=rejected`。提交后回执不确定时返回 503 和 `submission=unknown`，通过原生记录核对。

7.106.0 新增 `agent_config.refresh_catalog`，设置写权限可立即同步官方价目。`agent_config.catalog` 供设置读权限查询本地目录，查询返回 `models` 和 `sources`，同步返回 `sources`，按厂商核对成功时间、过期和失败原因。见[模型资料](../server/src/data/agent-skills/agent-docs/references/sessions.md)。

7.101.1 调整 `agents.environment_id` 的正则表达式，兼容不支持前后查找的模型。`tools/list` 和 `describe_tool` 保留相同的 ID 约束，调用参数和权限不变。见[切换账号](../server/src/data/agent-skills/agent-docs/references/allocation.md#切换已有-agent-的账号)。

7.101.0 扩展 `customer_key.call_content`，签发管理员可核对网关改写前的原始请求与最后一次转发尝试。字段、脱敏和旧记录说明见[查看调用正文](../server/src/data/agent-skills/agent-docs/references/providers.md#查看调用正文)。

7.98.0 起，`codex_account.balance` 和 `claude_account.balance` 可返回滚动额度 `rateLimits`，单一余额 `amount` 可缺省。用量查询成功只说明上游返回了读数，模型调用能力仍需独立验证。

7.97.4 起，网页个人日报按发送人、本地日界计入共享 API Key 的网关回执。按 Engine 分组时合并同一 Key 的授权绑定，`binding_aliases` 记录其余可见绑定。

7.97.4 起，Codex 订阅直连出站统一为官方 Codex CLI 身份并按账号收敛设备指纹，`x-codex-turn-metadata` 保留客户端其他字段、替换全部身份标识。

7.97.3 起，`upstream.detect` 在 Responses 和 Chat Completions 生成验证失败时保留 HTTP 400，返回 `code=generation_failed`、`modelIds` 和带协议与状态的提示。可用 `probeModel` 指定当前列表中的模型重试。成功时通过验证的模型排在首位。

7.97.2 起，Codex 订阅直连可带 `x-codex-turn-metadata`，只传递隔离后的会话、线程和回合标识。

7.97.1 起，客户模型 API 的 Codex 订阅直连支持语言与实验功能偏好，路由提示由网关按最终请求生成。授权范围和 SDK 转发不变。

7.97.0 起，自动运行与手动重跑的定时消息沿用用户给同一 agent 直接发消息时的当前权限。superAgent 可按任务要求派工、创建项目 agent 和跟进原委托。仅收到执行结果通知不产生委托。

7.96.0 起，定时任务运行摘要与详情可通过 `error` 说明已排队后执行失败的换号原因。仅展示与任务所有者、agent、原生会话和失败轮次匹配的固定提示。7.96.1 起，失败时内部保留原 agent 标识。旧记录归档后会话引用为空时，按任务目标核对 agent，其余条件不变。

7.95.0 起，`codex_account.reset_credits` 在订阅额度快照缺少余额且未标明有积分或不限量时返回 `usageCredits.balance = "0"`。详见[消费积分与重置卡](../server/src/data/agent-skills/agent-docs/references/credits.md)。

7.94.0 起，`upstream.detect` 接受每个 Key 独立的 `protocol`（`responses`、`chat_completions`、`anthropic_messages`、`gemini`），省略时自动识别。指定协议验证失败返回 400，不改用其他协议。

7.90.0 起，会话命名和 AI 梦境共用已授权的账号模型。移除 `/api/platform-ai/config` 的读写、模型列表和连接测试四个入口。用「梦境账号模型」查 `memory.dream`，读取 `availableModels` 后可按范围指定模型，省略时使用执行者的授权账号。详见[后台模型推理](agent-abstraction.md#后台模型推理)。

7.89.0 起，`memory.dream` 定时整理与 `pendingOnly=true` 同轮处理所有待查版本，模型按需读取关联正文。指定 `items` 的试跑仍严格限制在所选版本内。未处理的记忆保持待查，参见[梦境](tab-memory-and-knowledge.md#梦境)。

7.87.0 起，用户环境授权沿用 `user.codex_accounts` 和 `user.update_codex_accounts`。列表来自所有注册了独立授权目标的适配器，按 `agent_id` 识别来源。用户及设置读写权限保持不变。提交转发行自身 ID 返回 400，改用该行的 grant_id 更新来源授权。会话切换按返回的模型记录保留 Provider 标识。

7.85.0 起，网页管理员可用 `Prefer: respond-async` 后台安装、更新或卸载程序。具备设置读权限的用户通过 `agent_program.progress` 查询阶段、耗时和结果。见[后台操作与进度](../server/src/data/agent-skills/agent-docs/references/engine.md#agent-程序管理)。

7.84.0 起，`agent_program.list` 同时提供安装来源、占用和可更新状态。`agent_program.install`、`agent_program.update` 和 `agent_program.uninstall` 由具备设置写权限的管理员在网页执行。见[程序管理](../server/src/data/agent-skills/agent-docs/references/engine.md#agent-程序管理)。

7.82.0 起，`codex_account.insights` 和 `codex_account.group_insights` 在项目占比和目录明细中提供可选的 `last_active_ms`。它表示选区内最近一笔已知请求的 Unix 毫秒时间。见[项目占比查询](../server/src/data/agent-skills/agent-docs/references/usage.md)。

## 7.83.0 已有 agent 的账号与模型

用 `agents.environments` 传 `tab_id` 查询可切换账号，追加列表里的 `environment_id` 查询已授权模型。先确认 `can_switch` 和目标的 `enabled`、`can_control`。换号使用 `agents.switch_environment`，传上一步的原生标识、目标账号和独立的请求标识。仅当 `preserve_settings` 为真时可同时省略模型和强度。

`history_mode` 的 `copy` 表示复制并核验原生历史，`fresh` 表示新开并归档，`full` 表示迁移完整公开对话。完整迁移只允许满足引擎迁移权限的管理员本人操作。需要精简或清空上下文时用 `session.switch_engine`。模型快照不会主动探测上游。显式预检按目标能力检查连接或已授权目录。授权撤销、原生绑定变化或会话仍忙时不切换，结果未知时按原请求标识核对回执。

## 知识与梦境的目标项目

`knowledge.dream_settings`、`knowledge.dream` 和 `knowledge.revise` 的 `project_id` 是查询参数。MCP `memory.dream` 与记忆、Skill 的修订动作使用同名顶层字段。`project`、`private-project` 默认来源项目，无项目 superAgent 须指定项目；平台范围拒绝该参数。来源会话只提供身份，不授予目标项目权限。服务端以调用用户、来源委托和功能权限为上限，编辑及梦境读取需项目写权限，永久删除共享记忆另需删除权。个人条目只按本人解析，授权阅读不能整理。执行期间复核权限，目标不可见返回 404，权限不足返回 403，版本冲突返回 409。各项目和范围独立取版本，不在出错时改写来源项目。工作记忆、渠道回执、文件和沙箱不随 `project_id` 切换。示例见 [知识整理](../server/src/data/agent-skills/agent-docs/references/knowledge.md)。

## 回答分项计价

7.61.0 起，按“回答分项模型单价和倍率”查 `conversation.read`。有权读取的对话及实时消息的 `statistics` 中，`conclusion.cost` 和 `interval.cost` 可含 `tariffs[]`。每组记录模型、每百万 Token 单价、倍率、请求数和分类 Token。缺失表示未记录完整费率，金额仍取 `amount` 和 `breakdown`。不增加权限或参数。

## 会话上下文分类

7.60.0 起，`session.controls` 的 `agent.capabilities.contextBreakdown` 标识分类能力。仅原生绑定有效且声明支持时调用 `session.context`。依据 `source`、`method`、`exact` 和 `partial` 区分原生日志、主请求输入与部分历史。权限、错误与口径见[会话上下文分类](context-breakdown.md)。

## 记忆取舍与梦境

7.60.0 起，网页切换 Codex 环境接受列表返回的共享 Key 标识。目标快照为空时用 `session.preflight` 核实可用模型后再切换。Agent 继续使用 `agents.switch_environment`。

7.60.0 起，`session.switch_engine` 的 `brief` 和 `empty` 在新会话就绪后返回，后台归档后删除旧会话。归档期间历史查询可返回 `archive_state=pending`，失败保留原记录。

7.59.0 起，`codex_account.insights` 和 `codex_account.group_insights` 的 API 用量合并各引擎已有的项目回执。查询 API Key 的项目明细传本地日期范围，省略订阅专用的 `dimension`。

7.58.0 起，Agent 更新整段沿用旧正文再前后追加会返回 409。请按原意修订变化的判断，证据放在 `reason`。明确偏好不参与梦境，变更标题须有明确纠正或撤销。梦境按删除后的决策损失复查，`runs[].targets` 列出已查目标及可用的保留依据。

7.55.0 的 `memory.add/update` 可传 `retention`，`requested` 保护用户指定记忆，`skip` 无写入。梦境按版本限定小批次或续查存量，在原作用域和原模式内应用。权限与撤销见[知识整理与恢复](../server/src/data/agent-skills/agent-docs/references/knowledge.md)。

## 上游账号用量

7.50.0 起，`codex_account.group_insights` 按上游和账号分组。使用 `codex_account.list` 最新返回的 `balance_group`，旧分组标识失效后请重查。未标注账号的 Key 单独汇总，余额逐 Key 核对。详见[用量查询](../server/src/data/agent-skills/agent-docs/references/usage.md)。

## Engine 权限

7.49.0 起，`user.codex_accounts` 为共享 API Key 返回展示分组、绑定来源和转发授权指向。权限页按相同上游和凭据合并计数，展开后可按绑定单独授权。详见[分层权限与分享](../server/src/data/agent-skills/agent-docs/references/access.md#分层权限与分享)。

## 会话附件

7.48.0 起，`session.input` 支持 OpenCode、dsh 和 Pi 的图片和文件附件。7.56.0 起，Freehand 也支持这两种附件。用「会话发送附件」查询入口，见[发送图片和文件附件](../server/src/data/agent-skills/agent-docs/references/sessions.md#发送图片和文件附件)。

## 渠道后台回收

7.47.0 起，`notification.list` 的普通通知与计数排除已明确关闭的 agent，保留清理失败提醒。见[站内通知](../server/src/data/agent-skills/agent-docs/references/api.md#站内通知与程序结果已读)。

7.46.0 起，用户可在直接请求或创建后的任务、批次指令中授权回收。渠道项目 agent 用 `agents.reply` 提交结构化清理回执。仅当前关联回传可在原权限范围内验收并保留历史关闭。用「后台回收已授权的临时 agent」查询入口，见[授权、撤销和验收](../server/src/data/agent-skills/agent-docs/references/channels.md#后台回收临时-agent)。

## 账号排名

7.57.0 起，管理员可通过 `codex_account.insights` 按小时查询项目和用户用量。对可访问的单个订阅账号传同一天的 `from`、`to` 以及 `dimension=project|user`、`granularity=hour` 和首尾小时起点 `start_ms`、`end_ms`，不传 `view`。使用小时报表的带偏移时间转换出的 Unix 毫秒，首尾均计入。返回 `view=day`、选区边界和两层排名，按整个选区分摊。沿用账号权限、快照及分页约束。示例见内置 Skill 的 [usage.md](../server/src/data/agent-skills/agent-docs/references/usage.md)。

7.45.0 起，管理员通过 `codex_account.insights` 查询「项目加速请求占比」。本轮和单日排名行可返回 `accelerated_requests`。分母是同一行的 `requests`，不跨层相加。参见[用量查询](../server/src/data/agent-skills/agent-docs/references/usage.md)。

## 远程实例

7.67.0 起，管理员网页加入时校验完整的 80 字符配对码。`POST /api/remote-instances` 通过 `code` 区分配对码或地址错误（400 `invalid_invite`、`invalid_address`）、agent 不可用（403 `agent_unavailable`）、重复配对或达到容量（409 `duplicate_link`、`link_limit`）。500 `pairing_failed` 时先刷新确认保存状态。成功仅表示已保存，双方显示在线才能确认握手成功。

7.66.0 新增 `remote.list` 和 `remote.send`，对应 `GET /api/agent-docs/remote` 和 `POST /api/agent-docs/remote`。使用当前 agent 身份和 MCP 的 `agents.remote_list`、`agents.remote_send`，参数与验收见[远程实例](../server/src/data/agent-skills/agent-docs/references/collaboration.md#远程实例)。跨实例派工以本机选定的 agent 为边界，双方没有通用平台 API 权限。网页 superAgent 发起新任务还须关联当前用户请求。

管理员网页通过 `GET /api/remote-instances` 读取本人的配对和可选 agent，通过同路径 POST 提交 `tab_id`、`label`、`trust=true` 创建配对码，加入时附 `join={address,code}`。通过 `DELETE /api/remote-instances/:id` 撤销。仅实例服务使用 `WS /api/remote-instances/socket`，先校验配对身份，再接收消息。网页管理和内部连接均不开放给 agent 代调。

## 创建与切换引擎

7.76.0 起，项目返回的引擎目录用 `project_default` 标识默认引擎。支持预热且有隐式账号时同时返回 `idle_prepare` 和 `idle_default_environment`。通过 `platform_api.call` 指定 `resource=session`、`operation=launch_models` 和 `query` 中的 `project_id`、`agent_id`、`environment_id`，即可调用 `GET /api/sessions/launch-models`。仅有默认启动权限时模型列表可以为空。参数不完整返回 400，项目或引擎无权访问返回 403，账号不可见返回 404，未提供目录能力返回 409。旧 `scheduled_task.models` 仅为原有 Codex 客户端保留。

普通创建用 `environment_id` 和可选的 `launch_preference`。定时任务选择 `target_type=new` 时用 `new_cli_type`、`new_environment_id`、`new_model_preference`，详见[定时创建示例](../server/src/data/agent-skills/agent-docs/references/scheduled-tasks.md#每次新建-agent)。两者使用相同的模型校验。省略偏好沿用账号默认值，保存定时任务时无效选择返回 400。触发时权限或模型失效会终止此次创建，不能自动换用其他模型。普通创建返回 409 且 `submission=unknown` 时按 `session_id` 查询首条消息是否已提交，避免重复发送。

7.65.0 起，项目 agent 可用 `agents.create` 指定授权项目、引擎与账号。同项目保留父子关系，跨项目建立独立会话并通过委派消息关联。用「查看授权聊天」和「主动发送 QQ 消息」（指定 `method=POST`）发现 `agent_chat.list`、`agent_chat.send`。网页所有者在单个 agent 的渠道通知里按聊天设置接收、回复和主动发送，存量订阅不会自动授权。收发使用授权版本核验，变更或撤销后旧队列不能沿新授权投递。详见[渠道指引](../server/src/data/agent-skills/agent-docs/references/channels.md)。

7.73.0 起，管理员自有项目中由本人创建的 Freehand agent 接收本人自有项目的协作消息（含子 agent 回报）、已授权配对实例投递、本人项目定时任务时，默认以服务账号在宿主机执行，命令自动批准。服务端按每次投递核对来源和项目，普通 API 调用无参数可开启宿主机执行。

7.69.0 起，用「Freehand 默认授权」「Freehand 免审批」或「Freehand QQ 私聊读取桌面」查 `session.input`。管理员本人网页直发默认在自有项目、私人网页和独享 QQ 私聊使用宿主机权限。普通 API、未核实的代发和渠道入站使用沙箱。详见 [Freehand 默认授权](../server/src/data/agent-skills/agent-docs/references/sessions.md#freehand-默认授权)。

7.64.0 起，用「Freehand 宿主机」或「Freehand 沙箱」查 `session.create`。服务端按发送者和项目及 agent 归属自动选择执行模式，客户端不能指定。

7.38.0 支持以 `cli_type=freehand` 新建受管会话。用 `project.list` 查授权的环境和模型，`session.create` 创建，`session.controls` 核对。跨引擎迁移与同引擎换号用 `session.switch_engine`。参见[Freehand 接入与限制](../server/src/data/agent-skills/agent-docs/references/sessions.md#创建-freehand)。

## 会话输入

7.60.0 起，会话、`session.controls` 和引擎目录统一提供 `agent.capabilities.immediateInput` 与 `followUpInput`。用「运行中能否插话」查能力，用「Freehand 运行中插话」查 `session.input`。Freehand 支持同一发送者在当前轮补充文字和图片，不支持下一轮排队。

7.37.4 `session.input` 支持 Pi 运行中由同一发送者插话。参数和响应结构不变。用「Pi 运行中插话」可找到入口，见[会话操作](../server/src/data/agent-skills/agent-docs/references/sessions.md#pi-和-freehand-运行中插话)。

## 客户 Key 的流式响应与调用状态

7.45.1 起，`customer_model.chat` 对直连 Codex 订阅的旧版单条 `ping` 连接和图片能力检测兼容 `max_tokens: 1`。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.44.0 新增账号常驻预热选项 `prewarm` 与实例状态 `accounts[].sdk.state`。7.43.0 起，管理员可通过 `customer_key.list` 发现支持 Codex SDK 的账号。签发或编辑手动 Key 时可指定 `forwarding`，在「官方账号 → SDK」设置内部转发与账号 SDK 资源上限。详见[转发方式与资源限制](../server/src/data/agent-skills/agent-docs/references/providers.md#codex-sdk-转发方式)。

7.42.0 起，手动 Key 可对 Responses 模型调用 `customer_model.chat`。网关转换请求、普通回复与 SSE，沿用模型授权、限额和用量回执。模型列表的 `protocol` 保留原生协议，平台身份不能代替客户凭据。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.41.0 `customer_key.calls` 增加 `client_agent`，管理员可在调用记录中查看、排序和筛选客户端 Agent。未知返回 null。旧记录由签发管理员查阅时从保留的请求补识别。见[模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.40.0 支持签发管理员用 `customer_key.call_content` 按手动 Key ID 和调用 ID 读取已保留的请求和回复。复用网页的鉴权和脱敏快照。列表仍只返回摘要，见[查看调用正文](../server/src/data/agent-skills/agent-docs/references/providers.md#查看调用正文)。

7.38.0 支持按“创建外部 API Key”或“签发模型 Key”查找 `customer_key.create`。签发仍限管理员通过私密渠道操作。

7.37.8 `customer_model.responses` 的 Codex 订阅支持输出上限、旧版函数声明和工具结果转换。上游明确拒绝可选加密推理时可省略后重试一次。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.37.7 `customer_model.responses` 支持 Codex 订阅回合状态。Responses 和 Chat 的上游 429 可携带 `Retry-After`。`customer_key.calls` 的 101 表示上游 WebSocket 升级成功。生成入口继续限定客户凭据或平台管理的本机运行时，见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.37.6 `customer_key.calls` 增加受理校验、网关准备、等待上游响应头和首个流事件计时。管理员可查保留期内的摘要，正文权限不变。旧记录缺失值为 null，详见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.37.5 `customer_model.responses` 和 `customer_model.chat` 请求体上限统一为 64 MiB，区分受理前超限、上游拒绝和并发容量不足，见[模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md)。

7.37.3 `customer_key.calls` 返回脱敏的 `failure_stage`，用于区分订阅授权、建连和结果未知。

7.37.2 `customer_model.responses` 支持用户和客户端工具结果中的内嵌位图，继续拒绝远程地址和文件引用。

7.37.1 订阅用量排名的转发路径显示为「模型 API/Key 名称」，未能关联的用量归入「未识别的 Key」。

7.37.0 `customer_key.calls` 增加脱敏的缓存会话标识和 `view=table` 摘要查询，支持在保留范围内跨页筛选、排序。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

7.36.1 订阅账号用量排名按 `agents` 和手动 Key 名称展示客户 API 转发，见[用量归属](../server/src/data/agent-skills/agent-docs/references/usage.md)。

7.36.0 新增 `customer_key.update`，签发管理员按手动 Key ID 编辑名称、模型、并发、到期时间和三类日限，创建也可限制每日 Token 与预估美元金额。见[参数、用量与超额语义](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。作废仍通过 `customer_key.revoke` 保留历史。

7.35.3 明确 `customer_key.calls` 的 `http_status` 仅表示上游 HTTP 状态。订阅流式请求收到 200 后，无法识别的响应按 `response.failed` 结束。详见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

## 客户 Key 探测成功后提问

7.35.2 的 `customer_model.responses` 支持客户端自定义工具、命名空间、工具查找和内联调用历史。探测只读模型列表。生成请求在受理前校验参数、工具和输入，失败时返回分类错误码。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

## 上游模型探测

7.35.1 在 `upstream.detect` 探测前提示用户纠正遮挡的密钥、残缺的模型 Key 或重复的 Bearer 前缀。HTTP 400 区分列表不存在、格式错误、认证失败和已取得模型列表后的生成验证失败。响应不包含密钥或上游报错正文。

## 删除已撤销的手动 Key

7.35.0 新增 `customer_key.delete`。管理员可在手动 Key 撤销且调用结束后，永久删除该 Key 及其 IP 统计、调用记录和正文。撤销操作仍保留历史。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

## 逐次调用记录

7.34.0 新增管理员查询 `customer_key.calls`，按手动 Key 倒序分页。补录原密钥 `customer_key.restore` 仅限签发管理员通过网页使用。`customer_key.list` 增加 `masked_key` 和 `can_restore`。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

## 模型 Key 详情和调用 IP

7.33.0 将模型网关统一为 `/api/v1`，由 Key 决定账号。旧的带账号路径已移除，替换完整 Base URL 即可，无须重新签发。在 `customer_key.list` 增加 `network` 和手动 Key 的 `can_reveal`。管理员用 `customer_key.clients` 按手动 Key ID 查询 IP、今日和累计调用、模型探测和最近活动。仅签发管理员可用 `customer_key.reveal` 通过私密传输读取仍有效且有密文的 Key。上游探测失败时返回不含凭据的连接或权限提示。见[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。

## 简要压缩前后 Token

7.32.0 为 openCode、dsh 和 Pi 的回答统计和实时进度补充 `first_input_tokens`、`last_total_tokens`。网页归档沿用所有者权限和分隔线字段。可选的 `freshInterestIntervalMs` 指定用户交互后前台页面的续期间隔。见[会话分隔线](agent-abstraction.md#会话分隔线)。

## 同用户检索、工作记忆和协作验收

7.77.0 起，已迁移的 `codex:native` 可作为 `upstreams[].keys[].sources` 的兼容引用。管理员通过 `upstream.update` 编辑共享 Key；原生引用存在时停用、删除或切换到非 Responses 协议返回 409。旧入口直接编辑引用也返回 409。迁移仅由本机维护流程显式执行。

7.75.0 起，`upstream.update` 支持 `fields.modelContextOverrides`。`session.controls` 的模型容量和用量按绑定 Key 与当前引擎限制计算，`official_context_window` 单列。

7.74.0 起，openCode、dsh、Pi 和 Freehand 的 `agents.execution_options` 返回 `environments[].default_model_id`，创建和原地修改使用同一套可用强度。在默认模型支持时，`agents.create` 可只指定 `execution.reasoning_effort`。不支持的组合在启动前拒绝。若启动后无法确认所选设置，保留新建 agent，拒绝投递首条任务。已知配置可直接提交。示例及引擎差异见[选择执行配置](../server/src/data/agent-skills/agent-docs/references/allocation.md)。

7.72.0 起，`POST /api/agent-docs/tabs` 和 `POST /api/agent-docs/messages` 可直接[创建和派工](../server/src/data/agent-skills/agent-docs/references/collaboration.md#派工与验收)。不再因其他子 agent 已回传而返回 `child_cleanup_required`。新请求省略 `retain_child_tab_ids`，旧客户端重试仍按原参数匹配操作回执。批次容量、请求 ID 冲突等检查继续生效。`agents.list` 的 `cleanup_review` 仍供[按需关闭](../server/src/data/agent-skills/agent-docs/references/lifecycle.md#验收后关闭)使用。

7.52.0 新增 Agent Docs 入口，参数与示例见[检索](../server/src/data/agent-skills/agent-docs/references/memory.md)、[工作笔记和使用结果](../server/src/data/agent-skills/agent-docs/references/knowledge-use.md#工作笔记和使用结果)和[批次](../server/src/data/agent-skills/agent-docs/references/batches.md#提前唤醒与验收)。

- `GET /api/agent-docs/memory/global` 按 `q`、`category` 和可选项目或 agent 检索。`context` 用 `hit` 定位，`artifacts` 和 `artifact` 用 `tab_id` 加目录或文件相对路径分页读取。`history.search/read` 新增可选 `tab_id`。跨 agent 查阅要求本人身份、来源可使用个人知识、目标仍可访问，文件另查文件权限。游标只定位，访问时重新授权。
- `GET/POST /api/agent-docs/knowledge/working` 读取和按版本替换工作笔记。`memory.use` 和 `skill.use` 经 revisions 写入 outcome，附可选归档或验收回执。正文版本独立。`memory.search` 可传候选词，响应包含 match。
- `GET /api/agent-docs/meter` 按用量权限返回上下文、子树用量和近期验收。`seal_batch.wake_when` 设置提前唤醒，`read_batch` 返回独立的最终通知和任务区间。`reply.delivery` 保存结构化证据，`POST /api/agent-docs/batches/:id/review` 对本批次已存结果一次验收，按 `request_id` 查回执。

## 梦境检查

7.51.0 支持按范围设置梦境整理模型。`memory.dream` 返回 `availableModels`，开启 AI 后可把选项写入 `settings.model`，省略时恢复自动选择。详见[设置示例](../server/src/data/agent-skills/agent-docs/references/knowledge.md#梦境)。

7.31.0 支持 `dream_command: {"action":"run","pendingOnly":true}` 续查未完成或变化的版本，Skill 变化时仍全面检查。

7.30.3 的 `memory.dream` 按逐条判断统计 AI 检查数。模型漏答的条目会补查，仍然缺少结果的版本计入 `inventory.pending`。可按“逐条精简记忆”发现操作。详见[梦境](tab-memory-and-knowledge.md#梦境)。

## 用户与会话监控

7.30.0 的 `monitor.read` 支持按会话采样。工作区项目列表和侧栏按当前账号的项目所有权筛选，管理员同样适用。平台授权目录和监控仍按各自权限读取。监控首次加载用 `details=none`，展开项目时只采样可见会话，详见[调用示例](../server/src/data/agent-skills/agent-docs/references/api.md#查找和调用平台-api)。

## 账号与引擎选择

7.30.2 统一账号选项的分隔符，例如 `Codex · 研发` 和 `研发网关 · gpt`。显示名称仅用于展示，按返回的 ID 选择账号。

7.30.1 在创建、切换和模型 API 目录中显示上游名称及 Key 名。托管 agent 的 `session.controls` 新增 `account_target.name`，原有 `provider` 及路由 ID 保持不变。

7.29.0 管理员可直接为自己能管理的 API 上游和已登录的订阅账号签发模型 Key。用 `customer_key.list` 选择 `enabled` 的账号，调用 `customer_key.create` 只需传 `account`、`name` 和 `models`。可选的 `daily_limit`、`concurrency_limit`、`days` 分别默认 100、4、30。移除订阅登记接口，旧版网页在刷新前提交的 `authorized:true` 仍可接受。已撤销的 Key 保持失效，按 Key 停用请用 `customer_key.revoke`。网络访问范围不变。

7.28.1 在 `session.controls`、`session.environments` 和 `customer_key.list` 归并同一 API Key 的历史引擎绑定。已签发的手动 Key 保留原访问地址，优先用该行的 `base_url`。

7.28.0 让 Pi、OpenCode 和 dsh 在同引擎内切换账号或 API Key。`session.controls` 的可选 `account_target` 提供当前绑定 ID 和其他可用账号。用 `session.models` 检查目标模型，在 `session.switch_engine` 中保持来源和目标引擎相同并指定另一账号。空目录或不可用的目标不能提交。详见[切换流程](../server/src/data/agent-skills/agent-docs/references/engine.md)。

7.27.0 在 `customer_key.list` 新增 `internal_keys`，按账号汇总内部 Key 的本机地址、可用模型、当前连接的 agent 和用量。该列表只提供元数据。原有 `keys` 仅含独立签发的手动 Key，新增 `concurrency_limit`。创建时可传 1–8 的整数，省略时和已有 Key 一样默认为 4。参数无效返回 400，超出并发返回 429。撤销接口只接受手动 Key，内部记录 ID 返回 404。

7.26.1 起，dsh 通过 DeepSeek Harness SDK 创建托管会话。用 `project.list` 读取可用来源，创建时传 `cli_type=deepseek`。平台设置仅返回当前支持的键，写入时忽略已停用的键。

7.26.0 增加[客户模型 API](../server/src/data/agent-skills/agent-docs/references/providers.md#客户模型-api)。管理员用 `customer_key.list` 查看账号地址和 Key 的模型、日限、到期时间、累计用量及撤销时间。最多返回 1000 行，优先返回未撤销且未到期的 Key，再按创建时间倒序排列。时间戳使用 Unix 毫秒。`customer_key.create` 仅用私密传输，返回 `{id,secret,base_url}`，达到 1000 个有效 Key 返回 409。结果未知时先核对列表，不能恢复密钥时撤销后重新签发。`customer_key.revoke` 按 ID 幂等撤销，成功返回 `{ok:true}`，未知 ID 返回 404。客户推理接口单独使用客户 Key，不开放给平台工具调用。

7.25.3 修复 openCode、dsh 和 Pi 的实时额度耗用展示。按「实时额度耗用」查找 `conversation.read`，用 [逐步用量](../server/src/data/agent-skills/agent-docs/references/sessions.md) 核对每步回执和整轮统计。沿用现有会话读取权限。

7.25.2 的 `codex_account.insights` 纳入共享订阅网关回执。按账号返回的实际额度窗口计算本轮起点。查询参数与访问权限不变。

7.25.1 修正共享订阅账号的会话显示名和推理强度。会话的 `agent_account_label` 使用账号原名。openCode、dsh 和 Pi 未指定强度且模型支持调整时，`session.controls` 返回 `effort=default`。通过 [agent 设置](../server/src/data/agent-skills/agent-docs/references/allocation.md#修改已有-agent-的模型)核对生效值和待应用值。

7.25.0 起，授权对话 WebSocket 的快照和增量状态可带 `write_preview`。按「实时预览文件写入」查找，读取、替换和清除规则见 [WebSocket](../server/src/data/agent-skills/agent-docs/references/socket.md#实时预览文件写入)。不增加写权限。

7.24.0 起，创建 agent 时一次选择账号或 API Key。先通过 `project.list` 找到目标引擎。Pi、OpenCode、DeepSeek Harness 的 `agents[].launch_providers` 按当前用户授权提供可选来源、模型和可选的 `reasoning_efforts` 映射。Codex、Claude 分别从 `codex_account.list`、`claude_account.list` 获取环境。Codex 的 `can_control` 表示可控制环境，Claude 的 `launch_models` 表示已知的创建模型。

`api_key_id` 是跨引擎匹配同一来源的不透明标识，订阅也可返回该标识。提交目标引擎实际返回的 `environment_id`，模型和推理强度按该环境的可用值填写。禁止从匹配标识拼接环境或推断凭据。无权使用、已停用和不支持的选择由服务端拒绝。模型代理只供本机运行时使用，平台 API 不提供订阅令牌。

## 统一调用契约

通用 JSON 端点按实际注册的 HTTP 方法和路由建立索引。接口详情里的 `request` 以字段名为键，`in` 指明 path_params、query 或 body，`required` 表示无条件必填。空对象表示无入参。条件要求由接口说明与业务校验确认。`output.path` 为 data 或 result.data，`output.fields` 列出可用的顶层字段，实际返回随状态和权限变化。

`agent-docs-json-contracts.ts` 复用路由定义，补齐输入位置和输出字段。新增 JSON 路由必须登记。目录、单次调用和批次使用同一动作索引。未知查询键返回带 fields 的 400。GET 与只读工具支持 select，按已授权结果裁剪后再核算批次预算。写操作与回执不裁剪。选择字段减少传输到模型的内容，业务查询本身仍应限制范围。

普通用户请求经 authHook 解析身份。目录与实际调用共享 routeDenial 的功能限制和目录读取规则。agent 凭据、API Key 与定时程序各有权限上限。内部委托只在一次请求的异步上下文中有效，绑定方法与目录模板或内部 URL，不签发浏览器会话。动态资源、所有权、授权级别及撤权后复核留在业务服务。公开探活、登录、签名回调和分享凭据保留各自入口。

## AI 高频查询

单个订阅账号的 `codex_account.insights` 从已发布的内存快照读取日报和本轮排名。`report_pending=true` 时等待下一次发布。传 `dimension=project` 或 `dimension=user`，按项目展开用户或按用户展开项目。旧的模型维度请求返回 400，逐笔计价仍使用原模型。身份和权限在读取时检查。跨版本分页返回 409，调用方应从第一页重读。

`codex_account.insights` 与 `codex_account.group_insights` 支持 `view=periods`，按 `granularity=day` 或 `hour` 返回快照内的日期或小时汇总。读取最近几小时可指定 `limit=5`，用 `select` 选取 `usage.rows.hour`、`usage.rows.tokens.total_tokens`、`usage.rows.actual_quota`、`usage.partial` 及 `usage.version`。未知额度保留 null。version 为 null 时还没有快照，不能据此判断为零用量。查看项目时去掉 view，按 from 和 to 限定日期。版本仅对同一视图和范围有效，409 时从该视图的第一页重读。

需要同时查看趋势和占比时，给 `view=periods` 加上 `include_rankings=true`。无日期筛选的首页可附带 `usage.rankings`。若缺少该字段，再请求占比视图。管理员可以给同一账号或余额分组传 `view=rankings`。它从同一份快照按项目汇总，`usage.rows` 的每行含 `kind=project`、`key`、`label`、可选 `path`、`tokens`、`amount`（美元）、`api_amount` 和 `quota`。允许按日期筛选，或用成对的 `start_ms` 和 `end_ms` 选择时段起点，包含两端。日标签按 UTC 零点换算。默认每页至多 5000 项，显式 limit 在 1–100 之间。用同一视图和筛选参数携带 version 和 offset 续页。改变快照或范围返回 409，项目条目超过 25 万返回 413，并发范围查询繁忙返回 503。

`codex_account.read` 每次获取登录身份与运行配置，安装探测及文件配置后备值最多复用 10 秒。显式 `refresh=true` 重新探测并刷新模型，单选 `details.id` 仍跳过探测。`monitor.breakdown` 的 CPU 与内存排序复用 5 秒内的采样，`refresh=true` 请求新采样。

今日用量在授权后按用户、角色、统计日、时区、分组及引擎可见性复用结果。缓存只在同一数据库连接生效，最多 32 项，单项上限 512 KiB。数据库变更或超过 30 秒均重新计算，事务内跳过缓存。

`projects.running` 通过 `GET /api/agent-docs/tabs?view=running` 扫描有权读取的项目 agent。定时任务无名称筛选时共用按页取 ID 的摘要查询，通用列表最多 100 条，专用工具列表最多 50 条。

`platform_api.call` 接受 resource 与 operation 组合，或单独提供明确的 endpoint_id。两种方式都检查当前授权并使用同一接口 ID 和参数登记回执。暂停、恢复按选择填充固定正文，拒绝附带编辑。默认浏览一次返回最多 64 个资源名。检索完整短语命中时只保留精确命中的候选。

文件移动与更名共用 `POST /api/files/move`，可同时传 dest_dir 和 new_name。复制用 dest_dir。暂存状态通过 `PUT /api/git/index` 的 staged 设置，状态栏通过 `PUT /api/settings/statusline` 的 installed 设置。注册 agent 描述用 `GET /api/agent/capabilities?view=agents`。

受管 Agent 使用已加载的 MCP 工具直接执行所需动作。`agent-docs` 提供工具用法、调用示例和备用命令，也能按需查找其他已发布的接口。各入口都遵守当前用户、项目和 agent 的授权范围。用户在平台上有权手动完成的操作，应有能用同一用户身份执行的 Agent 入口。能力目录既要能定位操作，也要给出可执行的调用方式。

MCP 按 Agent 需要完成的任务开放操作，例如查 agent 进展或读项目记忆。同一工具可以复用多个后端接口。工具的英文说明交代用途、关键参数和返回值。接口目录负责登记哪些入口可供 Agent 调用、需要浏览器会话或仅在平台内部使用。是否注册为 MCP 工具以 Agent 的实际任务为准。

## 目录和分页边界

启动路由与插件纳入同一注册覆盖测试。版本检查和更新命令仅提供读取，服务重启与本机网络信息保留在网页，公开搜索、详情和调用均排除这两条路由。其他内部协议可按 ID 查看边界，不能通过目录调用。渠道目录与受管 agent 使用相同的实时功能权限上限。

项目待办按创建时间及行号倒序，用上一页的 `next_before` 续读。仅在当前可见项目及筛选范围内解析锚点，失效返回 409。定时任务和运行记录默认返回分页摘要，完整视图显式指定 `view=full`，详见[运行结果](../server/src/data/agent-skills/agent-docs/references/run-results.md)。两种列表先按任务所有者与当前项目授权筛选，再分页，渠道任务按本人归属保留。撤权后按项目过滤与查询运行记录返回 404。批量完整结果按大小共享 10,500 字节，回执外壳另计，按输入顺序返回。缩略项只对读取操作单独重查，写入先查原回执。

## 工具参数与回执

7.70.0 起，`tools/list` 只发布直接工具的动作枚举、全部字段及类型、字段约束和关键提示。已知参数仍可一次调用。依赖清单做本地组合校验的客户端，应改用 `platform_api.describe_tool` 传 `tool` 读取含 `dependencies` 的完整定义，或加 `tool_action` 只取单个动作。清单与详情来自同一份定义。服务端对直接调用、批量调用和按需调用继续执行原有的动作与权限校验。

受管 MCP 和渠道使用同一套工具说明。工具以 `action` 选择操作，每个动作的必填字段和可用字段在同一处定义，用于生成公开参数说明并校验 MCP、渠道与批量调用。字段说明标注 ID 的来源和取值条件。带批次或 `direct_reply=true` 创建 agent 必须提供首条消息，带这两项之一派工必须使用 `intent=task`。切换环境的模型和推理强度成对传入。反馈线索与完整记录使用互斥字段。动作分发复用路由的业务参数校验。工具参数校验失败时返回结构化的 `fields`。具体业务接口的 400 可能只有 `error`。通用读请求可传路径、查询参数与 select，结果在 `data`。写请求带独立 `request_id`，按 `result.status` 核对，创建待办成功后取 `result.data.task.id`。Skill 入口按用户任务索引动作，参考文件保存完整示例，Python 备用客户端复用同一个请求契约。

7.39.0 起，所有平台工具都能用 `platform_api.describe_tool` 加 `tool` 和 `tool_action` 读取单个动作的参数定义、`example` 和调用方式 `via`。只查调用写法可用 `select:["example","via"]`，已知参数直接调用。省略动作仍返回完整工具定义。示例从动作必填项和静态样例值生成，回归测试逐项校验完整和单动作定义。字段错误附加 `usage`，含示例和相关字段提示，未知动作返回可选动作。示例使用虚构值，无需读取实际用户数据。常用平台工具直接声明，包括 `feedback`。只有归档和定时任务用 `invoke_tool` 传原工具名和参数。独立调用、按需调用和批量调用共用动作校验和业务权限。 [调用示例](../server/src/data/agent-skills/agent-docs/references/mcp.md#按需加载工具)

| 场景 | 调用约定 |
|---|---|
| Codex agent 只换账号 | `agents.environments` 给出当前原生会话 ID 和可控制的环境。`agents.switch_environment` 用该 ID 锁定来源，平台从原生会话取得模型和推理强度，确认目标可用后复制历史并切换。显式覆盖时同时提供 `model` 和 `effort`。 |
| 批量工具调用 | 复用单项工具的参数。结果保留输入位置、可用的请求 ID 和状态。`returned` 表示接口已经返回，是否应用由业务回执说明。拼错工具名时只拒绝该项。截短的消息保留可用的状态和错误码，按各动作的回执语义核对。 |
| 企微通知续接 | 用原消息 ID 和已送达通知的路由 ID 绑定当前输入，入口本身检查关联与权限。 |

## 消息渠道 AI

网页 superAgent 和外部消息渠道使用受管 agent MCP 的同一组工具定义、参数校验和执行路由。渠道收到消息后核对绑定的用户，每次工具调用再次校验用户、绑定和所需权限。工具调用来源由服务端传递，网页请求不能声明自己是渠道对话。

- `projects`、`platform_api`、`scheduled_tasks` 查询和执行平台操作。定时任务默认发送到当前项目 agent 或当前绑定的渠道会话。任务可以用会话 ID 指定本人可写的其他目标。渠道任务的 `project_id` 为 `null`，在同一个原生会话执行并沿用回复路由。通过渠道创建的项目任务在单项和批量调用中都关联发起对话，用于结果通知。
- `skill` 可读取内置、平台和个人 Skills。读取某个项目的已发布 Skill 或记忆时可明确传入可访问的 `project_id`。文件预览返回 `content:null` 时，按 [Skill 下载回执](../server/src/data/agent-skills/agent-docs/references/knowledge-use.md#下载-skill-资源) 使用现有的受管原字节下载入口。
- `memory` 与 `skill` 使用 `access`、`grant`、`revoke` 管理自己个人条目的读取授权。获授权的条目通过搜索或目录返回 `owner_id`，读取时带回该值。浏览器和 Agent 接口使用相同的条目归属与项目权限校验。
- `history` 默认查询当前 agent 的归档。服务端按绑定的会话身份执行权限校验。旧网页对话和任务在 SuperAgent 的「通知记录」只读展示。`GET /api/platform-ai/conversations?scope=platform` 列出历史，`GET /api/platform-ai/tasks` 返回历史任务，`GET /api/platform-ai/deliveries` 返回当前用户的投递状态。旧网页输入与停止跟踪接口已移除。
- 「Agent API」中的能力目录使用 `GET /api/platform-ai/tools` 返回的 `catalog_version` 和 `endpoints`。新请求通过原生会话和 MCP 处理。
- 渠道连接和身份绑定由用户在平台页面配置。个人连接管理需要 `channels:write`，服务端检查所有权和绑定归属。共享渠道与跨用户绑定仍检查平台设置及角色写权限。原话转发、图片送达、进展摘要和结果订阅沿用渠道投递流程。已有渠道回合中记录的旧工具名仍可恢复回执。新模型回合通过 `platform_api` 查找通用接口并执行。
- 渠道 superAgent 用 `GET /api/agent-docs/channel-notices` 获取当前输入 ID，用 `POST /api/agent-docs/channel-update` 提交 request_id、message_id、text。仅允许当前 QQ 或企微输入，返回排队回执。派工 messages 和带初始任务的 tabs 可按用户要求指定 `direct_reply:true`。项目回传与智能定时事件送入同一个 superAgent。派工需要当前用户输入。服务端自动关联原用户消息，调用者无须传递来源标识。只有可追溯到同一会话原用户输入的委派回传或批次才能继续协作。普通项目通知、定时结果及未匹配的事件仅可通知用户，发消息、创建 agent、开批与封批均返回 403。原聊天回复独立校验，其他后台写入继续受限。事件最终答复直接面向用户，静默用 `NO_REPLY`，已用 channel-update 发出的事件不会再发一次。后台评估收到明确的发送保护拒绝时，具备会话新开权限的渠道 agent 可在简要压缩后以原汇报标识继续评估。评估失败时协调 agent 保留原结果和失败原因。
- 批次进展及阻塞可提前触发协调，结果直接入收件箱。批次收齐或到达时限后以批次 ID 串联一份汇报和一次评估，超时项在这次汇报中注明，到期汇报排队后的迟到结果单独协调。需要立即决策的阻塞单独优先排队。评估和送达前均检查批次结果来源的访问权限。 [渠道批次](../server/src/data/agent-skills/agent-docs/references/batches.md#回传与汇总)
- 网页 superAgent 输入、原生渠道普通进线和直发已有项目会话各有入口。核对目标会话的发送保护和原生接收见 [渠道工作流](../server/src/data/agent-skills/agent-docs/references/channels.md#渠道-agent)。
- 企微引用项目提问时，以通知的原生会话、轮次和问题 ID 核对待答问题，通过会话输入路径提交结构化回答。旧通知缺少路由轮次时，只有原通知记录与当前待答问题匹配才可恢复投递。


## 已接入的项目和定时任务工作流

| 工作流 | 操作 | 工具与后端入口 |
|---|---|---|
| 项目发现 | 按名称找项目、获取项目 ID 和描述 | `projects.list` 和 `projects.read` 复用项目列表和详情接口，无活动 agent 时也可查找。 |
| 项目待办 | 读取、创建、更新状态 | `platform_api` 调用 `GET /api/tasks`、`POST /api/tasks` 和 `PATCH /api/tasks/:id`。读写分别核对平台和项目权限，创建必须指定项目。 [调用示例](../server/src/data/agent-skills/agent-docs/references/api.md#项目任务) |
| 定时任务查询 | 查看设置、下次执行时间、最近运行记录 | `scheduled_tasks.list`、`read` 和 `runs` 读取本人在授权项目和渠道会话中的任务。 |
| 定时任务管理 | 创建、调整、启停和手动运行 | 复用定时任务接口。同一会话可关联多个任务，发送请求按会话串行提交。MCP 和 Python 共用按 `request_id` 查询的操作回执。 |
| 跨项目共享知识 | 搜索或读取明确指定项目的记忆、Skill 及文件 | `memory` 和 `skill` 使用 `project_id` 选择目标项目并重新校验权限。本人对目标项目有写权限时可按 `history` 回查保留版本。 |

用户在网页按权限跨项目和 agent 搜索。agent 默认用 `history.find`，用户指定或任务需要时通过 `history.global` 查本人各项目及 agent，按返回的标识读取。服务端也为通用 API 的原生历史、简要上下文、历史输出及对话流核对来源。其他 agent 的状态、协作摘要和主动回传的消息继续按原有权限提供，不能用协作入口翻阅更早的记录。

agent 协作和近期进展、项目与平台记忆、Skill 目录与文件、同用户对话及制品已有 MCP 工具。账号配置、权限变更、浏览器布局、文件等网页能力可按目录使用同一用户身份调用。首次初始化、登录和退出浏览器沿用原交互。运行时上报和后台签名回调标为内部入口。

`agents.list` 和 `agents.read` 用 `state` 表示当前执行状态，用 `session_status` 表示会话生命周期。执行状态由原生引擎提供。缺少执行证据时返回 `unknown`。在网页 API 中，`GET /api/sessions?view=full` 提供 `agent_runtime.state`，`GET /api/sessions/:id/conversation` 提供 `runtime.state`。两者用同一规则验证原生执行进程。

查看原生子 Agent 状态使用 `GET /api/sessions/:id/native-children`，通过「查看 Codex 原生子 Agent」查找。使用父 agent ID，可传 `child_id` 查看已验证的后代回复。接口需要 `agent_api` 读取权限和父 agent 所属项目、环境的访问权限。原生子线程由宿主分配，不能作为平台协作接口的目标 agent。

7.54.1 在 `platform.settings` 和 `platform.update_settings` 标注 `app_font_family` 与 `app_font_size` 的历史兼容用途。当前网页按账号在浏览器本地保存字体和字号，详见[外观设置](platform-appearance.md)。

7.60.0 起，普通协作消息按当前输入能力即时投递。目标空闲时所有受管引擎可以接收。忙碌且不支持插话时，向原任务发出的回复仅保存到收件箱，返回 `stored` 和 `wake_status=not_attempted`，不自动唤醒或排队。其他新输入明确拒绝。`can_receive` 描述当前新输入能力，回执按原委派和当前权限校验。批次与渠道仍走各自流程。

7.54.0 起，`agents.send` 和 `POST /api/agent-docs/messages` 的直接投递统一即时提交。旧客户端需删除 `after_current_turn` 字段，传入任何值均返回 400。查询 `agents.list` 时改用 `can_receive`，已移除 `can_queue_follow_up`。历史 `queued` 回执可继续查询。批次回传仍按批次汇总。网页输入、定时任务和渠道进线沿用各自规则。见[投递机制](../server/src/data/agent-skills/agent-docs/references/messages.md#投递机制)。

协作发送请求在单实例内最多同时处理 4 条普通投递，待处理和正在处理的普通投递合计最多 32 条。向同一 agent 发送的消息按接收顺序处理。超出队列容量的目标收到明确的 `rejected` 回执。发送过程中可以查询原 `request_id`，读取已经生成的逐目标回执。

打开项目或 Channels agent 对话工具栏的「定时任务」，可查看当前 agent 的任务表格。每行可查看计划、最近结果和脚本。程序使用 Linux bubblewrap 或 macOS sandbox-exec 隔离。每天和每周可设置多个时间，示例见[定时程序](scheduled-programs.md)。具备写权限时可在弹窗内执行、复制、编辑、启用、停用或删除任务，保存后返回任务表格。agent 内编辑的投递目标固定为当前会话。已发送的定时输入显示为对话卡片。WebSocket 的 `scheduled-task.changed` 仅通知任务所有者刷新任务资料和运行记录。

定时任务运行记录保存派发结果。`success` 表示已发送，`queued` 表示已进入后续队列，两者均计入成功派发次数。原始派发与后续执行证据分开保留。按运行 ID 查看 `execution`（输入、轮次与最终消息标识）、旧版历史 `observation`、程序的 `business_level` 及渠道发送状态 `deliveries`。旧记录或暂时没有可靠关联时，回查目标会话，不推断已完成。

`POST /api/scheduled-tasks/check` 校验完整草稿并预览计划时间，沿用创建时的目标规则和权限。通用 POST 带独立请求 ID。参见[定时任务](../server/src/data/agent-skills/agent-docs/references/scheduled-tasks.md)及[恢复路径](../server/src/data/agent-skills/agent-docs/references/run-results.md)。

开始条件「目标 agent 空闲」在托管会话中读取 Agent 运行状态。目标正在执行、等待交互或有已知待处理输入时，空闲条件不成立。状态无法确认时暂缓派发，按该任务的跳过或等待配置处理，并在任务详情中说明原因。

网页跨项目查看 Skill、记忆和梦境时，使用 `GET /api/skills/workspace` 读取目录，使用 `GET /api/knowledge/workspace` 读取知识首屏或梦境摘要。两者仅限浏览器，`project_ids` 每批传入 1 至 8 个不重复的项目 ID，以英文逗号分隔。知识入口还需要 `scope=project|private-project` 和 `view=skill|memory|dreams`。每个项目单独核验权限，结果按输入顺序返回 `data` 或 `error`，梦境要求写权限，旧草稿要求恢复权限。目录响应中的全局目录只返回一份。知识列表后续分页仍走单项目入口。agent 按项目使用 `skill` 和 `memory` 工具。

Dashboard 一键永久关闭 agent 时，服务端在受理请求时删除其目标定时任务和分享链接。该模式使用浏览器登录，详情可在目录以「一键关闭并永久删除 agent」查找。保留历史的停止并关闭、项目历史清理及 agent 协作仍检查启用的关联任务。协作接口返回 `scheduled_tasks_enabled` 时，停用任务后使用新的请求 ID 重试。

## 搜索和写回

MCP 的 `history.search`、`memory.search` 和 `skill.search` 默认每页返回 3 条精简结果。历史保留消息 ID、角色、文本和偏移，知识保留标识、作用域、类型、标题、版本、读取次数和适用的所有者与偏好信息。显式指定 `limit` 返回完整摘要，`select` 直接选择授权结果的字段。按完整标题直读走原有正文规则。翻页沿用相同筛选，保留游标和 `body_search_limited`。HTTP 直调仍默认返回 12 条历史预览或 5 条知识摘要。

新归档在加密索引中保存字符过滤信息，候选消息必须再核对原文。无过滤信息的旧消息直接核对原文。按时间倒序找到足够结果后停止，返回页内仍按时间正序排列。当前记忆的正文检索文本随加密目录更新，启动时按需预读旧目录。未建立索引的条目每个作用域单次最多补查 48 条。

启用归档加密的服务在原数据库的 `knowledge_writeback` 表中记录加密增量，和现有连接共用 WAL 与 NORMAL 同步设置。内存中的新版本立即生效，后台按作用域合并正文和目录，先保存恢复日志，再同步正文和索引，最后清理已完成的增量。进程重启先恢复未完成的文件操作，再按版本重放增量。机器断电可能丢失尚未同步的最近事务。备份和恢复需一起处理数据库、WAL、知识目录与已有归档密钥。

写入和读取当前版本可返回 `item.persistence`。该作用域还有待写文件时返回 `queued`，写回失败等待重试时返回 `retrying`，无待写文件时为 `synced`。按标题直读时该字段位于 `items[0]`。累计待写达到 512 笔、32 个作用域或 32 MiB 时限制新增，繁忙返回 503，沿用原 ID 重试。永久删除先等待之前的变更写回。未启用后台写回的独立工具沿用文件恢复日志。

## 自动精简记忆

新会话的启动目录每个作用域最多列出 20 个记忆标题。项目作用域标题预算为 1,200 字符，平台作用域为 650 字符。全部有效记忆仍可按权限搜索，正文按需读取。项目达到整理阈值时有写权限的 Agent 仍可看到完整有效条数和当前阈值。

`GET /api/agent-docs/knowledge` 可在首页传 `kind=memory`、`scope`、完整标题 `q` 和 `read_match=1`，等价于 `memory.search` 的 `read_match:true`。唯一完整匹配会重新核对条目权限和版本并返回一个带 content 的条目，计一次读取。重名或部分匹配返回普通列表。无匹配不自动读取。

`POST /api/agent-docs/knowledge/:scope/revisions` 的个人记忆 write 可选 `preference_signal`。操作 observe 只需现有偏好的 item_id、kind、base_revision、request_id、reason、support 或 conflict 信号及可选 message_id，不改正文。MCP 入口为 `memory.observe`，等价重试沿用请求 ID。共享范围不接受偏好信号，版本或证据冲突返回 409。[个人偏好](tab-memory-and-knowledge.md#个人偏好如何生效)

`memory` 写入可在回执携带 `memory_maintenance`，包括当前写入作用域、有效条数和阈值。常规维护由梦境处理，手动整理时核对同范围候选。使用 `memory.merge` 原子更新一个已发布条目并归档来源。个人来源必须属于当前用户且逐条授权名单一致。没有可合并的条目时，`memory.defer` 用原阈值和原因提交提升。两个动作和 Python `write-knowledge` 共用 `POST /api/agent-docs/knowledge/:scope/revisions` 及原写权限。 [自动精简步骤](../server/src/data/agent-skills/agent-docs/references/knowledge.md#自动精简同主题记忆)

受管 Codex 对话提交可在后台恢复绑定引擎上尚未加载的原线程，轮后投递沿用原输入标识。派发后结果未知时查询原回执。该流程也适用于后台 Channels 汇报。 [渠道调用说明](../server/src/data/agent-skills/agent-docs/references/channels.md#渠道-agent)

同一委派的 `result` 按 `reply_to` 在写入时去重，适用于即时回传、协作批次和渠道。原回传已存储、已提交、已排队或结果待确认时，重复请求使用新 ID 会收到 `result_already_reported`。同 ID 同参数重试复用回执。详见[消息回传](../server/src/data/agent-skills/agent-docs/references/messages.md#收件箱与回传)。

`memory.search` 与 `skill.search` 跨范围按相关性排序，收到 `next_offset` 后以 `offset` 翻页。`memory.read` 使用 `history: true` 查看可恢复的普通编辑和合并前版本，可按版本读取并通过 `memory.restore` 恢复。[恢复合并前的记忆](../server/src/data/agent-skills/agent-docs/references/knowledge.md#恢复合并前的记忆)

## Agent 改进反馈

`feedback` 通过 MCP `tools/list`公开。`record` 提交 `happened`、`impact`、`evidence`。主动反馈前先补齐并复核交付，再依据[反馈触发条件](../server/src/data/agent-skills/agent-docs/references/agent-feedback.md#任务结束前主动反思)判断是否有可复用改进的证据。未传 `request_id` 时用来源和三项正文生成可重试的键。完整 `entry` 仍可用 `request_id` 创建，或用 `record_id` 和 `base_revision` 补充本人可访问的记录。

用户请求或用户配置的定时任务决定查询范围、处理动作和交付要求。`feedback.list` 默认按创建时间筛选，传 `time_field: "updated_at"` 可按最近变更时间筛选并分页。`feedback.read` 读取正文与版本，`feedback.verify` 用 `record_id`、`base_revision`、`review` 补充复验证据，`record` 也可附 `review`。列表可传 `state=open` 或 `resolved`，过滤后空页仍要检查 `next_before`。用户授权清理时，使用本人记录的当前版本调用 `feedback.delete`。参见[反馈操作](../server/src/data/agent-skills/agent-docs/references/agent-feedback.md)。

`GET /api/sessions/:id/feedback` 是会话创建者的浏览器入口。目录标记为 `transport:user`，通用调用返回 422。agent 经授权整理反馈时用独立的 `feedback` 工具。返回当前原生会话的近期卡片摘要。带 `record_id` 时读取一张卡的正文。卡片通过现有实时连接接收变更信号，正文在点开详情时加载。MCP 继续使用 `feedback`。


## 按人分享个人会话

查 `agent.access` 与 `agent.grant`。当 `GET /api/sessions/:id/access` 返回 `requires_review=true` 时，创建者确认摘录后，通过 `PUT /api/sessions/:id/access/:userId` 提交 `level` 和 `shared_history`。接收者用自己的账号访问返回的 `shared_session_id`，读取正文或在具备写权限时提交 `initial_input` 启动独立对话。平台工具按接收者、独立 agent 和当前授权复核身份。降为只读后工具授权失效，撤销后独立对话进入清理队列。[操作示例](../server/src/data/agent-skills/agent-docs/references/access.md#分层权限与分享)

## agent 共享链接

| 权限 | 接收方可执行的操作 |
|---|---|
| 只读 | 打开同一个工作 agent 的分享页，查看基本信息和当前对话，可向前翻页、预览图片及下载对话附件。 |
| 可提问 | 读取对话，并在原会话可接收时发送文本问题，遵守现有发送保护。 |

agent 创建者和管理员可在其现有权限范围内管理链接。工具栏的「共享链接」打开居中表格，每行一个链接，通过「新增链接」选择权限和到期时间。链接有效期默认为 24 小时，可缩短或延长至最多 30 天。每个 agent 最多有 20 个有效链接。到期和撤销即时停止授权。SQLite 只存链接的哈希，平台启动及每小时清理过期凭据，删除 agent 记录时由外键回收。创建和撤销事件记录链接 ID，供管理者核对。

管理 API 使用现有用户权限。链接凭据放在 URL fragment，由共享页通过请求头提交给专用入口。该凭据授权单个 agent 的对话正文、消息附件与可选提问。共享页复用原对话的主题、消息、输入栏和阅读工具。正文自动填满可用宽度。桌面端可从右侧目录预览并跳转到已加载的对话。`GET /api/tab-share` 返回平台主题 `theme`、访客可读的对话正文和消息附件标识。共享页通过 `GET /api/tab-share/attachment` 读取附件，使用同一 Bearer 凭据，并在 `X-Tab-Share-Attachment` 请求头中传入标识。服务端逐次核对链接与会话绑定，附件超出该链接的范围或无法读取时返回 404。自动注入的上下文及上次会话的接续摘要仅供原会话使用。每次请求核对创建者仍具备 agent、项目和环境访问权。等待提交的提问在进入原生接口前重新核对授权。创建响应包含一次性链接，Agent 通过目录的敏感传输入口保存，列表只返回元数据。

## 今日用量

项目和个人用量独立统计。同轮追问优先按唯一确认的发送人和项目计入，项目所有者不代替发送人。输入记录不全时，仅当账号、原生会话、轮次、请求、时间和五项 Token 回执相符，且原会话绑定与登记项目目录或 superAgent 专属目录一致，才补计给会话用户。多人混用、跨项目、失败、重复关联或无绑定时保留待确认。补计不改变账号总额和平台已确认发送量。管理员展开「今日用量 → 项目金额核对」可查看 reconciliation.projects。它按有权查看的账号及已登记项目列出当日可逐笔核对的订阅请求，按同一时段核对 total_usd = mine_usd + others_usd + pending_usd，requests 为已核对请求数，pending_requests 为其中发送人待确认的次数。别名目录匹配同一实际路径时合并，归属不明的部分不计入个人。同一天使用多个 Codex 订阅账号时，汇总的 estimated_quota_percent 为 null，quota_by_engine 只列出本人可见且有用量的订阅账号，每项含 environment_id、name 和 estimated_quota_percent。例如两个账号分别消耗 12% 和 3%，逐个显示，不相加。未知显示「—」，已确认零消耗显示 0.00%。Codex 的公开美元估值按每次请求的模型、速度和输入长度选择价目表档位，再按会话、用户、项目、日期或小时汇总。Fast 费率已含速度倍率，原始 Token 数保持不变。订阅积分按独立的积分表估算。

网页对话阅读工具栏通过 `GET /api/auth/me/daily-usage` 读取当前用户在 IANA 时区中的当日汇总。计入本人原始请求和同一 Engine 内可追溯到本人绑定的原生子代理新增请求，排除继承记录。查询单个 agent 及下属累计用量使用 `GET /api/sessions/:id/tab-usage`，包含已确认的原生子代理。居中明细窗口使用 `group_by=model|project|engine` 获取三个层级的用量和按币种计价。三种分组的 superAgent 虚拟项目（`key=virtual:superAgent`）保留原 `children`，并提供按渠道类型分组的 `channels`。有 `agent_api` 读取权限时，渠道可通过 `agents` 进一步按本人侧栏的会话拆分，网页显示平台 agent 名，外部渠道显示机器人名和会话名。agent 的 `key` 仅在本次响应内使用，`children` 为其余统计维度。无法匹配的明细保留匿名。每层优先选择 `channels` 或 `agents`，缺少该字段再取 `children`，不能重复相加。历史归属优先使用原始绑定，归属缺失或访问权失效时计入未归属分组。`include_engines=true` 继续提供已授权 Engine 的平面汇总。订阅 Credits 按参考 USD 显示，单个 Engine 的预计周额度耗用按当天观察值及用户金额占比分摊。用户拥有多个订阅 Engine 的当日请求时，摘要的额度百分比为空。Engine 行的当前余额复用 Provider 的周额度或 API 钱包读数及其权限。仅向该用户的浏览器连接发布 `user.daily-usage` 更新通知。 [接口与界面入口](../server/src/data/agent-skills/agent-docs/references/usage.md#今日用量)

## 图表与表格导出

`POST /api/diagrams/render` 逐项接收 Mermaid、SVG 或 Markdown 表格，返回 PNG 的实际像素尺寸与临时下载请求。按[调用示例](../server/src/data/agent-skills/agent-docs/references/files.md#图表渲染)把请求原样交给 `call-transport`。只在 SVG 通过对话区独立图片校验时提供矢量文件。两条路由都校验当前用户的 Agent API、文件与文件传输权限，托管入口另查 Agent Docs 权限。渲染需要写权限，下载需要读权限且限原用户。无项目路径参数。

- 平台侧安装与 server 的 Playwright Core 匹配的 Chromium，需支持沙箱。dashboard 构建会生成 `dist/diagram-renderer`，开发时可单独执行 `npm --prefix dashboard run build:renderer`。服务默认读取这个目录，可用 `AGENTMANAGER_DIAGRAM_ASSETS` 指向受信任的只读构建目录。组件或主题变化后必须重新构建该目录。调用端仅需平台客户端。
- 每项使用独立工作线程和离线 Chromium，按白名单提供静态资源。请求异步等待结果。每用户同时一项，每服务进程两项，超额返回 429。启动 Chromium 限 5 秒，页面渲染限 12 秒，工作线程总时限 22 秒。
- Mermaid 最长 12000 个 UTF-16 代码单元，SVG 与表格最长 65536。输出单边最多 8192 像素，面积最多 1600 万像素，PNG 最大 8 MiB。文件在进程内存中最多保留 5 分钟，总上限 128 项和 64 MiB。下载需命中同一实例，重启后需重新提交。

## 调用路径

| 入口 | 使用方式 |
|---|---|
| 专用 MCP 工具 | agent、历史、记忆、项目和定时任务直接使用对应动作，保留原有回执及状态检查。 |
| `platform_api` 或 `platform_api.py call-api` | 调用已知 JSON 接口用一次请求。未知入口先查资源和动作。通用写入提供原请求 ID 对应的回执。 |
| `call-transport` 或 `call-socket` | 文件和事件流直接走网页使用的 HTTP 或 WebSocket 协议。敏感 HTTP 结果由客户端写入私有文件。 |
| 用户交互与运行时事件 | 目录记录初次设置、网页登录与退出以及运行时签名回调各自的入口。 |

[定时程序](scheduled-programs.md#用任务所有者身份访问平台)可按程序步骤选择 `platform_api`，默认关闭，`read` 只允许明确列出的报表和项目查询，`true` 按本人权限读写。服务端只在运行期间维护该步骤的随机凭据与任务归属关系，仅在回环地址的 `GET /api/agent-docs/apis` 和 `POST /api/agent-docs/invoke` 接受。每次从任务归属确定用户，复查 Agent API、定时任务、项目终端、目标会话和实际接口权限。恢复执行时重新签发。原有受管 agent 凭据、浏览器凭据和数据库均不注入沙箱。

JSON 通用调用使用 Fastify 内部请求，把 agent 创建人的身份限定到一个目录接口。服务端执行真实路由的用户和资源校验，调用无需创建临时登录记录。直接传输仅接受本机受管 agent 凭据，核对目录中的方法和路由模板。长连接重新确认来源 agent 权限，授权撤销会关闭连接。`agent_api:read` 是受管 agent 凭据的基础权限。具体操作沿用网页路由本身需要的权限。

## 一份目录，按权限提供不同入口

```mermaid
flowchart LR
    registration[Fastify 路由和契约元数据] --> catalog[平台 API 目录和搜索索引]
    task[用户任务] --> availability{MCP 动作可用}
    availability -->|是| mcp[按工具参数直接调用]
    availability -->|否| skill[agent-docs]
    skill --> known{已知接口与参数}
    known -->|是| invokeApi
    known -->|否| search[按资源与动作发现]
    search --> catalog
    catalog --> detail[少量候选与单个接口详情]
    detail --> skill
    skill --> invokeApi[通用调用或专用工作流]
    invokeApi --> authorize[服务端核对用户和资源权限]
    mcp --> authorize
    authorize --> handler[现有路由处理器]
```

superAgent 与项目 agent 共用 Fastify 路由登记和操作目录。每个实际注册的 API 都有目录归属。框架派生的 `HEAD`、`OPTIONS` 与内部回调也应按明确规则归类。接口标识采用现有 `METHOD /api/path` 形式，WebSocket 按对应协议区分。接口详情复用路由定义里的参数、响应和错误信息，为用户操作补充简短的中英文意图关键词、权限条件及调用方式。

目录合并外部 Agent API 契约与网页操作元数据，只提供 Fastify 已注册的接口。外部 API Key 和受管 agent 沿用各自的认证及调用入口。Skill 维护调用方式、参数示例与专用工作流。路由覆盖测试同时检测漏登记和旧登记。

| 调用方式 | 目录如何表达 |
|---|---|
| 通用调用 | 提供接口 ID、用途、权限与所需参数，通过目录中允许的接口 ID 调用现有路由。 |
| 专用操作 | 协作、多步骤操作、文件传输或实时流指向专用命令及说明。现有协作命令继续复用。 |
| 用户直接操作 | 对需要交互式认证、用户确认等操作给出用户入口和条件。 |
| 平台内部 | 实际路由登记归类，并通过开发检查验证覆盖。只按可见权限提供发现信息。 |

查找结果按当前身份能发现的范围过滤。实际执行复用路由的参数校验、RBAC、项目和会话权限检查，按目标资源及当前状态重新授权。通用调用接收目录里的接口 ID 和结构化参数。通用写入使用 `request_id` 记录回执，并沿用接口已有的业务验证、确认和结果查询机制。状态不明时先查询原操作，重试条件由接口定义给出。

## 从任务精准找到接口

| 步骤 | 调用与返回 |
|---|---|
| 已知接口或专用命令 | 接口 ID 精确匹配。已知调用契约时直接执行，凭授权和契约校验取得结果。 |
| 浏览资源 | `platform_api.discover` 留空列可见资源。只给 `resource` 列动作摘要。按权限和 method 过滤后分页，默认 5 项，最多 10 项。 |
| 精确定位 | 同时给 `resource` 和 `operation` 取唯一契约。无匹配时返回空列表。已知接口 ID 可用 `describe`。 |
| 辅助查找 | `search` 只按词检索，默认 GET。显式传 `method` 可检索其他方法。执行前核对动作与调用边界。 |

### 4.0 能力注册与调用

agent 负责理解自然语言。服务端只对结构化标识做精确匹配。每个业务动作在实际注册路由中唯一，允许一个接口承载多个动作。定义放在 `getAgentApiContract`、`platformApiExtras` 或 `dashboardOperations`。扩展已有契约的行用 null 复用原操作。索引缓存静态定义，每次按当前身份过滤。注册测试双向检查实际路由和可见动作。

`GET /api/agent-docs/apis?resource=scheduled_task&operation=pause` 返回 `PATCH /api/scheduled-tasks/:id` 以及 `call.path_params`、`call.request_id_required` 和 `call.body.enabled=false`。恢复调度用 resume，终止运行用 stop。通用调用的 query 可以传字符串、数字和布尔值。服务端按 HTTP 文本格式传递。直接查详情和精确发现共用定义，通用调用仍逐次校验权限、目标和回执。

渠道和受管 agent 共用 `platform_api`。动作契约同时声明读写行为，渠道并发调度和中断恢复据此避免重放写入。快捷项目查询使用 `projects.list`，返回名称、ID 和名称筛选前的可访问项目总数，详情通过 `projects.read` 读取。旧渠道目录和独立请求分派已移除，反馈统一用 `feedback`。账号额度读 `GET /api/agent-quota/:agent`。项目定时列表按 offset 分页，运行记录只用 before 游标。手动回执与列表统一用 id、session_id。详见[调用示例](../server/src/data/agent-skills/agent-docs/references/api.md)。

查询和详情返回目录版本。当前任务可复用已读的定义，在版本变化或接口失效时只重查相关条目。权限决策在请求时重新检查。已知操作和参数时直接调用。需要发现接口时，预算为一次搜索、至多一次详情读取，再执行任务所需的业务调用。多步任务先复用已有的项目、任务和 agent ID，再查缺少的资源。业务响应沿用已有分页、游标或专用协议。

## 验收与 API 变更

- 路由覆盖测试从实际注册入口核对目录，新增和删除都要通过。新操作补齐任务意图、参数和传输方式，调整接口同时更新 Skill 及回归用例。
- 验证能力时优先检查实际用户任务，覆盖授权完成、越权拒绝、来源 agent 失效、真实客户端调用和原有浏览器行为。内部事件验证既有协议契约。
- 多动作工具同时验收 MCP 与渠道公开的动作定义。对容易混用的参数测试正向调用、字段错误和批量结果，确保文档给出的最短路径可以执行。
- 记录代表性查询 P95 和请求数。已知入口应一次调用完成，未知入口最多先做一次搜索和一次契约读取。文件及实时事件按原协议传输。

## 回执与本人验收

`scheduled_tasks.runs` 默认返回最近 10 条摘要，指定 `view=full` 默认 50 条。列表用 `limit` 选择 1–50 条。手动运行从回执取 `result.run.id`，运行列表以 `runs[].id` 作为 `run_id` 查询完整证据，同一任务沿 `next_before` 传入 `before`。不得混用运行 ID 或偏移量。旧游标失效时返回 409。协作启动恢复从操作和逐目标投递回执恢复状态。中断操作标为 settled 和 interrupted，不能确定的目标保留 unknown，不重放。

收件箱正文有效期为 7 天，写入和重启时清除过期正文。任务及结果的关联最长 90 天，关闭删除 agent 或撤权可能使记录提前不可访问。网页专用 `GET /api/notifications/tracking/:id` 对双方复核所有权与读取权限，显示最近 50 项委派和 50 条当前 agent 的运行。本人可用同路径 POST，传 task_id 和 result_id 幂等验收。拒绝代验、错配及失效关联。验收记录与原投递状态分开保存。

### 项目与定时任务目录

`projects.list` 和 `scheduled_tasks.list` 使用 `query` 搜索名称，HTTP 对应参数为 `q`。按 NFKC 归一化后忽略大小写匹配子串。每页 1–50 条，默认 20 条，按名定位可从 5 条开始。下一页传入同一条件和 `offset=next_offset`，并发修改时按 ID 核对。定时目录只为当前页查询最近一次运行，沿用程序执行项目权限检查。执行回执损坏时，保留派发结果，目录中的 `latest_run.state` 为空，运行列表和详情省略无法使用的执行证据。

## 网页创建和简要压缩

7.71.0 起，未配置的[发送保护](conversation-send-guard.md)默认关闭，已保存的规则和开关继续生效。普通输入直接提交。按需调用 `session.check_input` 时，`enabled` 表示总开关，无适用的启用规则时跳过原生用量和运行状态读取，窗口和闲置读数为空。参数、返回和调用示例见[会话操作](../server/src/data/agent-skills/agent-docs/references/sessions.md#发送保护)。

`POST /api/sessions/prepare`、创建的 `require_prepared` 及简要压缩的 `brief_check_input` 仅供已登录网页使用。能力目录描述参数和边界，服务端拒绝 API Key 和托管 agent 代调。项目目录以 `idle_prepare` 声明是否支持预备。Codex 支持批量，OpenCode、dsh、Pi 按当前用户、项目、Provider 和模型预备一条。普通创建和独立的发送检查保持原有调用方式。详见内置 [会话操作指引](../server/src/data/agent-skills/agent-docs/references/sessions.md)。

## 引擎切换预热

仅网页登录的项目 agent 管理员所有者可用 `POST /api/sessions/:id/engine/prepare`。请求体与 `POST /api/sessions/:id/engine` 相同，过期来源 409，无权 403；`ready:false`（包括不支持）不阻止正常提交。不会切换绑定、导入历史或发送输入，Agent 无须且不可代调。

`upstream.insights` 的来源和引擎是独立分组维度，见 [请求身份与来源](agent-abstraction.md#请求身份与来源)。管理员可用 `scope=platform&engine=codex&group=origin` 核对平台内外原生用量；`scope=mine` 不扩大可见范围。来源值从 `options.origin` 选择，交互式 `breakdowns.origin` 和 `choices.origin` 与其他筛选使用同一时间范围。

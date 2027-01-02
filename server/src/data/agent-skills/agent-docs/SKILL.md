---
name: agent-docs
description: Use Agents tools for agents, Codex accounts, history and platform APIs. 查项目与对话、派工验收、换号、管理定时任务、记忆与 Skill、核对权限和用量、查询或记录反馈。
---

# Agents 工具指引

## 调用原则

处理平台任务时按当前用户权限操作。核对身份用 `agents.whoami`，备用命令为 `capabilities`。网页和渠道 superAgent 都沿用当前会话身份。渠道 superAgent 可直接查办平台事务，项目实施交给相应项目 agent。

MCP 清单保留动作和字段，已知参数可直接调用。参数不确定时用 `platform_api.describe_tool` 传 `tool` 和 `tool_action` 查当前示例。按 `fields` 和 `usage` 修正参数。已知 JSON 操作用 `platform_api.call` 传 `resource` 与 `operation`。参数不明才用 `discover`。反馈直接用 `feedback`，归档和定时任务用 `platform_api.invoke_tool`。[按需调用](references/mcp.md#按需加载工具)。先查少量摘要，只要部分字段时用 [select](references/mcp.md#按需取字段)，凭返回的 ID 取详情。查定时状态用 `runs` 加 `view: "summary"` 和 `limit`，跨页沿用原筛选条件。

`platform_api.call` 的 JSON 示例含 `action`，改用 `call-api` 时移除该字段。替换示例值，为每次新写入按要求生成独立的 `request_id`。三项反馈可省略。结果未知时先核对原回执，重试沿用原 ID 和参数。参数错误核对 `error` 和可用的 `fields`，权限拒绝核对授权范围。[回执与恢复](references/mcp.md#回执与恢复)

## 任务入口

| 用户任务 | 从哪里开始 | 验收依据 |
|---|---|---|
| 查项目或汇总进展 | 问哪些项目或 agent 在跑，直接用 `projects.running`。查项目用 `projects.list`，查具体进度用 `agents.list` 加 `include_latest:true`。单个用 `agents.read`。[状态](references/tabs.md#读取进展) | 区分执行中、阻塞、待验收和已完成 |
| 查看 Agent 程序、启动命令、版本发布时间和更新进度 | 用 `platform_api.call` 查 `agent_program.list`，后台进度查 `agent_program.progress`。编辑、安装、更新和卸载在「平台设置 → Agent 程序 → 操作」。[程序管理](references/engine.md#agent-程序管理) | 核对版本、安装来源和占用状态 |
| [用 upstream.insights 分析本人、agent、全局及平台外 Codex 来源、Agent 引擎归因、逐请求、逐轮用量和上游 Key 请求趋势、模型请求次数、工具调用覆盖、缓存率、单位费用及 agent 生命周期轨迹，配置上游与每个 Key 的协议、跨引擎使用账号和 API Key、重置模型上下文窗口、内部连接和内部转发用量、手动签发模型 Key、官方账号 SDK 设置、常驻预热与并发、OpenAI 兼容调用、图片能力检测、Codex 回合状态、输出上限、旧版函数调用、限流等待、工具返回内嵌图片、413 请求体过大、计费倍率和 Sub2API 用量](references/providers.md) | 用 `upstream.detect` 探测上游模型。管理员用 `customer_key.list` 查账号、连接和用量，用 `customer_key.calls` 查逐次调用、客户端 Agent、首字分段耗时、失败原因、缓存会话、Token 和速度，签发管理员用 `customer_key.call_content` 查原始请求、转发地址、请求头、Payload 和模型回复，用 `customer_key.clients` 查 IP 汇总，`customer_key.create` 私密签发，`customer_key.update` 编辑请求、Token 和金额日限，签发人通过 `customer_key.reveal` 私密取回，`customer_key.delete` 永久删除已作废的手动 Key 和记录，查 `agent_config.list` 的 `upstreams`、[上游 Key 模型单价](references/providers.md#上游-key-模型单价)和 `apiEngines`，API 选项显示「上游 · Key」，重复绑定和原生共享 Key 引用查 `sources`，同名 Key 核对 `variants`，用 `upstream.update` 保存或重试初始化，`codex_account.balance` 或 `claude_account.balance` 按 Key 查余额、倍率与每日和模型用量 | 以项目 `launch_providers` 核对可用模型与推理强度，旧绑定查启动选项或账号列表的 `binding_aliases` |
| 查价格、同步状态或联网更新模型资料 | [模型资料](references/sessions.md)用 `agent_config.catalog` 读取，`agent_config.refresh_catalog` 主动同步 | 逐厂商核对最近成功时间和错误 |
| 新建 agent、查看运行状态、核对 Codex 共享引擎重连后的发送结果或判断能否插话 | [会话接口](references/sessions.md)含 openCode、dsh、Pi 或 Freehand 的 Provider 选择、Freehand 默认授权、协作与定时任务免审批、沙箱权限和 QQ 私聊读取桌面、可见思考摘要、逐轮用量和会话累计用量核对，只创建托管对话，传 `mode=session`。运行程序用定时程序入口 | 核对会话 ID 和运行状态，启动中不重复创建 |
| 派工、追问或验收 | 已知目标直接用 `agents.send`，新建并派工用 `agents.create` 加 `initial_message`。[派工与验收](references/collaboration.md#派工与验收) · [即时投递](references/messages.md#投递机制) | 忙碌且无法插话时原任务回复仅入箱。在 `agents.inbox` 定位回传，`agents.read_message` 核实结果和交付物 |
| 跨机器派工或回传 | 用 `agents.remote_list` 查当前 agent 的已配对实例，`agents.remote_send` 发送任务或回传。[远程实例](references/collaboration.md#远程实例) | 配对失败由管理员在网页核对地址和 80 字符配对码。核对连接、消息 ID、投递状态和结果证据 |
| 多项任务集中验收 | [开批、派工、封批](references/batches.md) | `agents.read_batch` 逐项查结果和未完成项 |
| 跨项目创建 agent、选择引擎和账号、停止或关闭 agent | [生命周期](references/lifecycle.md) | 分别确认首条任务、轮次停止或历史保留状态 |
| 切换 Codex 账号、Claude Provider 或调整模型（含 openCode、dsh、Pi 或 Freehand） | `agents.switch_environment` 或 `agents.update_controls`。[配置与换号](references/allocation.md) | 按回执核对设置，换号核对历史连续性 |
| 跨项目移动 agent | 查 `session.move_project`，核对目标项目和当前原生标识。[移动与验收](references/engine.md#移动到项目) | 核对原 agent、目标项目、新原生标识与历史 |
| 切换 Engine 或同引擎切换账号 | Codex、Claude Code、OpenCode、dsh、Pi、Freehand 直接查 `session.switch_engine`（预热仅限网页），按用户选择[迁移历史](references/engine.md) | 核对目标引擎、模型和对话 |
| 查本人未读消息与项目角标 | [站内通知](references/api.md#站内通知与程序结果已读) | 用 `notification.list` 查未读和待处理项 |
| 设置渠道通知、QQ 私聊、企微中途回复与通知续接 | [通知设置](references/notices.md) · [渠道发信与回执](references/channels.md) | 指定聊天先查 `agents.channel_targets`，获准后用 `agents.channel_send` 并核对投递回执。原聊天中途回复用 `agents.channel_update` |
| 管理定时任务、程序调用平台 API 与 AI 多阶段编排 | `scheduled_tasks.create / follow_up / update / runs`。[选择方式与检查配置](references/scheduled-tasks.md) · [程序授权](references/program-api.md) · [编排](references/workflow.md) · [核对运行及实时日志](references/run-results.md) | 默认绑定发消息的 agent，核对目标与时区、实际轮次和最终答复或程序结果 |
| 全文检索本 agent 对话或核对旧交付、跨项目查找制品和记忆 | [归档](references/memory.md)先用 `history.find` 查本 agent，仅用户指定或确有需要时用 `history.global`。`context / file` 查原话和附件，`search / read` 读归档，`artifacts / artifact` 查制品。[只读验收](references/mcp.md#核对已有交付) | 对照原需求、最终消息和实际文件 |
| 记忆和 Skill | 主动记录值得复用的结论，用 `memory.use` 或 `skill.use` 记录使用效果。用户明确要求记住时用 `retention=requested`。跨项目读写和梦境始终传同一 `project_id`。查平台级 Skill 用 `skill.list` 按来源区分内置和平台共享。仅搜共享会漏掉内置。[查找与授权](references/knowledge-use.md) · [下载 Skill 文件](references/knowledge-use.md#下载-skill-资源) · [写入](references/knowledge-write.md) · [长期偏好与纠正](references/knowledge-write.md#长期偏好与纠正) · [梦境自动整理与撤销](references/knowledge.md) | 核对作用域、版本和读者权限 |
| 记录、查询或清理反馈 | [反馈操作](references/agent-feedback.md)当场改进，按需 `feedback.record` 或 `feedback.verify`，按授权查询和清理 | 核对记录 ID 与版本 |
| 权限与分享 | 查 `user.features` 或 `agent.grant`，Engine 权限和共享 Key 绑定查 `user.codex_accounts`。[分层授权](references/access.md#分层权限与分享) | 读回有效权限和共享范围 |
| 手机切换用户 | [本机登录](references/usage.md#本机登录) | 仅用户在网页操作 |
| 查询服务器磁盘使用率、可用空间和目录大小 | [磁盘占用](references/monitor.md#磁盘占用)用 `monitor.resources` 读容量，用 `monitor.breakdown` 查目录 | 需要监控读权限，区分扫描中、部分结果和已完成 |
| 余额、额度和用量 | `agents.meter` 查上下文和近期协作验收。[当前原生会话预估金额](references/sessions.md)查 `session.controls` 的 `usage.costs`。 [Codex 消费 Credits 和重置卡](references/credits.md) · [今日用量、Grok 每日额度和每点美元估值、Grok 和 Gemini 订阅项目用量、共享 API Key 全引擎项目用量与新旧绑定去重、按小时查询项目和用户用量、项目占比活跃时间、Claude 钱包与项目、平台用户、模型 API 转发、工作目录归属、项目占比和加速请求占比（分钟快照）](references/usage.md) | 单个 agent 查 `conversation.usage_report`，核对账号、时间范围和采集状态 |
| 导出对话样式的 Mermaid、SVG 或 Markdown 表格 | [渲染与下载](references/files.md#图表渲染) | 核对实际像素并及时下载 |
| 项目待办、平台配置或其他操作 | 查待办用 `platform_api.call` 传 `resource=project_task` 和 `operation=list`。用 `discover` 查契约。[调用](references/api.md) · [会话与启动提示词](references/sessions.md) · [文件](references/files.md) · [WebSocket、命令详情与网页预热提示](references/socket.md) | 读回目标和实际生效状态，独立调用可用 [批量操作](references/mcp.md#批量并行调用) |

## 备用入口

工具不可用时在本 Skill 目录运行 `python3 scripts/platform_api.py --help`。用 `discover-api project_task list` 查项目待办契约。[协作命令对照](references/cli.md)

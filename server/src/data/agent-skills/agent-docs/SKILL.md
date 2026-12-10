---
name: agent-docs
description: Use AgentManager tools for agents, Codex accounts, collaboration, history, knowledge, schedules, and published APIs. Record task failures and review them on request. Find required inputs, receipts and fallback commands.
---

# AgentManager 工具指引

从下表选动作。已有目标 ID 时直接调用，缺少 ID 时先用对应的列表或搜索。`agents.list` 表示调用工具 `agents`，传 `{"action":"list"}`。[MCP 动作参考](references/mcp.md)列出了参数和示例。工具不可用时，在本 Skill 目录运行相应的 Python 命令。客户端使用当前 agent 凭据。

| 用户任务 | 工具与调用顺序 |
|---|---|
| 查项目或汇总进展 | `projects.list` 查项目 ID。`agents.list` 传 `project_name` 或 `project_id` 和 `include_latest:true`。用 `state` 判断是否在执行，`unknown` 表示待确认。需要更多证据时再用 `agents.read`。 |
| 核对已有交付、原会话和附件 | 先从有权访问的原会话回读需求、结论及附件。原模型不可用时仍可只读核验。确认需要补做时再派工。[只读验收](references/mcp.md#核对已有交付) |
| 查询、创建或更新项目待办 | 在接口目录查「查询项目任务状态」。通过 `platform_api.call` 调用 `GET /api/tasks`，可传 `project_id` 和 `status`。创建或更新需要项目写权限。[项目任务](references/access.md#项目任务) |
| 派工、复用或创建子 Agent | `agents.list` 传 `children:true` 查直属子 agent。复用用 `agents.send`，新建用 `agents.create`。[派工与验收](references/collaboration.md#派工与验收) |
| 读来信或回传 | `agents.inbox` → `agents.read_message`。用 `agents.reply` 回传，把原任务的 `message_id` 填入 `reply_to`。[消息与回执](references/messages.md) |
| 并行派工并收齐结果 | `agents.open_batch` → 带 `batch_id` 派工 → `agents.seal_batch` → `agents.read_batch`。[协作批次](references/batches.md) |
| 并行执行独立的平台操作 | `platform_api.batch`，每项传原工具名和参数，逐项核对结果。[批量工具调用](references/mcp.md#批量并行调用) |
| 调整目标 agent 的模型、推理强度或 Fast | `agents.controls` → `agents.update_controls`。[模型设置](references/allocation.md#修改已有-agent-的模型) |
| 切换已有 Codex agent 的账号 | `agents.environments` → `agents.switch_environment`。传 `tab_id`、`request_id`、目标 `environment_id` 和源 `native_id`（填入 `expected_native_id`）。默认保留模型和推理强度。[换号与验收](references/allocation.md#切换已有-codex-agent-的账号) |
| 查看我的今日用量和预计消耗额度 | 登录网页，在对话阅读工具栏查看。接口目录查「我的今日用量」。[今日用量](references/access.md#今日用量) |
| 查询 Codex 消费 Credits 余额 | 管理员在接口目录查「Codex 消费 Credits 余额」，通过 `platform_api.call` 读取该账号的 `usageCredits`。[账号额度与余额](references/access.md#codex-消费-credits-余额) |
| 使用 Codex 重置卡 | 管理员在网页账号详情的「重置卡」确认「重置额度」，平台随即重新探测该账号。[重置与回执](references/access.md#codex-重置额度) |
| 停止或关闭子 agent | `agents.stop` 使用已确认的原生轮次。`agents.close` 使用已验收的结果 ID。[停止与关闭](references/tabs.md) |
| 主动记录失败经验 | `feedback.record` 写入交付卡点及项目规范、CI/CD、任务输入或提示词的可验证改进。按原 `request_id` 和 `revision` 更新同一条。[记录标准](references/agent-feedback.md#主动记录) |
| 按用户要求整理失败经验 | `feedback.list` 按项目、用户、agent 或日期筛选，再用 `feedback.read` 核对证据。整理本人记录时两步均传 `scope: "mine"`。[整理步骤](references/agent-feedback.md#用户触发整理) |
| 按用户要求删除指定失败记录 | 先用 `feedback.read` 以 `scope: "mine"` 核对本人记录。仅在用户明确要求删除后调用 `feedback.delete`，该动作只传 `record_id` 和当前 `base_revision`。[删除步骤](references/agent-feedback.md#用户触发删除) |
| 回查以前的对话 | `history.search` → `history.read`，后者传返回的 ID 作为 `message_id`。[归档和备用命令](references/memory.md) |
| 查找或更新个人及共享记忆 | `memory.search` 用 `query` 按任务词或启动标题查找，再用 `memory.read`。按返回的作用域和条目 ID 更新已有内容。跨项目仅自己可见用 `private-platform`，限当前项目用 `private-project`。个人工作目录和凭据使用说明用 `private-platform`。[共享知识](references/knowledge.md) |
| 自动精简已达阈值的记忆 | 收到 `memory_maintenance` 时查本作用域同主题候选。用 `memory.merge` 合并确实重复的条目，无合适候选时用 `memory.defer`。[自动精简步骤](references/knowledge.md#自动精简同主题记忆) |
| 把成熟做法整理成 Skill | 用 `skill.search` 查同作用域的条目，更新或创建后用代表性场景验收。核对原读者权限，再归档被完整覆盖的记忆。[判断与验收](references/knowledge.md#判断记忆是否值得写成-skill) |
| 归档或永久删除记忆 | `memory.delete` 归档，可恢复。用户明确要求永久删除指定记忆时，用 `memory.purge`。[永久删除与恢复](references/knowledge.md#归档与永久删除) |
| 查找或读取 Skill | `skill.list` 查可用 Skill，`skill.read` 传 `source`、`skill_id` 和 `file:"SKILL.md"`。用 `skill.search` 搜索已发布的共享 Skill。[Skill 动作](references/mcp.md#skill) |
| 按人授权个人记忆或 Skill | 用 `memory.access` 或 `skill.access` 查自己条目的可授权用户。用同一工具的 `grant` 或 `revoke`，传 `recipient_id`。读取获授权条目时传搜索或列表返回的 `owner_id`。[按人授权](references/knowledge.md#按人授权) |
| 查询、创建、调整或运行定时任务 | `scheduled_tasks.create` 默认使用当前项目 agent 或渠道会话。用 `list` 找任务 ID，用 `runs` 查运行记录。[定时任务](references/scheduled-tasks.md) |
| 接续已送达的企微通知 | `agents.channel_notices` → `agents.continue_channel_notice`，用返回的 `message_id` 和 `route_id`。[渠道工作流](references/mcp.md#渠道-agent) |
| 添加渠道目录、配置自己的机器人 | 在网页 Channels 入口操作。侧栏目录是个人布局，创建连接需角色中的「管理自己的渠道连接」。[渠道权限与配置](references/mcp.md#渠道-agent) |
| 查询 Channels agent 和聊天 | `platform_api.call` 使用 `GET /api/platform-ai/channel-tabs`，按返回的 `session_id` 查原生对话。[渠道工作流](references/mcp.md#渠道-agent) |
| 从渠道跟进既有项目会话 | 对有写权限的目标用 `POST /api/sessions/:id/input`，按目标的发送保护处理，再用原生会话 ID 和 `client_id` 查接收回执。[跟进与回执](references/mcp.md#跟进项目会话) |
| 共享 agent、管理授权及其他平台操作 | 已知接口用 `platform_api.call`。未知时按任务词 `search`，选中一条后 `describe`。按目录中的 `transport` 调用。[API 与权限](references/access.md) |

平台中的每个工作入口称为 agent，负责协调的角色称为 superAgent。`source_tab_id`、`tab_id` 和 `target_tab_ids` 是定位这些 agent 的现有接口参数。

## 参数与回执

每个动作只传该动作使用的字段。校验出错时按 `fields` 修正。需要 `request_id` 的写入使用独立 ID，同一请求的重试沿用原 ID 和参数。结果未知时按动作选回执或核对方式。[回执与恢复](references/mcp.md#回执与恢复)

消息渠道以绑定用户身份调用。需要活动源 agent 的动作传该用户拥有的 `context_tab_id`。核对身份、归属或权限时用 `agents.whoami`，备用命令为 `capabilities`。[MCP 与渠道身份](references/mcp.md)

MCP 与备用 CLI 共用平台 API。MCP 未挂载时可用 CLI，前提是当前 agent 有协作连接。平台 API 暂时不可达时两者都可能失败。读操作可稍后重试，写操作保留原请求 ID 查回执。

未配置 MCP 时，可用 `python3 scripts/platform_api.py --help` 查备用命令。搜索 API 用 `search-api "动作 对象"`，查看单条契约用 `describe-api "METHOD /api/path"`。

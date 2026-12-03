---
name: agent-docs
description: On-demand reference for AgentManager MCP tools. Find fallback commands or published APIs when a needed action is unavailable.
---

# Agent Manager 使用说明

## 快速路由

平台 MCP 已提供所需动作时，按工具参数直接调用。[MCP 动作参考](references/mcp.md)提供示例。工具或动作不可用时，可用下表的 Python 备用命令。已有可信的目标 ID 时从对应操作开始。只有需要核对身份、父标签或权限限制时才查 `agents.whoami` 或 `capabilities`。在本 Skill 目录运行备用命令，客户端自动使用标签页凭据。

消息渠道 AI 与受管标签页共用平台工具。外部渠道按目录、机器人、会话组织，每个聊天使用绑定用户及独立对话身份。网页可在 Channels 新建机器人、添加用户绑定并为会话选择项目。需要项目或标签页时，先查真实 ID，再传 `project_id` 或 `context_tab_id`。[渠道调用说明](references/mcp.md)

| 用户要做的事 | 直接使用 |
|---|---|
| 委派、复用或新建子 Agent | [派工与验收](references/collaboration.md#派工与验收)。先用 `list-tabs --children --include-ended` 核查直属子标签，再用 `send-message` 或 `create-tab`。 |
| 汇总项目进展 | `agents` 调用 `list`，传 `project_name` 或 `project_id` 及 `include_latest:true`。用 `state` 判断当前执行，`unknown` 表示无法确认。仅对缺证据的目标按 `tab_id` 调 `read`。 |
| 回查当前标签页以往的对话 | `history` 先 `search` 再按 `message_id` 调 `read`。备用命令见 [`read-tab-memory`](references/memory.md)。 |
| 查看当前项目有哪些记忆 | `memory {"action":"search","scope":"project"}`。查具体主题才传 `query`。[共享知识](references/knowledge.md) |
| 使用相关记忆或比较使用次数 | 按启动标题调用 `memory.search`，再用结果的 `item_id` 调用 `memory.read`。记忆及 Skill 的 Agent 读取次数见 `agent_read_count`。[共享知识](references/knowledge.md) |
| 创建或更新记忆 | 先查同主题条目，读到匹配项就原地更新。正文先写可复用的结论，保留必要条件和命令。[写法与备用命令](references/knowledge.md#提炼并直接保存) |
| 读来信、回传、核对提交结果 | 按需选 [`inbox`、`read-message`、`send-message` 或 `operation`](references/messages.md)。 |
| 多项并行派工、收齐结果 | [批次指引](references/batches.md)。使用 `open-batch`、`seal-batch`、`read-batch`。 |
| 调整自己标签页的模型、推理强度或 Fast | `agents.controls` → `agents.update_controls`。[Python 原地更新](references/allocation.md#修改已有标签页的模型)。 |
| 切换或批量切换已有 Codex 标签页的账号 | `agents.environments` → `agents.switch_environment`。多个独立目标用 [并行调用](references/mcp.md#批量并行调用)。[换号与验收](references/allocation.md#切换已有-codex-标签页的账号)。 |
| 停止或关闭子标签 | [停止当前轮](references/tabs.md#继续原会话)或[验收后关闭](references/tabs.md#验收后关闭)。 |
| 续接已送达的企微任务通知 | 先用 `agents.channel_notices` 找候选，确认后以 `message_id` 和 `route_id` 调 `agents.continue_channel_notice`。 |
| 查询 Channels 标签页和已授权的聊天 | `platform_api.call` 使用 `GET /api/platform-ai/channel-tabs`。返回 `session_id` 后用 `GET /api/sessions/:id/conversation` 读取普通原生对话和上下文。网页用目录行的「＋」创建机器人，用机器人行的「＋」添加绑定，齿轮管理 Bot 参数。从「会话设置」管理当前绑定及项目订阅。名称可双击编辑。 |
| 查项目 | 用 `projects` 的 `list` 或 `read`。备用命令为 `list-projects` 和 `read-project`。 |
| 生成或撤销标签页共享链接 | 搜索“标签页共享链接”，按[共享链接用法](references/access.md#标签页共享链接)选择只读、可提问及到期时间。 |
| 核对项目或标签页分享 | 用 `platform_api` 搜索“项目授权”或“标签页授权”，读取对应接口说明；当前用户必须有管理该授权的权限。[分层权限](references/access.md#分层权限与分享) |
| 查询、创建、调整、启停或运行定时任务 | 直接调用 `scheduled_tasks`。[参数与 Python 命令](references/scheduled-tasks.md) |
| 执行其他平台操作 | 已知接口 ID 直接用 `platform_api.call` 或 `call-api`。未知入口用 `platform_api.search` 或 `search-api`，再查看一条契约。[调用与传输](references/access.md#查找和调用平台-api) |
| 查看、读取或维护共享 Skill | 用 `skill` 浏览、读取和管理共享 Skill。[操作参数](references/mcp.md#skill)。 |
| 查询当前身份、父级、权限或重试条件 | [平台身份与 API](references/access.md)。 |

## 搜索 API

没有对应路由时，用一个包含动作和对象的短查询。默认最多返回 5 个候选，包含接口 ID、摘要和所需凭据。已知接口 ID 且需要参数时，直接用 `describe-api`。

```sh
python3 scripts/platform_api.py search-api "定时任务 运行历史" --method GET
python3 scripts/platform_api.py describe-api "GET /api/scheduled-tasks/:id/runs"
```

受管 Agent 使用标签页的现有用户身份。优先调用任务已有的专用工具。已知接口 ID 和参数时直接调用。目录中的 `transport` 指明 JSON、文件及事件流、WebSocket、敏感结果或用户认证入口。按[查找和调用平台 API](references/access.md#查找和调用平台-api)传参。收到权限拒绝时说明原接口返回的原因。

协作写操作使用独立的 `request_id`，超时先查回执。子 Agent 按[上报规则](references/collaboration.md#问题与报错如何上报)联系父 Agent，并用原任务的 `message_id` 回传结果。

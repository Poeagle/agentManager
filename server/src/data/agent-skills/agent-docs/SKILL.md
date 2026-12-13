---
name: agent-docs
description: Use AgentManager tools for agents, Codex accounts, collaboration, history, knowledge, schedules, and published APIs. Record material workflow or Skill issues and review them on request. Find inputs, receipts and fallback commands.
---

# AgentManager 工具指引

## 调用原则

按当前用户权限使用平台工具。核对身份用 `agents.whoami`，备用命令为 `capabilities`。渠道动作需要源 agent 时，使用本人活动 agent 的 `context_tab_id`。

用已知参数直接调用。反馈、归档和定时任务用 `platform_api.invoke_tool`，未知参数用 `describe_tool` 查看单个动作。[按需调用示例](references/mcp.md#按需加载工具)

写入按动作使用独立的 `request_id`。结果未知时先查原回执，重试沿用原 ID 和参数。校验失败按 `fields` 修正。[回执与恢复](references/mcp.md#回执与恢复)

## 任务入口

| 用户任务 | 首选操作 |
|---|---|
| 查项目或汇总进展 | `projects.list` 查项目。用 `agents.list` 查状态，汇总进展才加 `include_latest:true`。具体 agent 用 `agents.read`。[进展与生命周期](references/tabs.md#读取进展) |
| 派工、追问或验收 | 向已有 agent 用 `agents.send`，新建用 `agents.create`。用 `agents.inbox` 和 `agents.read_message` 核对回传。[派工与验收](references/collaboration.md#派工与验收) |
| 多项任务集中验收 | `agents.open_batch` → 带 `batch_id` 派工 → `agents.seal_batch` → `agents.read_batch`。[批次流程](references/batches.md) |
| 停止、关闭或调整 agent | `agents.stop`、`agents.close`、`agents.update_controls` 或 `agents.switch_environment`。[停止与关闭](references/tabs.md) · [模型与账号](references/allocation.md) |
| 查询渠道或接续企微通知 | `platform_api.call` 查询 Channels；用 `agents.channel_notices` 与 `agents.continue_channel_notice` 接续通知。[渠道工作流](references/mcp.md#渠道-agent) |
| 管理定时任务 | `scheduled_tasks.list / create / update / run / runs`。当前会话任务使用默认目标。[定时任务](references/scheduled-tasks.md) |
| 记录、查询或清理反馈 | `feedback.record` 新增或更新，`feedback.list / read` 按用户任务查询，`feedback.delete` 按授权删除。[反馈操作](references/agent-feedback.md) |
| 查对话或核对旧交付 | `history.search` → `history.read`。[归档](references/memory.md) · [只读验收](references/mcp.md#核对已有交付) |
| 查知识、复用 Skill 或授权 | 用 `memory.search / read` 和 `skill.list / search / read`。同主题原地更新，按权限合并、归档或按人授权。[共享知识](references/knowledge.md) |
| 管理用户功能、角色、项目、agent 和 Engine 权限 | 搜索「用户功能权限上限」或「分享有个人记忆的 agent」，读取当前授权，按要求调整限制或确认分享正文。[权限与分享](references/access.md#分层权限与分享) |
| 在同一 agent 切换 Codex 和 Claude Code | 搜索「切换 Engine」，核对来源、目标账号和模型，按用户选择迁移历史。[切换 Engine](references/access.md#切换-engine) |
| 待办、用量、额度、Provider 模型配置、分享等平台操作 | 用 `platform_api.search` 查任务词，`describe` 读单条定义。独立调用可用 `platform_api.batch`。[平台入口](references/access.md#常用平台接口) |
| Claude 用量、估价覆盖与钱包 | [按日期分页查询和核对采集状态](references/access.md#claude-provider-用量和余额) |

## 备用入口

工具不可用时在本 Skill 目录运行 `python3 scripts/platform_api.py --help`。按任务找接口用 `search-api "动作 对象"`，读契约用 `describe-api "METHOD /api/path"`。MCP 与 CLI 共用当前身份和回执。[MCP 动作参考](references/mcp.md)

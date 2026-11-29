---
name: agent-docs
description: On-demand reference for AgentManager MCP tools. Find fallback commands or published APIs when a needed action is unavailable.
---

# Agent Manager 使用说明

## 快速路由

平台 MCP 已提供所需动作时，按工具参数直接调用。[MCP 动作参考](references/mcp.md)提供示例。工具或动作不可用时，可用下表的 Python 备用命令。已有可信的目标 ID 时从对应操作开始。只有需要核对身份、父标签或权限限制时才查 `agents.whoami` 或 `capabilities`。在本 Skill 目录运行备用命令，客户端自动使用标签页凭据。

| 用户要做的事 | 直接使用 |
|---|---|
| 委派、复用或新建子 Agent | [派工与验收](references/collaboration.md#派工与验收)。先用 `list-tabs --children --include-ended` 核查直属子标签，再用 `send-message` 或 `create-tab`。 |
| 查看标签页或子 Agent 进展 | `agents` 先 `list` 再按 `tab_id` 调 `read`。备用命令见 [`read-tab`](references/tabs.md#读取进展)。 |
| 回查当前标签页以往的对话 | `history` 先 `search` 再按 `message_id` 调 `read`。备用命令见 [`read-tab-memory`](references/memory.md)。 |
| 查看当前项目有哪些记忆 | `memory {"action":"search","scope":"project"}`。查具体主题才传 `query`。[共享知识](references/knowledge.md) |
| 读来信、回传、核对提交结果 | 按需选 [`inbox`、`read-message`、`send-message` 或 `operation`](references/messages.md)。 |
| 多项并行派工、收齐结果 | [批次指引](references/batches.md)。使用 `open-batch`、`seal-batch`、`read-batch`。 |
| 调整子标签模型、推理强度或 Fast | [原地更新](references/allocation.md#已有子标签页)。先读 `tab-controls`，再按返回选项执行 `update-tab-controls`。 |
| 停止或关闭子标签 | [停止当前轮](references/tabs.md#继续原会话)或[验收后关闭](references/tabs.md#验收后关闭)。 |
| 查项目 | 用 `projects` 的 `list` 或 `read`。备用命令为 `list-projects` 和 `read-project`。 |
| 查询、创建、调整、启停或运行定时任务 | 直接调用 `scheduled_tasks`。[参数与 Python 命令](references/scheduled-tasks.md) |
| 查询其他平台接口 | [常用平台接口](references/access.md#常用平台接口)。 |
| 查看、读取或维护共享 Skill | 用 `skill` 浏览、读取和管理共享 Skill。[操作参数](references/mcp.md#skill)。 |
| 查询当前身份、父级、权限或重试条件 | [平台身份与 API](references/access.md)。 |

## 搜索 API

没有对应路由时，用一个包含动作和对象的短查询。默认最多返回 5 个候选，包含接口 ID、摘要和所需凭据。已知接口 ID 且需要参数时，直接用 `describe-api`。

```sh
python3 scripts/platform_api.py search-api "定时任务 运行历史" --method GET
python3 scripts/platform_api.py describe-api "GET /api/scheduled-tasks/:id/runs"
```

按候选的调用方式使用对应客户端。对 `tab` 类型优先使用本 Skill 的专用命令。需要平台授权或更多参数时按[查找平台 API](references/access.md#查找平台-api)处理。

协作写操作使用独立的 `request_id`，超时先查回执。子 Agent 按[上报规则](references/collaboration.md#问题与报错如何上报)联系父 Agent，并用原任务的 `message_id` 回传结果。

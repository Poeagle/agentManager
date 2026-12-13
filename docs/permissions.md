# 权限模型

## 权限管理

在「平台管理 → 权限管理」按用户、角色、项目、agent 或个人知识与 Skill 选择资源。用户详情包括角色与额度、功能权限、项目工具、Engine 和账户。只持有项目授权权限的用户可以直接从项目查看或修改授权。个人资源沿用归属和项目范围。「我的 API Key」可配置个人密钥授权范围，「我的账户」保留快捷入口，账号的功能限制同样约束这些 Key。

角色基础授权按最高级别合并。`GET /api/rbac/me` 返回 `catalog`、`permissions`、`features` 和生效的 `feature_limits`。`features` 中每项列出可设置的上限，省略表示继承。多个角色和个人限制取最严的一项，顺序为 `none < read < write < delete`。例如成员角色允许使用 Agent API，审阅角色将 Git 限为只读，个人又禁止文件浏览，则该成员只能查询 Git 且无法使用文件接口。功能限制针对平台操作，项目目录、终端和 agent 创建能力应按各自的权限配置。管理员拥有全部平台权限。

角色创建及更新可传 `feature_limits`，更新时省略会保留已有值。`GET /api/rbac/users/:id/features` 需要用户与角色查看权限，返回 `permissions`、`feature_limits`、`role_limits` 和 `effective_limits`。`PUT` 需要用户查看和角色修改权限，用 `feature_limits` 全量替换个人限制，空对象清除限制。无效键或级别返回 400，管理员目标返回 409。变更会断开受影响的实时连接，重新连接后按最新权限判断。HTTP 操作因功能受限返回 403，agent-docs 目录对当前身份不可见的接口返回 404。

`/api/users/:id/codex-environments` 返回已配置的 Codex 与 Claude 环境，使用响应中的 `agent_id` 和 `id` 区分条目。`PUT` 只提交变更的 `entries`，可选 `inherit`、`deny`、`use`（仅使用）、`allow`（使用和控制）。旧的允许记录保留控制权限。

AgentManager 的授权在服务端按当前用户重新计算。平台功能、项目实例、agent 实例和 Agent 环境各有职责；通过某一层不会自动获得其他层的权限。

```mermaid
flowchart LR
  U[平台用户] --> R[角色的功能权限]
  U --> P[项目 read / write / delete]
  U --> T[agent 创建者或直授]
  U --> E[Agent 环境 use / control]
  R & P & T & E --> V{按操作计算有效权限}
  V --> H[HTTP 与 API Key]
  V --> W[WebSocket 实时流]
  V --> M[Agent Docs / MCP]
```

| 操作 | 功能权限 | 项目权限 | agent 权限 | 环境权限 |
|---|---|---|---|---|
| 浏览项目、读文件和 Git 状态 | `agent_api:read` | `read` | 无 | 无 |
| 编辑项目文件和 Git | `agent_api:write` | `write` | 无 | 无 |
| 创建会话或终端 | `agent_api:write` | `write` 及对应创建开关、客户端 | 新建 | `use` |
| 读 agent 状态、历史和终端输出 | `agent_api:read` | `read` | `read` | `use`；已结束的创建者可在环境撤权后读本人历史 |
| 发送输入、调整设置、停止或恢复 | `agent_api:write` | `write` | `write` | `use` |
| 删除 agent 记录 | `agent_api:write` | 直授删除需 `delete`；创建者需 `write` | `delete` | `use`；已结束的创建者可在环境撤权后清理记录 |
| 打开 Codex 原始终端 | `agent_api:write` | `write` | `write` | `control` |
| 分享项目或 agent | 对应管理入口权限 | 项目所有者、管理员或 `project_access:write`；agent 直授仅创建者或管理员 | 管理权限不会随 `delete` 自动转授 | 目标须能使用环境 |

使用过个人记忆或 Skill 的 agent 仅创建者能访问原会话。创建者可按人分享确认过的正文。每位接收者的独立对话受原授权和项目级别共同约束，`delete` 仅适用于接收者自己的副本。原附件、原生上下文和个人知识留在原会话，原会话及副本均禁用匿名链接。撤销授权或删除原会话会清理对应独立对话。

项目所有者默认具有该项目的 `delete` 级别。原有项目工具授权迁移时，所有者保留 `delete`，其他成员保留 `write`；没有项目权限的用户不会因 agent 直授获得访问权。项目的 `read < write < delete` 级别是 agent**直授**的上限；创建者在项目仍可写时可删除自己创建的 agent，以便清理自己的会话，项目降为只读后则不能修改。项目成员之间的 agent 默认互不可见。agent 响应中的 `my_access_level` 是当前有效级别；授权列表同时返回授予级别、有效级别、授权者和时间。

成员的终端和 CLI 运行在 systemd 文件系统命名空间中。无项目权限的根目录被遮蔽；只读项目根目录以只读绑定挂载。项目授权变更会停止该成员已有的运行会话，使下一次启动采用新的挂载规则。管理员的宿主进程保留其平台管理权限。

工作区顶部的文件、Git、会话历史、定时任务、Skills 与项目授权入口独立于已打开的项目 agent。文件和 Git 从用户可访问的项目根目录展开，列表工具汇总各项目的可见记录。项目授权页仅列出当前用户可以管理授权的项目。读取与修改由原有项目、资源和会话权限校验。

Codex 环境的 `use` 允许通过托管服务启动会话；`control` 额外允许原始终端和账号级控制。撤销使用权时，平台关闭对应实时连接并停止该用户在该环境运行的会话。已结束会话的本人历史可继续读取和删除；其他用户的直授在环境撤权后不可使用。

项目和 agent 授权的增删写入 `events`，事件中记录操作者、目标用户、动作及授予级别。接口契约见 `GET /api/agent/capabilities`；Agent 工具入口见内置 `agent-docs` Skill。服务端以 HTTP、WebSocket 和 Agent Docs 的当前用户身份执行相同资源检查，界面只显示操作资格，不能代替服务端授权。

# 权限模型

AgentManager 的授权在服务端按当前用户重新计算。平台功能、项目实例、标签页实例和 Agent 环境各有职责；通过某一层不会自动获得其他层的权限。

```mermaid
flowchart LR
  U[平台用户] --> R[角色的功能权限]
  U --> P[项目 read / write / delete]
  U --> T[标签页创建者或直授]
  U --> E[Agent 环境 use / control]
  R & P & T & E --> V{按操作计算有效权限}
  V --> H[HTTP 与 API Key]
  V --> W[WebSocket 实时流]
  V --> M[Agent Docs / MCP]
```

| 操作 | 功能权限 | 项目权限 | 标签页权限 | 环境权限 |
|---|---|---|---|---|
| 浏览项目、读文件和 Git 状态 | `agent_api:read` | `read` | 无 | 无 |
| 编辑项目文件和 Git | `agent_api:write` | `write` | 无 | 无 |
| 创建会话或终端 | `agent_api:write` | `write` 及对应创建开关、客户端 | 新建 | `use` |
| 读标签页状态、历史和终端输出 | `agent_api:read` | `read` | `read` | `use`；已结束的创建者可在环境撤权后读本人历史 |
| 发送输入、调整设置、停止或恢复 | `agent_api:write` | `write` | `write` | `use` |
| 删除标签页记录 | `agent_api:write` | 直授删除需 `delete`；创建者需 `write` | `delete` | `use`；已结束的创建者可在环境撤权后清理记录 |
| 打开 Codex 原始终端 | `agent_api:write` | `write` | `write` | `control` |
| 分享项目或标签页 | 对应管理入口权限 | 项目所有者、管理员或 `project_access:write`；标签页直授仅创建者或管理员 | 管理权限不会随 `delete` 自动转授 | 目标须能使用环境 |

项目所有者默认具有该项目的 `delete` 级别。原有项目工具授权迁移时，所有者保留 `delete`，其他成员保留 `write`；没有项目权限的用户不会因标签页直授获得访问权。项目的 `read < write < delete` 级别是标签页**直授**的上限；创建者在项目仍可写时可删除自己创建的标签页，以便清理自己的会话，项目降为只读后则不能修改。项目成员之间的标签页默认互不可见。标签页响应中的 `my_access_level` 是当前有效级别；授权列表同时返回授予级别、有效级别、授权者和时间。

成员的终端和 CLI 运行在 systemd 文件系统命名空间中。无项目权限的根目录被遮蔽；只读项目根目录以只读绑定挂载。项目授权变更会停止该成员已有的运行会话，使下一次启动采用新的挂载规则。管理员的宿主进程保留其平台管理权限。

Codex 环境的 `use` 允许通过托管服务启动会话；`control` 额外允许原始终端和账号级控制。撤销使用权时，平台关闭对应实时连接并停止该用户在该环境运行的会话。已结束会话的本人历史可继续读取和删除；其他用户的直授在环境撤权后不可使用。

项目和标签页授权的增删写入 `events`，事件中记录操作者、目标用户、动作及授予级别。接口契约见 `GET /api/agent/capabilities`；Agent 工具入口见内置 `agent-docs` Skill。服务端以 HTTP、WebSocket 和 Agent Docs 的当前用户身份执行相同资源检查，界面只显示操作资格，不能代替服务端授权。

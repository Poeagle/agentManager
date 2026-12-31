# Agent 程序管理

有平台设置读权限时，用 `platform_api` 查询服务器上注册的所有 Agent 程序。

```json
{"action":"call","resource":"agent_program","operation":"list","select":["programs.agent.label","programs.status","programs.version","programs.latestVersion","programs.publishedAt","programs.scope","programs.inUse","programs.canUpdate"]}
```

`version` 是本机程序版本，`publishedAt` 是 `latestVersion` 的发布时间。未知值为 null。`status` 为 installed、missing、error 或 unsupported。检测失败时查 `detail`，安装目标固定时查 `installVersion`。

`scope` 指安装来源，managed 为平台独立目录，local 为平台本地 npm 包，global 为服务器全局 npm 包，environment 为 Python 虚拟环境。已安装但来源未知时显示「外部管理」。`inUse` 表示有 agent 绑定或正在启动，`canUpdate` 表示能确认有更高版本且来源可管理。

有设置写权限的管理员在网页「平台设置 → Agent 程序 → 操作」执行变更。网页向 `POST /api/settings/agent-programs/:agentId/:action` 提交请求，`agentId` 取自 `programs[].agent.id`。

| 操作 | action | 请求体与条件 | 成功结果 |
|---|---|---|---|
| 安装 | `install` | 未安装，提交 `{}` | installed 和验证版本 |
| 更新 | `update` | `canUpdate=true`，提交该行来源，如 `{"scope":"global"}` | installed 和验证版本 |
| 卸载 | `uninstall` | 已安装、来源已知且 `inUse=false`，确认后提交该行来源，如 `{"scope":"managed"}` | missing 和 null 版本 |

全局 npm 包变更影响平台外的同一命令。400 检查参数，403 检查网页登录与权限，409 刷新核对占用、来源和版本，502 检查网络、安装工具和目录权限。连接中断后先重新查询状态。

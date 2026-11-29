# 平台身份、授权和 API

平台新建标签页时记录创建人、项目和标签页 ID。支持的运行时在启动时自动获得这项技能的名称和入口，以及供客户端读取的标签页凭据。技能正文只在 Agent 决定使用时读取。

```sh
python3 scripts/platform_api.py capabilities
```

客户端自动使用平台注入的本地 API 地址与会话凭据。命令需要位置参数 ID 时，把选项放在 `--` 前面，把 ID 放在 `--` 后面，兼容以连字符开头的 ID。这个命令不需要任何认证参数。凭据留在运行时，禁止打印、读取给用户看或塞入任务消息。只向平台指定的地址发请求。

如果客户端报告「当前运行时未提供 Agent Manager 协作连接」，请求尚未到达平台。Codex 引擎首次加载会话时读取标签页凭据，已经加载且缺少凭据的旧会话可通过标签页内「新开对话」重新取得，再运行 `capabilities` 确认当前标签页身份。

`GET /capabilities` 返回当前有效的 `user`、`source_tab_id`、`parent_tab_id`、`project_id`、`operations` 和 `limits`。`parent_tab_id` 标明创建当前子标签页的父标签，直接创建的根标签返回 `null`。其中的用户就是平台记录的创建人。服务器每次请求重新检查账户、项目、标签页可用性和操作权限。所有写操作按这个身份执行。用户切换浏览器账户与已有标签页的创建人是两回事。关闭标签页或撤销授权后，旧标签页凭据失效。

| 已声明的操作 | 接口 | 用途 |
|---|---|---|
| `list-tabs` | `GET /tabs` | 查找当前用户在有权访问的项目中的标签页，支持 `--project-id`。 |
| `read-tab` | `GET /tabs/{tab_id}` | 读取状态和少量近期公开消息。 |
| `tab-controls` | `GET /tabs/{tab_id}/controls` | 查看目标当前执行设置、待应用设置和绑定内的可用选项。 |
| `update-tab-controls` | `POST /tabs/{tab_id}/controls` | 原地修改自己创建的直属子标签页。 |
| `inbox` | `GET /inbox` | 按收件顺序核对来信与回传地址。 |
| `read-message` | `GET /inbox/{message_id}` | 读取自己已收到的指定消息完整正文。 |
| `execution-options` | `GET /execution-options` | 按需查询当前标签页绑定的 Provider、模型和额度。 |
| `create-tab` | `POST /tabs` | 以创建者身份启动新标签页并可选投递首条任务。 |
| `delete-tab` | `POST /tabs/{tab_id}/delete` | 关闭同用户同项目的其他标签页。用已验收的结果 ID 可关闭空闲直属子标签并保留历史。 |
| `stop-child-turn` | `POST /tabs/{tab_id}/stop` | 按已确认的原生会话和轮次停止直属子标签执行。 |
| `send-message` | `POST /messages` | 向同一用户在有权访问的项目中的标签页投递工作、问题或结果。 |
| `open-batch` | `POST /batches` | 开启本轮并行任务的回传批次。 |
| `seal-batch` | `POST /batches/{batch_id}/seal` | 结束登记，等待本轮结果。 |
| `read-batch` | `GET /batches/{batch_id}` | 原派发标签页核对任务、结果和唤醒状态。 |
| `operation` | `GET /operations/{request_id}` | 查询已有操作和逐目标回执。 |

读取需要 Agent API 读权限。所有写操作还需要写权限，并受项目和目标会话授权约束。平台会根据 Agent 的适配能力列出操作和执行配置。配置变更、跨项目授权、对外发送等工作仍分别使用项目原有流程。收到授权失败时，子 Agent 把具体受阻操作回传父 Agent，由协调 Agent 判断是否需要用户决定。当前运行时没有注入协作能力时，仅使用已获授权的当前会话能力。

## 回执与重试边界

写操作及其状态查询使用同一响应结构。外层有 `request_id`、`state` 和 `result`。超时先查原请求。请求还在进行或结论未知时等待证据。已找到同一请求时平台会返回已记录的结果。相同请求 ID 对应不同请求时返回 HTTP 409。权限、限额以及单个接收方拒绝的处理见相应操作参考。

## 常用平台接口

下列路径适用已有授权的平台登录会话或相应范围的 API Key。已有任务需要的 ID 时直接调用对应接口。需要字段定义时用 `describe-api "METHOD /api/path"`。

| 任务 | 调用 |
|---|---|
| 找可访问的项目 | `GET /api/projects`，或按已有项目 ID 调用 `GET /api/projects/:id`。 |
| 查看会话状态 | 已有会话 ID 时读 `GET /api/sessions/:id/display`。需要定位会话时用 `GET /api/sessions`。协作标签的进展可直接用本 Skill 的 `read-tab`。 |
| 查看会话中生成的图片 | 解析 `GET /api/sessions/:id/conversation` 的 `messages[].generated_image`。浏览器登录后，以对应项目 ID 和返回的 `path` 调用 `GET /api/files/preview?project_id=…&path=…`，`name` 用于显示。实时客户端从 `history` 帧取得同一条目。 |
| 查看定时任务最近运行记录 | 已有任务 ID 时读 `GET /api/scheduled-tasks/:id/runs`。需要定位任务时用 `GET /api/scheduled-tasks`，可按 `project_id` 过滤。 |
| 创建定时任务 | 按 `POST /api/scheduled-tasks` 的契约准备触发时间、目标会话和提示。仅在需要定位目标时查询项目或会话。 |
| 查看平台设置、健康状态或权限 | 分别定位 `GET /api/settings`、`GET /api/health` 或 `GET /api/rbac/me`。`GET /api/health` 可直接查询。 |

## 查找和读取 Skill

Claude 从当前会话的 Skill 目录按需读取。Codex 按当前标签页的清单调用 `platform_skills.py list` 或 `read <source> <id>`。下载和移除在平台「Skills」面板中操作。

## 查找平台 API

- `search-api "动作 对象"` 使用 `GET /apis?q=...`。可用 `--method GET` 等方法过滤，默认最多返回 5 条，`--limit` 可取 1 到 10。空结果时用更具体的对象名或接口路径词再查一次。
- `describe-api "METHOD /api/path"` 使用 `GET /apis?endpoint_id=...`，读取单个条目的契约。使用搜索结果中的 `endpoint_id`，例如 `GET /api/scheduled-tasks/:id/runs`。
- 标签页凭据用于查阅已发布的接口定义。结果的 `access` 指明实际调用入口。`tab` 使用标签页凭据或专用客户端，`platform` 使用该接口接受的登录会话或授权 API Key，`public` 可直接调用，`user` 由用户完成认证等交互。目标项目、会话、适配器和操作状态仍由实际接口校验。
- 有平台 AI 工具的对话可按 `endpoint_id` 查 `platform_capabilities`，再按定义使用 `platform_request` 或对应的专用工具。

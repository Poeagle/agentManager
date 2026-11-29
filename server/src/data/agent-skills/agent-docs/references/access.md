# 平台身份、授权和 API

平台新建标签页时记录创建人、项目和标签页 ID。支持的运行时在启动时自动获得这项技能的名称和入口，以及供客户端读取的标签页凭据。技能正文只在 Agent 决定使用时读取。

```sh
python3 scripts/platform_api.py capabilities
```

客户端自动使用平台注入的本地 API 地址与会话凭据。命令需要位置参数 ID 时，把选项放在 `--` 前面，把 ID 放在 `--` 后面，兼容以连字符开头的 ID。这个命令不需要任何认证参数。凭据留在运行时，禁止打印、读取给用户看或塞入任务消息。只向平台指定的地址发请求。

`GET /capabilities` 返回当前有效的 `user`、`source_tab_id`、`parent_tab_id`、`project_id`、`operations` 和 `limits`。`parent_tab_id` 标明创建当前子标签页的父标签，直接创建的根标签返回 `null`。其中的用户就是平台记录的创建人。服务器每次请求重新检查账户、项目、标签页可用性和操作权限。所有写操作按这个身份执行。用户切换浏览器账户与已有标签页的创建人是两回事。关闭标签页或撤销授权后，旧标签页凭据失效。

| 已声明的操作 | 接口 | 用途 |
|---|---|---|
| `list-tabs` | `GET /tabs` | 查找可合作的标签页。 |
| `read-tab` | `GET /tabs/{tab_id}` | 读取状态和少量近期公开消息。 |
| `tab-controls` | `GET /tabs/{tab_id}/controls` | 查看目标当前执行设置、待应用设置和绑定内的可用选项。 |
| `update-tab-controls` | `POST /tabs/{tab_id}/controls` | 原地修改自己创建的直属子标签页。 |
| `inbox` | `GET /inbox` | 按收件顺序核对来信与回传地址。 |
| `read-message` | `GET /inbox/{message_id}` | 读取自己已收到的指定消息完整正文。 |
| `execution-options` | `GET /execution-options` | 按需查询当前标签页绑定的 Provider、模型和额度。 |
| `create-tab` | `POST /tabs` | 以创建者身份启动新标签页并可选投递首条任务。 |
| `delete-tab` | `POST /tabs/{tab_id}/delete` | 关闭同用户同项目的其他标签页。用已验收的结果 ID 可关闭空闲直属子标签并保留历史。 |
| `stop-child-turn` | `POST /tabs/{tab_id}/stop` | 按已确认的原生会话和轮次停止直属子标签执行。 |
| `send-message` | `POST /messages` | 向一个或多个同项目标签页投递工作、问题或结果。 |
| `open-batch` | `POST /batches` | 开启本轮并行任务的回传批次。 |
| `seal-batch` | `POST /batches/{batch_id}/seal` | 结束登记，等待本轮结果。 |
| `read-batch` | `GET /batches/{batch_id}` | 原派发标签页核对任务、结果和唤醒状态。 |
| `operation` | `GET /operations/{request_id}` | 查询已有操作和逐目标回执。 |

读取需要 Agent API 读权限。所有写操作还需要写权限，并受项目和目标会话授权约束。平台会根据 Agent 的适配能力列出操作和执行配置。配置变更、跨项目授权、对外发送等工作仍分别使用项目原有流程。收到授权失败时，子 Agent 把具体受阻操作回传父 Agent，由协调 Agent 判断是否需要用户决定。当前运行时没有注入协作能力时，仅使用已获授权的当前会话能力。

## 回执与重试边界

写操作及其状态查询使用同一响应结构。外层有 `request_id`、`state` 和 `result`。超时先查原请求。请求还在进行或结论未知时等待证据。已找到同一请求时平台会返回已记录的结果。相同请求 ID 对应不同请求时返回 HTTP 409。权限、限额以及单个接收方拒绝的处理见相应操作参考。

## 查找平台 API

| 需要做什么 | 当前入口与调用条件 |
|---|---|
| 协作派工、查进度、发送结果、调整直属子标签 | 使用本 Skill 的 `capabilities` 和上表中的专用命令，自动使用当前标签页凭据。 |
| 查找和读取平台 Skill | Claude 从当前会话的 Skill 目录按需读取。Codex 按当前标签页的清单调用 `platform_skills.py list` 或 `read <source> <id>`，使用标签页凭据。下载和移除在平台「Skills」面板中操作。 |
| 注册项目、操作会话、管理定时任务等已公开的自动化能力 | 已有授权的平台 API Key 或登录会话可读取 `GET /api/agent/capabilities` 获取契约。按 `category`、`method`、`path` 或 `description` 就地筛选相关条目，再按契约调用。 |
| 在提供平台 AI 工具的对话中查询更广的平台路由 | 用 `platform_capabilities` 查看目录。有明确接口 ID 时直接传 `endpoint_id`，按定义使用 `platform_request` 或对应的专用工具。路由是否可调用以及操作是否授权分别由运行实例判断。 |

本 Skill 的 `capabilities` 返回当前标签页的协作操作，通用查询和调用入口依赖运行环境。普通受管标签页目前没有复用平台 AI 工具的统一 API 搜索入口。标签页凭据的授权由服务端界定，读取其他接口仍需要该接口认可的认证方式。

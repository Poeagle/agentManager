# 协作命令与接口对照

在 Skill 目录执行 `python3 scripts/platform_api.py --help`。调用前核对[当前身份与权限](access.md)。

| 已声明的操作 | 接口 | 用途 |
|---|---|---|
| `find-history`、`read-history-file` | `GET /memory/find`、`GET /memory/file` | [默认查本 agent](memory.md)，按命中与文件序号读取附件。 |
| `global-search`、`read-context` | `GET /memory/global`、`GET /memory/context` | [跨项目查历史、记忆和制品](memory.md)，按命中定位原文。 |
| `list-artifacts`、`read-artifact` | `GET /memory/artifacts`、`GET /memory/artifact` | [列目录、分块读文件](memory.md)。 |
| `read-working`、`replace-working` | `GET /knowledge/working`、`POST /knowledge/working` | [按版本读取和更新工作笔记](knowledge-use.md#工作笔记和使用结果)。 |
| `write-knowledge` | `POST /knowledge/{scope}/revisions` | [写入知识或反馈使用效果](knowledge-use.md#工作笔记和使用结果)。 |
| `meter` | `GET /meter` | [上下文余量、用量与验收记录](batches.md#提前唤醒与验收)。 |
| `running-projects` | `GET /tabs?view=running` | [跨项目查实时执行状态](tabs.md)，传 `--project-id` 限定项目，传 `--cursor` 续页。 |
| `list-projects`、`read-project` | `GET /projects`、`GET /projects/{id}` | 用名称筛选后按 ID 查详情。 |
| `list-scheduled-tasks`、`read-scheduled-task`、`scheduled-task-runs` | `GET /scheduled-tasks`、`GET /scheduled-tasks/{id}`、`GET /scheduled-tasks/{id}/runs` | [先看最新状态，再按需查执行证据](run-results.md)。 |
| `discover-api`、`call-api` | `GET /apis`、`POST /invoke` | [通用 JSON 操作](api.md)，已知资源和动作可直接调用。 |
| `list-tabs` | `GET /tabs` | 查找自己创建或被直接分享、且仍有项目权限的 agent，支持 `--project-id`。 |
| `read-tab` | `GET /tabs/{tab_id}` | 读取状态和少量近期公开消息。 |
| `tab-controls` | `GET /tabs/{tab_id}/controls` | 查看目标当前执行设置、待应用设置和绑定内的可用选项。 |
| `update-tab-controls` | `POST /tabs/{tab_id}/controls` | 原地修改自己有权控制的 agent。 |
| `tab-environments` | `GET /tabs/{tab_id}/environments` | 查看 Codex 当前账号、可切换账号和目标模型。 |
| `switch-tab-environment` | `POST /tabs/{tab_id}/environments` | 切换自己有权控制的空闲 Codex agent，保留原生历史及原模型和推理强度。可成对显式覆盖模型和推理强度。 |
| `describe-tool memory add` | `POST /mcp` | 查询指定动作的参数、示例和调用方式。省略动作名可读取整个工具的完整定义。 |
| `call-batch` | `POST /invoke-batch` | 批量调用受支持的工具动作，读每项的接口及业务结果。 |
| `channel-update` | `POST /channel-update` | 从标准输入读取 request_id、channel-notices 返回的 message_id 和 text，回复当前 QQ 或企微聊天。 |
| `channel-notices`、`continue-channel-notice` | `GET /channel-notices`、`POST /channel-notices/continue` | 查企微通知候选并用返回的消息和路由 ID 续接。 |
| `inbox` | `GET /inbox` | 按收件顺序核对来信与回传地址。 |
| `read-message` | `GET /inbox/{message_id}` | 读取自己已收到的指定消息完整正文。 |
| `execution-options` | `GET /execution-options` | 按需查询当前 agent 绑定的 Provider、模型和额度。 |
| `create-tab` | `POST /tabs` | 以创建者身份启动新 agent 并可选投递首条任务。 |
| `delete-tab` | `POST /tabs/{tab_id}/delete` | 关闭同项目且有效权限为可删除的其他 agent。用已验收的结果 ID 可关闭空闲直属子 agent 并保留历史。 |
| `stop-child-turn` | `POST /tabs/{tab_id}/stop` | 按已确认的原生会话和轮次停止直属子 agent 执行。 |
| `send-message` | `POST /messages` | 向同一用户在有权访问的项目中的 agent 投递工作、问题或结果。 |
| `open-batch` | `POST /batches` | 开启本轮并行任务的回传批次。 |
| `seal-batch` | `POST /batches/{batch_id}/seal` | 结束登记，按需设置[提前唤醒](batches.md#提前唤醒与验收)。 |
| `read-batch` | `GET /batches/{batch_id}` | 原派发 agent 核对任务、结果和唤醒状态。 |
| `review-batch` | `POST /batches/{batch_id}/review` | [验收结果并记录依据](batches.md#提前唤醒与验收)。 |
| `operation` | `GET /operations/{request_id}` | 查询已有操作和逐目标回执。 |

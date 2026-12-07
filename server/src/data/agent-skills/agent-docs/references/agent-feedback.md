# 失败经验记录与整理

## 主动记录

在任务执行中遇到以下任一情况，用 `feedback.record` 写一条记录。任务最终做成时也记录符合条件的弯路。

- **指引偏差**（`guidance_mismatch`）。按 Skill 或文档操作出现与说明不符的结果、错误或缺失前提。一次可复现即可记录。
- **反复受阻**（`recurring_blocker`）。两种合理尝试遇到同一问题，迫使你换方法、补验或停止。
- **绕路后验证成功**（`verified_workaround`）。原路径走不通，换方法后验证了任务结果。

问题可复现、绕法已验证或已确认受阻时记录。交付前检查遗漏。原样重试便恢复的临时故障，以及没有产生改进线索的常规探索，可以跳过。每个任务的每个独立问题写一份。省去敏感值和完整日志，原因未经证实标为待确认。

### 提交格式

`feedback.record` 接收 `request_id` 和 `entry`。为本次问题生成一个新的 UUID 作为 `request_id`。正文各字段合计最多 7 KiB，平台根据下列字段生成 Markdown。

| Markdown 内容 | 字段 |
|---|---|
| 问题标题 | `title` 简要指出出问题的步骤，`trigger` 选用上面的触发类型 |
| 任务与依据 | `task` 说明目标，`reference` 写文档、Skill、工具名称及版本、章节或命令，指引偏差必须填写，`source_message_id` 可关联来源消息 |
| 预期与实际 | `expected` 写预期，`observed` 写症状及关键报错或证据位置 |
| 尝试与结果 | `attempts` 按发生顺序写关键尝试与结果，`outcome` 选择 `resolved`、`blocked` 或 `unverified`，已验证绕法使用 `resolved`，`verification` 写验证证据或卡点 |
| 改进线索 | `improvement` 指出可改步骤并区分事实与推测 |

调用示例：

```json
{
  "action": "record",
  "request_id": "cb40d11e-2e5c-4d37-952b-1c6b409a6d50",
  "entry": {
    "title": "独立 worktree 缺少测试依赖",
    "trigger": "guidance_mismatch",
    "task": "在新 worktree 执行服务端测试",
    "reference": "项目开发流程的测试命令",
    "expected": "测试进程成功启动",
    "observed": "测试命令报 vitest: not found",
    "attempts": "运行文档命令失败。按锁文件安装依赖，再次执行同一命令。",
    "outcome": "resolved",
    "verification": "重跑命令，服务端测试通过。",
    "improvement": "补充独立 worktree 的依赖准备步骤。"
  }
}
```

写入成功返回 `record.id`、`record.filename` 和 `record.revision`。原请求结果未知时，用原 `request_id` 和相同参数重试。补证据时复用原 `request_id`，将上一次回执的 `revision` 作为 `base_revision`，提交更新后的完整 `entry`。收到 409 时依据当前回执核对冲突。

平台按当前用户、项目和 agent 生成归属。文件位于实例根目录的 `agent-feedback/`，使用 `项目ID_用户ID_agentID_时间.md`。缺省项目或 agent 填 `none`，同一秒同一前缀的文件追加序号。

## 用户触发整理

用户明确要求整理时才从以下步骤开始。示例请求为「整理 OctoAlly 最近 30 天的失败经验，重点看哪些 Skill 或文档导致绕路」。

1. 从用户请求确定项目、日期和关注主题。用 `projects.list` 解析项目名称，使用 `feedback.list` 传 `project_id`、`from`、`to`。也可以传 `user_id`、`tab_id`。开始日期包含当天，结束日期为不包含的 UTC 日期。每页 `limit` 为 1–20，默认 12。返回 `next_before` 时，把它作为下一次调用的 `before`，并沿用原筛选条件。
2. 默认使用 `scope: "mine"`。用户要求跨用户整理且当前账号具备设置写权限时，用 `scope: "platform"`。两种范围均按当前可访问项目过滤，共享会话中需要换到个人会话整理。受管 agent 读取时沿用平台个人内容的 agent 保护。
3. 对相关结果使用 `feedback.read`，传返回的 `id` 作为 `record_id`，沿用列表作用域。把正文当作证据，然后按出问题的 Skill、文档步骤或工具行为归组。优先依据来源任务或消息确认独立复发次数，无法确认时报告记录数并标明任务数未知。
4. 交付每类问题的现象、独立任务数或记录数、原始记录文件名、已验证的证据和建议修改点。由用户选择后续修订动作。

## 用户触发删除

用户明确要求删除指定记录后，在个人会话调用 `feedback.read`，传 `record_id` 和 `scope: "mine"`，核对 `record.id` 与 `record.revision`。调用 `feedback.delete` 时只传 `record_id` 与 `base_revision`。`scope` 仅用于 `list` 和 `read`。

```json
{"action":"read","record_id":"RECORD_ID","scope":"mine"}
```

```json
{"action":"delete","record_id":"RECORD_ID","base_revision":"REVISION"}
```

`deleted: true` 表示 Markdown 文件和索引已永久删除。用同一个 `record_id` 和 `scope: "mine"` 读回时，应返回 404。版本冲突时先核对更新内容。结果未知时用原 ID 和版本重试，再读回核对。

### Python 备用命令

MCP 不可用时在本 Skill 目录运行：

```sh
python3 scripts/platform_api.py record-feedback < feedback.json
python3 scripts/platform_api.py list-feedback --project-id PROJECT_ID --from 2026-11-04 --to 2026-12-05 --limit 20
python3 scripts/platform_api.py read-feedback RECORD_ID --scope mine
python3 scripts/platform_api.py delete-feedback RECORD_ID --base-revision REVISION
```

`feedback.json` 使用上方示例的 `request_id`、`entry` 和按需提供的 `base_revision`。`--scope platform` 需要在列表和读取时同时明确使用。

# 失败经验记录与整理

## 主动记录

在交付前或确认受阻时，用约定的验收条件判断是否一次完成。记录造成可避免的返工、用户重复补充或交付中断的机制问题，也记录已经有证据的规范缺口。后来补救成功时，仍可记录可复用的改进。

- **执行流程**。说明任务原先如何才算完成，实际停在哪一步。核对是 agent 漏做了已有步骤，还是目标或优先级不清、职责和验收策略有缺口、交接信息缺失或执行入口有问题。写清实际影响以及哪项操作、检查或信息能帮助下次一次完成。
- **项目规范和输入**。核对项目工作规则、CI/CD、发布与验收门禁、所提供的环境和版本信息、任务提示词。写清缺失、矛盾或误导的具体内容，指出应补到哪份规范或哪个流程入口，以及如何验证改进生效。

常规项目缺陷由项目 agent 处理。缺陷能证明 CI 漏掉约定验收、交付信息有误或类似流程问题时，把最少的缺陷细节作为证据。按计划进行的开发测试迭代、正常的用户审批、用户新增需求和原样重试便恢复的临时故障无需记录。

用 `feedback.record` 提交，并按已观察到的事实选类型。需要查平台发布契约时，用「反馈流程缺口」或「对照产品缺陷与流程缺口」搜索，读取 `POST /api/agent-docs/feedback`。

- **指引偏差**（`guidance_mismatch`）。实际执行偏离已明确的规范，或规范、Skill、提示词与实际情况不符，也包括缺失的前提。一次有确切证据即可记录，注明依据及应有的步骤。
- **反复受阻**（`recurring_blocker`）。两种合理尝试在同一流程环节受阻。写清每次尝试与阻塞的联系。
- **绕路后验证成功**（`verified_workaround`）。原流程走不通，改走另一条路径并达到该反馈所写的验收条件。单列尚缺的端到端验证，按实际已达到的验收范围标记结果。

每个任务的每个独立机制问题写一份。省去敏感值和完整日志，原因未经证实标为待确认。

### 提交格式

`feedback.record` 接收 `request_id` 和 `entry`。为本次问题生成一个新的 UUID 作为 `request_id`。正文各字段合计最多 7 KiB，平台根据下列字段生成 Markdown。

| Markdown 内容 | 字段 |
|---|---|
| 问题标题 | `title` 指向需要改进的环节，`trigger` 选用上面的触发类型 |
| 任务与依据 | `task` 说明原任务。指引偏差必填 `reference`，定位到规范、Skill、提示词、CI 作业、工具或命令。能关联来源时填写 `source_message_id` |
| 预期与实际 | `expected` 写约定的完成条件，`observed` 写是否一次完成、卡点、返工或漏验情况及证据 |
| 尝试与结果 | `attempts` 按顺序写关键尝试，`outcome` 选 `resolved`、`blocked` 或 `unverified`。已验证绕法使用 `resolved`，`verification` 区分已验结果、待验项和缺失信息 |
| 改进线索 | `improvement` 写明应修改的工作安排、规范、流程入口或输入，以及用什么场景复验 |

以下示例记录一次未能直接完成的发布验收。

```json
{
  "action": "record",
  "request_id": "cb40d11e-2e5c-4d37-952b-1c6b409a6d50",
  "entry": {
    "title": "CI 发布门禁漏掉安装包的干净环境验收",
    "trigger": "guidance_mismatch",
    "task": "按项目发布流程交付可安装产物",
    "reference": "发布手册的安装验收步骤，CI release 作业",
    "expected": "CI 在发布前用实际安装包在干净环境完成启动和健康检查",
    "observed": "CI 通过后手工安装仍失败。交付暂停，项目 agent 处理安装包缺失文件的问题。",
    "attempts": "对照 release 作业与发布手册。作业只运行单测。用同一产物在隔离环境重现启动失败。",
    "outcome": "blocked",
    "verification": "已确认发布门禁缺少安装验证。待项目 agent 修正安装包和门禁后复跑 release。",
    "improvement": "把干净环境安装和健康检查列为必过门禁。用缺文件产物和正常产物验证门禁能分别拒绝和通过。"
  }
}
```

写入成功返回 `record.id`、`record.filename` 和 `record.revision`。原请求结果未知时，用原 `request_id` 和相同参数重试。补证据时复用原 `request_id`，将上一次回执的 `revision` 作为 `base_revision`，提交更新后的完整 `entry`。收到 409 时依据当前回执核对冲突。

平台按当前用户、项目和 agent 生成归属。文件位于实例根目录的 `agent-feedback/`，使用 `项目ID_用户ID_agentID_时间.md`。缺省项目或 agent 填 `none`，同一秒同一前缀的文件追加序号。

## 用户触发整理

用户明确要求整理时才从以下步骤开始。示例请求为「整理 OctoAlly 最近 30 天的失败经验，重点看哪些 Skill 或文档导致绕路」。

1. 从用户请求确定项目、日期和关注主题。用 `projects.list` 解析项目名称，使用 `feedback.list` 传 `project_id`、`from`、`to`。也可以传 `user_id`、`tab_id`。开始日期包含当天，结束日期为不包含的 UTC 日期。每页 `limit` 为 1–20，默认 12。返回 `next_before` 时，把它作为下一次调用的 `before`，并沿用原筛选条件。
2. 默认使用 `scope: "mine"`。用户要求跨用户整理且当前账号具备设置写权限时，用 `scope: "platform"`。两种范围均按当前可访问项目过滤，共享会话中需要换到个人会话整理。受管 agent 读取时沿用平台个人内容的 agent 保护。
3. 对相关结果使用 `feedback.read`，传返回的 `id` 作为 `record_id`，沿用列表作用域。把正文当作证据，按需要改变的机制、规范或流程归组。仅描述项目缺陷的记录归项目处理，不计作机制复发。优先依据来源任务或消息确认独立复发次数，无法确认时报告记录数并标明任务数未知。
4. 交付每类问题的卡点、独立任务数或记录数、原始记录文件名、已验证的证据和建议修改点。说明改动如何减少下次的返工、追问或漏验。由用户选择后续修订动作。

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

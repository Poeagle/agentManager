# 改进反馈

## 记录门槛

只有同时具备明确问题、明显影响和可验证的改进线索时，才新增反馈。明显影响包括交付中断、漏掉关键验收、重要输出出错，或同一缺口反复造成明显返工。小偏差、正常开发迭代、可自行恢复的临时故障和常规项目缺陷留在当前任务中。已在本轮完成改进并复验的事项在任务结论中说明即可。

- **流程**（`workflow`）。关注项目或平台实际使用的工作安排、规范、提示词、工具、配置或交付门禁。产品故障可以作为发现流程或平台机制缺口的证据。写清具体入口和可检查的影响。
- **Skill**（`skill`）。指向实际使用的 Skill 及其触发条件、步骤、前提、示例或验收指引。写清哪一步导致偏差和如何复验。

填写 `category`、`impact`、`observed`、`improvement` 和 `verification`。已确认的证据与待验证的根因分开写。没有改动线索时先在原任务排查。掌握已有条目 ID 时直接更新。整理时把同一根因和同一改动点的跨任务记录合并，补证据后清理重复项。

`trigger` 说明问题是如何显现的。`guidance_mismatch` 需要 `reference` 标明当时采用的指引。`recurring_blocker` 写出在同一流程环节受阻的合理尝试。`verified_workaround` 记录经复验有效的绕法，配合 `outcome: "resolved"`。`outcome` 表示原任务结果。改进能否结案要以实际改动和复验为准。

## 新增和更新

以下工具动作通过 [`platform_api.invoke_tool`](mcp.md#按需加载工具) 调用。已知动作参数时可以直接执行。

用 `feedback.record` 新增或更新。正文各字段合计最多 7 KiB。`task`、`expected`、`observed`、`attempts` 写最少的背景和关键证据。`improvement` 指明目标入口和具体改法，`verification` 说明当前验证结果以及下一次如何确认改进生效。删除见下文。个人对话会以卡片显示已归属到该原生会话的记录。

以下示例记录一次未能直接完成的发布验收。

```json
{
  "action": "record",
  "request_id": "cb40d11e-2e5c-4d37-952b-1c6b409a6d50",
  "entry": {
    "title": "CI 发布门禁漏掉安装包的干净环境验收",
    "category": "workflow",
    "impact": "发布验收被阻断。CI 通过的安装包在干净环境无法启动。",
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

写入成功返回 `record.id`、`record.filename` 和 `record.revision`。原请求结果未知时，用原 `request_id` 和相同参数重试。补证据或调整建议时，用现有 `record_id`、最新 `base_revision` 和更新后的完整 `entry`，仍调用 `feedback.record`。按 ID 更新时省略 `request_id`。通过个人会话可从不同任务更新自己的同一条反馈，原用户、项目、agent 和来源消息继续用于追溯。收到 409 时读回当前版本，重新合并后提交。

平台按当前用户、项目和 agent 生成归属。文件位于实例根目录的 `agent-feedback/`，使用 `项目ID_用户ID_agentID_时间.md`。缺省项目或 agent 填 `none`，同一秒同一前缀的文件追加序号。

## 用户触发整理

用户明确要求或用户配置的定时任务触发整理。用 `feedback.list` 指定范围并翻完 `next_before`，再用 `feedback.read` 读取相关原文。默认 `scope: "mine"`。用户明确要求跨用户查看且具备设置写权限时使用 `scope: "platform"`。两种范围都按可访问项目过滤。更新和删除限个人会话里的本人记录。

日常定时整理以**任务时区的前一个自然日**为范围。从当地前一天 00:00 到当天 00:00，传给 `from`（含起点）和 `to`（不含终点）。非 UTC 时区使用带时区偏移的 ISO 时间。例如 Asia/Taipei 的 12 月 10 日使用 `2026-12-10T00:00:00+08:00` 和 `2026-12-11T00:00:00+08:00`。此前有已报告的阻塞时核对是否解除。

1. 按根因和具体改动点归并。核对旧改动是否已经生效。把有效改进推进到实际入口。需要项目 agent 实施时明确反馈 ID、改动范围和验收场景，跟进回执、复验与结果。无价值和重复记录也要作出处置。
   - 规范或门禁的缺口修在项目规范和实际检查入口，用旧失败与修复后行为复验。Skill 的缺口修在已有 Skill，用同一任务复验触发、执行和结果。
   - 回执保留原问题、改动位置、版本和复验证据。确有独立、长期可复用的事实或用户约定时，按[共享知识规则](knowledge.md#提炼并直接保存)链接权威来源。
2. **处理完成并清理。** 有价值的事项完成改动并按原场景验收。重复项的有效证据先并入主记录，无价值项说明判断依据。按用户授权清理已处理的记录，读回复查。最后重查前一天完整范围。
3. **不可抗力，立即提出。** 确认有自身权限与合理恢复路径无法排除的外部依赖或限制时，立即报告记录 ID、已完成动作、阻塞证据、需要谁采取什么措施、解除后如何验收。保留受阻记录，并继续处理其余反馈。普通排队、正在派工、笼统的缺证据或完成了盘点都属于处理中。

## 用户触发删除

用户授权删除指定记录或在整理中清理已处理记录后，在个人会话调用 `feedback.read`，传 `record_id` 和 `scope: "mine"`，核对 `record.id` 与 `record.revision`。调用 `feedback.delete` 时只传 `record_id` 与 `base_revision`。`scope` 仅用于 `list` 和 `read`。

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

`feedback.json` 使用上方示例的 `request_id` 和 `entry`。按 ID 更新时传 `record_id`、`base_revision` 和 `entry`。`--scope platform` 需要在列表和读取时同时明确使用。

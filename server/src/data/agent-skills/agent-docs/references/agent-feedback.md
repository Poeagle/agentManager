# 改进反馈

## 记录门槛

只有同时具备明确问题、明显影响和可验证的改进线索时，才新增反馈。明显影响包括交付中断、漏掉关键验收、重要输出出错，或同一缺口反复造成明显返工。小偏差、正常开发迭代、可自行恢复的临时故障和常规项目缺陷留在当前任务中。已在本轮完成改进并复验的事项在任务结论中说明即可。

- **流程**（`workflow`）。关注项目或平台实际使用的工作安排、规范、提示词、工具、配置或交付门禁。产品故障可以作为发现流程或平台机制缺口的证据。写清具体入口和可检查的影响。
- **Skill**（`skill`）。指向实际使用的 Skill 及其触发条件、步骤、前提、示例或验收指引。写清哪一步导致偏差和如何复验。

填写 `category`、`impact`、`observed`、`improvement` 和 `verification`。已确认的证据与待验证的根因分开写。没有改动线索时先在原任务排查。同一根因和改动点已有记录 ID 时，更新原记录。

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

## 按任务查询和整理

仅在用户明确要求或用户配置的整理任务中读取反馈。查询范围、处理动作和交付要求由任务指定。

- `feedback.list` 默认查本人记录（`scope: "mine"`）。用户明确要求跨用户查看且具备设置写权限时可用 `scope: "platform"`。两种范围都按可访问项目过滤，均可按 `project_id`、`user_id`、`tab_id` 筛选。
- `from`（含）和 `to`（不含）接受 UTC 日期或带时区偏移的 ISO 时间。默认按创建时间 `created_at` 筛选。要包含旧记录的新证据，用 `time_field: "updated_at"` 按最后一次变更筛选。新增记录和升级前缺少更新时间的记录以创建时间为起点。重复保存相同内容沿用原时间。
- 翻页时保留筛选条件，把 `next_before` 传给下一页的 `before`，返回 `null` 表示已到末页。例如 `{"action":"list","time_field":"updated_at","from":"2026-12-01","to":"2026-12-08"}`。
- `feedback.read` 使用相同的 `scope` 和选中的 `record_id` 读取正文与版本。需要补充复验结果时，用 `feedback.record` 更新原记录，在 `verification` 写明改动位置、版本、验证结果和待验项。更新和删除限个人会话里的本人记录。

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
python3 scripts/platform_api.py list-feedback --project-id PROJECT_ID --time-field updated_at --from 2026-11-04 --to 2026-12-05 --limit 20
python3 scripts/platform_api.py read-feedback RECORD_ID --scope mine
python3 scripts/platform_api.py delete-feedback RECORD_ID --base-revision REVISION
```

`feedback.json` 使用上方示例的 `request_id` 和 `entry`。按 ID 更新时传 `record_id`、`base_revision` 和 `entry`。`--scope platform` 需要在列表和读取时同时明确使用。

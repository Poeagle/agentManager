# 改进反馈

## 任务结束前主动反思

发现漏项时先在本任务内补齐，按原要求复核交付。主动提交须有证据支持可复用改进，例如同类反复遗漏且有实际影响、首次发现有证据的具体流程、提示、工具或 Skill 缺陷，或已验证可推广的解法。已解决的案例也适用。

一次追问只算一次。单次漏交文件或链接、一次提醒后补齐、普通修订或追加要求，在没有其他可复用改进证据时省略反馈。仅凭被追问或缺少预防措施不足以提交。提交者记录观察到的事实，superAgent 负责归因、去重和验收。

| 场景 | 处理方式 |
|---|---|
| 用户要求报告和接入指南，答复只附报告链接。用户问「接入指南呢？」后补齐。 | 核对两份链接并完成交付。没有其他改进证据时省略反馈。 |
| 初版通过验收，用户追加普通修订。 | 完成修订并复核，省略反馈。 |
| 用户反复提醒外层不应滚动，多次返工后已补 2cfe6fa6 的回归。 | 提交重复遗漏、实际返工和提交或测试证据。 |
| 首次发现交付工具输入两份已生成的附件，回执只含第一份链接。 | 提交工具缺陷、用户无法从回执打开第二份附件的影响及可复现的输入和输出。 |
| 同一验收步骤受阻，替代步骤已在适用入口复验并确认可复用。 | 提交已验证的解法、实际收益和复验结果。 |

## 新增和更新

直接调用 `feedback` 的 `record` 动作。提交线索只填以下三个字段。

```json
{
  "action": "record",
  "happened": "Skill 弹窗外层滚动条在用户反复提醒后才修复",
  "impact": "用户重复提出同一条验收要求，开发多次返工",
  "evidence": "提交 2cfe6fa6 补了回归，三个入口实测外层溢出均为 0 px"
}
```

成功返回 `record.id`、`record.filename` 和 `record.revision`。平台绑定当前用户、项目、agent 和原生会话，渠道调用还能绑定来源消息。会话卡片按原生会话归属显示。工具表尚无 `feedback` 时，沿用本会话，通过 `platform_api` 的 `invoke_tool` 提交。读取回执时沿用同一入口，将返回的记录 ID 传给 `read`。

```jsonl
{"action":"invoke_tool","tool":"feedback","arguments":{"action":"record","happened":"同一表格修复后外层滚动条再次出现","impact":"用户需要再次提醒并等待修正","evidence":"验收截图和覆盖外层滚动的回归用例"}}
{"action":"invoke_tool","tool":"feedback","arguments":{"action":"read","scope":"mine","record_id":"RECORD_ID"}}
```

结果未知时在同一来源用原参数重试。省略 `request_id` 时，同一来源与相同三项正文共用一次写入。记录一件三项正文完全相同的独立事件时可提供新的 `request_id`。线索正文合计最多 7 KiB。

整理后补充本人反馈时，用 `record_id`、当前的 `base_revision` 和完整 `entry` 调用同一动作。原用户、项目、agent 和来源消息保留。需要直接创建完整记录时，用 `request_id` 和 `entry`。以下是按 ID 补充的参数示例。

```json
{
  "action": "record",
  "record_id": "RECORD_ID",
  "base_revision": "CURRENT_REVISION",
  "entry": {
    "title": "Skill 弹窗外层滚动验收",
    "category": "workflow",
    "impact": "用户多次重复同一验收要求。",
    "trigger": "guidance_mismatch",
    "task": "修复 Skill 文件弹窗滚动。",
    "reference": "用户要求外层固定，仅目录和内容区滚动。",
    "expected": "三个入口的弹窗外层均无溢出。",
    "observed": "用户多次指出外层仍能滚动。",
    "attempts": "调整布局并补上三入口回归。",
    "outcome": "resolved",
    "verification": "提交 2cfe6fa6，三个入口外层溢出均为 0 px。",
    "improvement": "将三个入口的外层溢出检查纳入日常浏览器回归。"
  }
}
```

完整记录保留既有 `trigger` 和 `outcome` 枚举。`guidance_mismatch` 提供 `reference`，`verified_workaround` 对应 `outcome: "resolved"`。待确认原因写为假设。收到 409 时读回当前版本，合并后再更新。

## 按任务查询和整理

仅在用户明确要求或用户配置的整理任务中读取反馈。查询范围、处理动作和交付要求由任务指定。

- `feedback.list` 默认查本人记录（`scope: "mine"`）。用户明确要求跨用户查看且具备设置写权限时可用 `scope: "platform"`。两种范围都按可访问项目过滤，均可按 `project_id`、`user_id`、`tab_id` 筛选。
- `from`（含）和 `to`（不含）接受 UTC 日期或带时区偏移的 ISO 时间。默认按创建时间 `created_at` 筛选。要包含旧记录的新证据用 `time_field: "updated_at"` 按最后一次变更筛选。新增记录和升级前缺少更新时间的记录以创建时间为起点。重复保存相同内容沿用原时间。
- 翻页时保留筛选条件把 `next_before` 传给下一页的 `before`，返回 `null` 表示已到末页。例如 `{"action":"list","time_field":"updated_at","from":"2026-12-01","to":"2026-12-08"}`。
- `feedback.read` 使用相同的 `scope` 和选中的 `record_id` 读取正文与版本。需要补充复验结果时用 `feedback.record` 更新原记录，在 `verification` 写明改动位置、版本、验证结果和待验项。更新和删除限个人会话里的本人记录。

## 用户触发删除

用户授权删除指定记录或在整理中清理已处理记录后在个人会话调用 `feedback.read`，传 `record_id` 和 `scope: "mine"`，核对 `record.id` 与 `record.revision`。调用 `feedback.delete` 时只传 `record_id` 与 `base_revision`。`scope` 仅用于 `list` 和 `read`。

```json
{"action":"read","record_id":"RECORD_ID","scope":"mine"}
```

```json
{"action":"delete","record_id":"RECORD_ID","base_revision":"REVISION"}
```

`deleted: true` 表示 Markdown 文件和索引已永久删除。用同一个 `record_id` 和 `scope: "mine"` 读回时应返回 404。版本冲突时先核对更新内容。结果未知时用原 ID 和版本重试，再读回核对。

### Python 备用命令

MCP 不可用时在本 Skill 目录运行：

```sh
python3 scripts/platform_api.py record-feedback < feedback.json
python3 scripts/platform_api.py list-feedback --project-id PROJECT_ID --time-field updated_at --from 2026-11-04 --to 2026-12-05 --limit 20
python3 scripts/platform_api.py read-feedback RECORD_ID --scope mine
python3 scripts/platform_api.py delete-feedback RECORD_ID --base-revision REVISION
```

`feedback.json` 使用上方工具示例的字段，省略 `action`。`--scope platform` 需要在列表和读取时同时明确使用。

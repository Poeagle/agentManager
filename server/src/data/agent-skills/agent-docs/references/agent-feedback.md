# 改进反馈

## 任务结束前主动反思

在权限内直接解决问题并复验。根据后续价值选择把结论写入记忆、改进 Skill、补回归测试或留一条反馈。已解决且验证充分时通常无需另报。已有记录可直接补复验结果。尚有影响、需要稍后验证或值得保留的发现，都可以记录，由当前 agent 判断。

| 场景 | 可选做法 |
|---|---|
| 用户提醒缺一份指南链接 | 核对两份链接并完成交付。没有其他改进证据时省略反馈。 |
| 首次发现交付工具输入两份已生成的附件，回执只含第一份链接 | 先补齐交付。能修时修复并测试。仍需上游处理时记录输入、输出和影响。 |
| Skill 缺了窄屏检查 | 修订并实测，用 `skill.use` 记录新版本结果。有原反馈时直接复验。 |

## 新增和更新

会话里的反馈卡片 `GET /api/sessions/:id/feedback` 仅供浏览器使用。获准查看记录时用 `feedback.list` 或 `feedback.read`。

直接调用 `feedback` 的 `record` 动作。提交线索只填以下三个字段。完整记录的 `entry` 与这三个顶层字段互斥。创建完整记录提供 `request_id`，按已有记录 ID 修改提供 `record_id` 和 `base_revision`。

```json
{
  "action": "record",
  "happened": "Skill 弹窗在窄屏仍出现外层滚动条",
  "impact": "用户重复提出同一条验收要求，开发多次返工",
  "evidence": "窄屏下外层可滚动 24 px，宽屏为 0 px"
}
```

成功返回 `record.id`、`record.filename` 和 `record.revision`。平台绑定当前用户、项目、agent 和原生会话，渠道调用还能绑定来源消息。会话卡片按原生会话归属显示。读取回执时将记录 ID 传给 `feedback.read`。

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

## 复验已有记录

个人会话中用原回执追加改动和依据，保留原始报告和历次复验。`review` 也可随 `record` 提交。`passed` 使 `record.state` 变为 `resolved`，`pending` 和 `recurred` 使其变为 `open`，最近结果见 `last_review`。完整记录没有复验时按 `entry.outcome` 判断，普通线索为 `open`。整篇 Markdown 限 8 KiB。

```json
{"action":"verify","record_id":"RECORD_ID","base_revision":"CURRENT_REVISION","review":{"change":"preview-check v2 加入窄屏检查","status":"passed","evidence":"三个入口 360 px 宽时外层溢出均为 0 px"}}
```

## 按任务查询和整理

仅在用户明确要求或用户配置的整理任务中读取反馈。查询范围、处理动作和交付要求由任务指定。

- `feedback.list` 用 `state: "open"` 查待处理，`resolved` 查已解决，省略包含全部。按状态过滤后空页仍可能有 `next_before`。默认查本人记录（`scope: "mine"`）。用户明确要求跨用户查看且具备设置写权限时可用 `scope: "platform"`。两种范围都按可访问项目过滤，均可按 `project_id`、`user_id`、`tab_id` 筛选。
- `from`（含）和 `to`（不含）接受 UTC 日期或带时区偏移的 ISO 时间。默认按创建时间 `created_at` 筛选。要包含旧记录的新证据用 `time_field: "updated_at"` 按最后一次变更筛选。新增记录和升级前缺少更新时间的记录以创建时间为起点。重复保存相同内容沿用原时间。
- 翻页时保留筛选条件把 `next_before` 传给下一页的 `before`，返回 `null` 表示已到末页。例如 `{"action":"list","time_field":"updated_at","from":"2026-12-01","to":"2026-12-08"}`。
- `feedback.read` 使用相同的 `scope` 和选中的 `record_id` 读取正文与版本。需要补充复验结果时用 `feedback.verify`。更新和删除限个人会话里的本人记录。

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
python3 scripts/platform_api.py list-feedback --state open --project-id PROJECT_ID --time-field updated_at --from 2026-11-04 --to 2026-12-05 --limit 20
python3 scripts/platform_api.py read-feedback RECORD_ID --scope mine
python3 scripts/platform_api.py delete-feedback RECORD_ID --base-revision REVISION
```

`feedback.json` 使用上方工具示例的字段，省略 `action`。`--scope platform` 需要在列表和读取时同时明确使用。

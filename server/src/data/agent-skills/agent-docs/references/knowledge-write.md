# 保存和更新知识

主动记录会影响后续判断的知识，无需等待用户提醒。任务结束前复盘这次有哪些新结论值得下次沿用，及时补记遗漏。用户明确要求记住的内容必须用 `retention=requested` 保存，核对回执，无法保存时说明原因。

写入前用 `memory.search` [查找并读回原条目](knowledge-use.md)。同用途有变化用 `memory.update` 原地更新，新用途用 `memory.add`。没有新增价值就跳过，避免重复记录。个人信息只写入私有范围。Skill 用 `skill.create / update`。提交完整正文。跨项目查询后按任务指定的目标范围写入。

跨项目写入和合并要在同一目标项目重新读取条目版本。例如 `{"action":"update","scope":"project","project_id":"TARGET","item_id":"rule","base_revision":3,"request_id":"unique-4","reason":"更新现行规则","title":"规则","description":"适用条件","content":"修订后的完整正文"}`。Skill 的 `create` 和 `update` 同样支持 `project_id`。备用命令 `python3 scripts/platform_api.py write-knowledge --scope project --project-id TARGET` 从标准输入读取变更 JSON。需要目标项目编辑权；永久删除项目共享记忆另需删除权。403 或 404 停止，409 在原目标读回再判断，不回退到来源项目。

写入传 `item_id`、`request_id` 和 `reason`。新建时选新的小写条目 ID，每次新写入生成独立请求 ID。MCP 新建默认 `base_revision: 0`，备用命令显式填 0。用 [describe_tool](mcp.md#按需加载工具) 查当前动作示例。更新、归档和恢复用当前的 `revision` 作为 `base_revision`。写入默认当前项目，平台写入需要设置写权限。发生冲突时重新读取当前条目。

写入回执的 `item.revision` 表示生效版本。若返回 `item.persistence`，`queued` 表示已可读、文件待写回，`retrying` 表示文件写回失败后自动重试，`synced` 表示该范围已同步。需要核对磁盘状态时用 `memory.read` 或 `skill.read` 传 `scope` 和 `item_id` 读最新版本。收到排队回执后无需重复写入。遇到 503 时沿用原请求 ID 和参数重试。

客户端简化参数展示时，可在 `memory` 工具总说明中查看关键词规则。更新记忆或 Skill 时省略 `keywords` 保留原词。新建时省略默认为空，合并时省略沿用主条目的关键词。传数组会整体替换，传 `"keywords": []` 清空。最多 12 个关键词，每个去除首尾空白后为 1 至 80 个字符。收到 400 时按 `fields` 指明的位置修正后再提交。只更新正文时，沿用下例的完整写入格式，改用当前版本号和新的请求 ID，省略 `keywords` 一行。

共享 Skill 的写入范围和变更编号规则与 `memory` 相同。内置 Skill 随平台版本发布，个人下载包通过 Skills 面板管理。

## 先判断是否值得保留

保留长期偏好与纠正、项目约定、设计决策及理由、权限边界、关键例外和已验证的排障经验与解决方案。普通实现、字段、工单、单次验收和临时状态留在项目资料。先核实对象、范围和依据。分清事实、个人偏好及其例外，明确纠正只替换同一范围的旧判断。时间先后不能证明真伪，冲突未解先核实，不追加并列说法。普通产品需求不自动成为长期个人偏好。明确偏好和授权边界必须保留。把整个旧正文放在新段落前后会返回 409，偏好同样适用。此时只改动判断有变化的部分，重写为一份完整规则。若只是补依据，不改正文。更改明确偏好的标题须有明确纠正或撤销。

相同结论再次通过验证可用 `memory.use`。

`memory.read`、`skill.read` 按范围与 ID 读取。`item.effectiveness` 给出本版事件数、各结果次数、争议、独立通过数和最近时间，无结果时省略。每条保留最近 32 次。写者用 `history:true` 查看保留版本的统计和最近六条 `signals`。409 时核对版本，旧版结果不能转记新版。

`memory.add/update` 和备用 `write-knowledge` 的记忆写入可传 `retention`。明确要求记住用 `requested`，该条后续版本也受保护，不参与梦境。主动保存新的可复用判断用 `decision`，例如把已验证的排障条件和解决方法写入同一条记忆。无价值时直接跳过调用，已构造写入可传 `skip`，返回 `skipped:true`，不生成版本。省略沿用原写入行为。

复用权威入口。如果规则已写入项目规范、测试门禁或已发布 Skill，日常执行以该入口为准。有独立检索价值时在记忆中写适用条件和入口链接。反馈记录保留原问题及复验证据。比如权限夹具导致返工，角色与预期结果写入验收门禁和测试，反馈回执指向对应测试。值得复用的操作步骤可按[提炼条件](knowledge.md#判断记忆是否值得写成-skill)整理成 Skill。

启动目录按作用域展示有限的标题。标题未出现时用任务关键词搜索。已发布的条目按原权限持续可查。

每条记忆只回答一个问题。标题写规则，描述写何时查，正文第一句给出下次能直接采用的结论。只留会改变做法的条件、例外、命令和数值。更新时改原文，删掉重复和过时内容。过程留在对话归档，`reason` 简述改动依据，必要时用 `message_id` 指向[原话](memory.md)。

简单规则一句即可。复杂时从结论逐点展开条件、必要依据和会改变结论的例外。每点增加信息，删去同义反复，不推测原因。复杂分支、控制、数据流或依赖用独立 Mermaid 代码块，对比用简表。仅在更清楚时配图，配一句结论，逐项核对箭头和原意，不重复正文。Agent 写入最多两张图，渲染失败时修正语法或改用表格，读回详情检查展示。

任务 ID、路径和命令只有下次操作确实需要时才保留，跟在对应动作旁。生效日期留在规则里，截图日期、提交回执和本轮测试结果放在依据里。缺少依据先核实。

例如用户要求预览环境免备份，可这样写。

| 字段 | 内容 |
| --- | --- |
| 标题 | 发布前备份配置，预览环境除外 |
| 描述 | 选择发布前的检查步骤时查阅 |
| 正文 | 发布前导出配置，预览环境可跳过。 |
| reason | 用户明确了预览环境的例外。 |

Skill 写适用场景、前置条件、操作和验收。可把验证过的小脚本脱敏后放到 Markdown 代码块，注明环境、输入与预期输出。修订后按需用 `skill.use` 记录实测结果。流程问题按[任务结束前主动反思](agent-feedback.md#任务结束前主动反思)判断是否提交。

```sh
python3 scripts/platform_api.py write-knowledge --scope project <<'JSON'
{
  "request_id": "table-width-verified-8a21",
  "operation": "write",
  "kind": "skill",
  "item_id": "ui-table-layout",
  "base_revision": 0,
  "title": "表格窄屏布局检查",
  "description": "修复项目表格列宽或横向溢出时使用",
  "keywords": ["表格", "列宽", "窄屏"],
  "content": "## 验证步骤\n\n用项目测试夹具检查窄屏表格。先复现横向溢出，再验证表头、数据行和操作列。",
  "reason": "使用 UI 回归用例复现并验证了修复。"
}
JSON
```

新条目用 `base_revision: 0`。更新用 `write` 覆盖固定路径的正文，提交完整内容和当前 `revision` 作为 `base_revision`。`archive` 将条目从检索和启动目录下线。`restore` 恢复当前归档的条目，`base_revision` 和 `revision` 都填归档后的当前变更编号。查到本 agent 的归档消息时可带上 `message_id`。已发布的记忆自动参与启动目录排序。

保存成功后授权 agent 下次查询即读取当前正文。如果返回 409 先获取当前条目再决定如何更新。`read-knowledge --history` 可查归档编号和[合并前的可恢复版本](knowledge.md#恢复合并前的记忆)。普通编辑可恢复近期保留的正文，旧卡片保留保存原因。

网页从 `GET /api/knowledge/tabs/:tabId/changes` 读取本 agent 在当前对话里保存的 `changes`。其他 agent 发布或更新的条目在「Skills → 共享知识」按权限查看。Agent 用 `memory` 或 `skill` 搜索并读取最新正文。

Agent 收到的实时通知列出变更条目的 `scope`、`kind`、`id`、`operation`，以及可用的标题、版本和所有者。按作用域读已发布的记忆或 Skill 时，向 `memory.read` 或 `skill.read` 传 `scope` 和 `item_id`，后者取通知中的 `id`。目录里的 Skill 另用 `source` 和 `skill_id`。受赠条目附带 `owner_id`。归档、永久删除和撤销授权后按读取结果更新当前判断。新建或恢复会话时使用最新目录。

按用途和受众选择作用域。个人范围使用 `write-knowledge --scope private-platform` 或 `--scope private-project`，权限以当前用户的 Agent API 写权限为准。确认经验适用于所有项目并有平台设置写权限时可使用 `write-knowledge --scope platform`，或从「Skills → 共享知识」推广现有项目条目。对话历史加载后 agent 在相应轮次显示保存动作和条目名。空会话的记录可从共享知识查看。当前卡片和详情展示固定正文路径。Skill 目录可浏览 `SKILL.md` 及同目录中的参考文件和脚本。旧版待审核内容可从「旧版草稿」读取和保存。

收到 `memory_maintenance` 时按[整理流程](knowledge.md)核对。

## 长期偏好与纠正

仅在本人 `private-project` 或 `private-platform` 的 `memory.add / update / observe` 传 `preference_signal`。先搜同一主题，读本人的当前条目。标题写成带适用条件的一句默认做法，用正文保留细节。临时要求只用于本次，不写证据。权限边界和影响后续决策的硬规则按需写普通记忆。

| 情形 | 信号和验收 |
|---|---|
| 用户明确长期要求或纠正 | `explicit` 写入最新结论，立即生效。明确偏好不自动过期或降权 |
| 重复行为提供独立依据 | `support` 首次为 candidate，第二次为 stable |
| 推断与新证据冲突 | `conflict` 暂停使用，状态 disputed。再次积累两次独立支持可恢复 |
| 用户撤销默认设置 | `clear` 更新标题和正文，移除偏好属性，保留普通记忆。条目整体失效用归档 |

对已有推断偏好用 `memory.observe` 只提交新证据，原文和关键词保持不变。第二次独立选择先列结论时，可提交 `{"action":"observe","scope":"private-project","item_id":"report-order","base_revision":1,"request_id":"report-order-check2","preference_signal":"support","reason":"第二次独立选择先列结论"}`。只接受 support 或 conflict，返回最新 revision 和偏好状态，无需再交正文。备用命令用 `write-knowledge`，将 `action` 换为 `operation`，指定 `kind` 为 `memory`，`scope` 用命令行传入。

每次在 reason 写明独立依据，能定位归档消息时附 message_id。相同请求沿用 request_id。重复证据、过期版本或对明确偏好自动降权会返回 409，读回原条目再判断。普通更新改标题会移除偏好分类，需要保留明确偏好时一并传 explicit。

例如用户明确要求后续报告默认使用 Markdown，确认没有同主题记忆后调用 memory。

```json
{"action":"add","scope":"private-platform","request_id":"reports-default-1","item_id":"report-format","title":"报告默认使用 Markdown","description":"生成报告时适用","content":"默认交付 Markdown 文件，临时指定格式时遵循当次要求。","preference_signal":"explicit","reason":"用户明确指定后续报告的默认格式"}
```

备用命令 `python3 scripts/platform_api.py write-knowledge --scope private-platform` 从标准输入接收 JSON。把示例中的 action 和 scope 换为 `"operation":"write","kind":"memory","base_revision":0`。读回 item.preference 的 status、support、conflicts 和 last_evidence_at。推断偏好连续 90 天无新依据为 stale，需重新积累支持。候选、争议或过期项只供核查。启动摘要只选本人的已确认偏好，当前要求优先于默认值。

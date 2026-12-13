# 个人与共享知识

记忆正文、标题和搜索索引在磁盘加密。读取可见记忆请使用 `memory.search` 和 `memory.read`，平台按现有作用域鉴权与解密。

记忆和 Skill 使用相同的作用域。个人作用域的所有者由服务端按当前登录的 AgentManager 用户识别。

| 作用域 | 生效范围 | 可见性 |
| --- | --- | --- |
| `project` | 当前项目 | 项目内有权限的用户 |
| `platform` | 所有项目 | 平台有权限的用户 |
| `private-project` | 当前项目 | 自己及指定接收者 |
| `private-platform` | 所有项目 | 自己及指定接收者 |

## 按人授权

个人条目默认仅所有者可用。网页从条目「详情 → 按人授权」选择或移除接收者。个人记忆、个人发布的 Skill 和从市场下载的「我的 Skills」都支持。项目个人条目的接收者还需有该项目访问权。

1. 用 `memory.access` 或 `skill.access` 查询自己条目的授权名单和候选用户。个人知识用 `scope` 和 `item_id`，市场下载用 `source: "personal"` 和 `skill_id`。项目条目默认使用当前项目，也可以传 `project_id`。
2. 用同一工具的 `grant` 或 `revoke`，沿用条目参数并传 `recipient_id`。例如 `memory` 传 `{"action":"grant","scope":"private-platform","item_id":"review-guide","recipient_id":"<用户 ID>"}`。
3. 接收者搜索记忆或列出 Skills，读取时带回返回的 `owner_id`。接收者只能读取当前内容和 Skill 文件。群聊、禁用个人知识的会话和共享 agent 跳过获授权条目。撤销后新的读取会失败，先前已经下载或写入对话的内容仍在原处。

无 MCP 时，从 `agent-docs` 目录执行 `python3 scripts/platform_api.py list-knowledge-access private-platform memory review-guide`。用 `set-knowledge-access private-platform memory review-guide <用户 ID>` 授权，加 `--revoke` 撤销。读取接收的条目时，`read-knowledge` 加 `--owner-id=VALUE`。平台 Skill 客户端的 `files`、`read` 和 `copy` 也用同一写法。等号可让以连字符开头的所有者 ID 按值解析。

启动上下文按权限提供记忆标题与 Skill 目录，正文按需读取。用于个人偏好和交付位置的信息可用 `private-platform`。已使用个人知识的 agent 可按[分层权限与分享](access.md#分层权限与分享)向指定成员分享确认过的正文。计划直接共用对话时，创建时可关闭「使用个人记忆与 Skill」。


个人工作目录、外部服务访问方式和凭据文件位置使用 `private-platform`，正文只保存路径、变量名和用法。项目协作约定使用 `project`。升级时已启用的旧共享资源说明迁入所有者的个人记忆，旧项目提示词迁入对应项目。凭据文件继续由本地维护。

## 快速查找

受管会话使用 [`memory` 和 `skill`](mcp.md)。`memory.search` 和 `skill.search` 按相关性跨范围排序，完整标题优先。同分时项目优先于平台，同一范围内个人优先。收到 `next_offset` 时沿用筛选条件，将它传给下一页的 `offset`，末页省略该字段。例如首次 `{"action":"search","query":"验收","limit":5}` 返回 `next_offset: 5`，下一次加 `"offset":5`。Python 备用命令用 `--offset 5`。

盘点本项目记忆时省略关键字。查具体主题时使用动作和对象作为关键字。已知条目 ID 时可直接读取。列表返回作用域、类型、ID、用途、当前 `revision` 和 `agent_read_count`。平台上的 Agent 正文读取会增加次数。清理时将读取次数作为重要依据，并核对条目是否仍然适用或已被其他知识覆盖。

新会话的启动目录按作用域列出最多 20 个记忆标题，实际数量受字符预算限制。用标题和对应的 `scope` 查找条目。目录之外的记忆也可用 `memory.search` 按主题检索，单次默认返回 5 条，最多 50 条。结果较多时指定作用域并细化关键词。

```sh
python3 scripts/platform_api.py find-knowledge --scope private-platform --kind memory
python3 scripts/platform_api.py read-knowledge private-platform memory "$item_id"
python3 scripts/platform_api.py find-knowledge --scope project --kind memory
python3 scripts/platform_api.py find-knowledge "表格窄屏约定" --scope project --kind memory
python3 scripts/platform_api.py read-knowledge project memory "$item_id"
python3 scripts/platform_api.py find-knowledge "表格 列宽" --kind skill --limit 3
python3 scripts/platform_api.py read-knowledge project skill ui-table-layout
python3 scripts/platform_api.py find-knowledge "窄屏" --scope project --kind memory
python3 scripts/platform_api.py find-knowledge --project-id "$project_id" --kind memory
python3 scripts/platform_api.py read-knowledge project memory "$item_id" --project-id "$project_id"
```

共享 Skill 也出现在当前 agent 的 Skills 目录中。可用 `platform_skills.py read project <id>` 或 `read platform <id>` 读取。查询指定项目的 Skill 文件时，对 `files project <id>` 或 `read project <id>` 加 `--project-id`。

## 自动精简同主题记忆

记忆写入回执出现 `memory_maintenance` 时，在当前任务内检查这个作用域。它返回 `scope`、`active_count` 和 `threshold`。初始整理阈值是每个作用域 40 条已发布记忆，达到后仍可保存条目。具备写权限的 Agent 在启动目录看到项目待整理提醒时，同样按提醒中的作用域和阈值处理。

1. 用 `memory.search` 搜写入条目的主题和相近关键词，或从启动目录挑出主题相近的项目记忆。限定提示中的作用域，只读取相关条目。个人作用域跳过带其他人 `owner_id` 的结果。
2. 只有同主题、同用途的记忆才合并。保留适用条件、已验证依据和会影响判断的例外。发现冲突时先核实。个人记忆可用 `memory.access` 核对授权对象，授权不同则分别保留。
3. 用 `memory.merge` 传本次整理的 `scope`、保留条目的 `item_id`、当前 `base_revision`、完整的 `title`、`description`、`content`、`reason` 和新 `request_id`。在 `merge_sources` 列出其余 1 到 7 条的 `item_id` 与当前 `revision`。平台一次提交正文并归档来源，归档后可恢复来源条目。合并后仍处于阈值时，在同一次整理中继续检查剩余候选。
4. 如果检查后确实没有可安全精简的组合，用 `memory.defer`，附写入回执或启动提醒中的 `scope` 和 `threshold`，以及新 `request_id`，在 `reason` 简述检查过的主题以及保留原因。平台把新阈值设为当前有效记忆数加 10。无需为达到条数而合并。
5. 原结果未知时，用相同 `request_id` 和参数重试。409 表示条目、授权或阈值已变化，先核对，再决定是否需要继续。

Python 备用使用 `write-knowledge --scope <scope>`。合并 JSON 的 `operation` 为 `merge`，此外传 `kind: "memory"` 和上述合并参数。确认无需合并时，传 `operation: "defer"`、`threshold`、`request_id` 和 `reason`，作用域用 `--scope`。

## 恢复合并前的记忆

平台为每个保留条目保存最近一次合并前的正文和元数据。具备写权限时，用 `memory.read` 加 `history: true` 查询，`history` 首项为当前版本，第二项为可恢复版本。升级前的合并可能只有当前版本。用 `history: true` 和第二项的 `revision` 读回旧正文。Python 备用为 `read-knowledge project memory rule --history --revision 2`。

确认恢复时，用 `memory.restore` 提交当前 `base_revision` 和旧 `revision`，例如 `{"action":"restore","scope":"project","item_id":"rule","base_revision":3,"revision":2,"request_id":"restore-rule-2","reason":"恢复合并遗漏的验收条件"}`。回执给出新版本，读回核对正文。来源条目按各自的归档版本分别恢复。个人记忆新增授权对象时，先核对授权再恢复。永久删除记忆会清除保留副本。

## 判断记忆是否值得写成 Skill

执行任务时，Agent 读到一条或几条成熟记忆即可主动评估。合并后也可以评估。只有同时满足以下条件才整理成 Skill，并在写入的 `reason` 里简述依据。

1. **重要。** 服务一个值得重复处理的任务，或遗漏步骤会造成明显返工、质量问题或风险。
2. **可标准化。** 有明确适用条件、可重复执行的步骤和可观察的验收结果，能用代表性任务复验。
3. **收益更大。** 操作指引比单条记忆更能减少查找、返工或执行差异。

满足时先用 `skill.search` 查同作用域的 Skill，找到匹配项就 `skill.update`，否则用 `skill.create`。引用来源记忆或验证依据，按代表性场景验收。发布留在原作用域，接触内容的用户范围不得扩大。

Skill 保存且验收通过、完全覆盖原记忆的适用场景、原读者都有权限访问时，用 `memory.delete` 归档对应记忆。个人记忆带有逐条授权时，通过 `memory.access` 和 `skill.access` 核对可见范围。有独立事实、例外或权限差异的记忆继续保留。原始合并来源已经归档时，无需重复归档。

## 提炼并直接保存

完成有验证依据的工作，或收到明确的长期用户纠正时，先查同主题条目并读取正文。项目规则和稳定事实适合记忆，成套操作步骤和验收用例适合 Skill。

复用权威入口。如果规则已写入项目规范、测试门禁或已发布 Skill，日常执行以该入口为准。有独立检索价值时，在记忆中写适用条件和入口链接。反馈记录保留原问题及复验证据。比如权限夹具导致返工，角色与预期结果写入验收门禁和测试，反馈回执指向对应测试。只有通用、可标准化且可复验的操作步骤才按本页条件整理成 Skill。

启动目录按作用域展示有限的标题。标题未出现时用任务关键词搜索。已发布的条目按原权限持续可查。

每条记忆聚焦一个适用场景。Skill 按适用场景、前置条件、顺序步骤和可观察的验收结果写。提交前逐句检查哪些信息直接支持判断、执行或验收，省去任务流水账和无关例子。原因或绕法还未证实时，记入失败经验，等用户触发整理。

记忆正文开头直接写结论或做法，只保留日后用得上的条件、命令和例外。已有条目就原地更新，保留仍有用的内容，删去重复和过时说明。比如用户纠正了一行命令，就改原来的命令。过程留在对话归档，`reason` 一句话交代改动和依据，必要时用 `message_id` 指向来源。[归档回查](memory.md)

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

新条目用 `base_revision: 0`。更新用 `write` 覆盖固定路径的正文，提交完整内容和当前 `revision` 作为 `base_revision`。`archive` 将条目从检索和启动目录下线。`restore` 恢复当前归档的条目，`base_revision` 和 `revision` 都填归档后的当前变更编号。查到本 agent 的归档消息时，可带上 `message_id`。已发布的记忆自动参与启动目录排序。

保存成功后，授权 agent 下次查询即读取当前正文。如果返回 409，先获取当前条目再决定如何更新。`read-knowledge --history` 可查归档编号和[合并前的可恢复版本](#恢复合并前的记忆)。普通更新覆盖旧正文，旧卡片保留保存原因。

网页从 `GET /api/knowledge/tabs/:tabId/changes` 读取本 agent 在当前对话里保存的 `changes`。其他 agent 发布或更新的条目在「Skills → 共享知识」按权限查看。Agent 用 `memory` 或 `skill` 搜索并读取最新正文。

Agent 收到的实时通知列出变更条目的 `scope`、`kind`、`id`、`operation`，以及可用的标题、版本和所有者。工作涉及该条目时，用 `id` 作为 `memory.read` 的 `item_id` 或 `skill.read` 的 `skill_id`，并按通知提供作用域、来源和授权所有者。归档、永久删除和撤销授权后，按读取结果更新当前判断。新建或恢复会话时使用最新目录。

按用途和受众选择作用域。个人范围使用 `write-knowledge --scope private-platform` 或 `--scope private-project`，权限以当前用户的 Agent API 写权限为准。确认经验适用于所有项目，并有平台设置写权限时，可使用 `write-knowledge --scope platform`，或从「Skills → 共享知识」推广现有项目条目。对话历史加载后，agent 在相应轮次显示保存动作和条目名。空会话的记录可从共享知识查看。当前卡片和详情展示固定正文路径。Skill 目录可浏览 `SKILL.md` 及同目录中的参考文件和脚本。旧版待审核内容可从「旧版草稿」读取和保存。


## 归档与永久删除

`memory.delete` 归档记忆，加密正文仍可通过 `memory.restore` 恢复。自动合并和用 Skill 替代时使用归档。

用户明确要求永久删除指定记忆后，读取条目并用 `memory.purge` 传 `scope`、`item_id`、当前 `base_revision`、新的 `request_id` 和 `reason`。项目共享记忆需要项目删除权限，平台共享记忆需要平台设置写权限，个人记忆限所有者。归档后的当前变更编号可用 `memory.read` 并传 `history: true` 读取。

成功返回 `id` 和 `deleted: true`。删除移除平台管理的正文、条目和授权。原 ID 留作不可复用的删除回执。既有独立备份、导出和对话里的引用遵循各自的存储规则。结果未知时用相同参数重试。收到 409 时重新确认当前条目和版本。

Python 备用为 `write-knowledge --scope <scope>`，标准 JSON 用 `operation: "purge"`、`kind: "memory"`、`item_id`、`base_revision`、`request_id` 和 `reason`。

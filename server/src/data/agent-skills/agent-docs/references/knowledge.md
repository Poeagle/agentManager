# 知识整理与恢复

收到 `memory_maintenance` 时先在返回的作用域查找可合并项。[查询与授权](knowledge-use.md) · [写入与更新](knowledge-write.md)

## 自动精简同主题记忆

记忆写入回执出现 `memory_maintenance` 时在当前任务内检查这个作用域。它返回 `scope`、`active_count` 和 `threshold`。初始整理阈值是每个作用域 40 条已发布记忆，达到后仍可保存条目。具备写权限的 Agent 在启动目录看到项目待整理提醒时同样按提醒中的作用域和阈值处理。

1. 用 `memory.search` 搜写入条目的主题和相近关键词，或从启动目录挑出主题相近的项目记忆。限定提示中的作用域只读取相关条目。个人作用域跳过带其他人 `owner_id` 的结果。
2. 只有同主题、同用途的记忆才合并。候选、争议或过期的个人偏好先按[偏好证据](knowledge-write.md#长期偏好与纠正)核实，不把重复条目当独立证据。保留适用条件、已验证依据和会影响判断的例外。发现冲突时先核实。个人记忆可用 `memory.access` 核对授权对象，授权不同则分别保留。
3. 用 `memory.merge` 传本次整理的 `scope`、保留条目的 `item_id`、当前 `base_revision`、完整的 `title`、`description`、`content`、`reason` 和新 `request_id`。在 `merge_sources` 列出其余 1 到 7 条的 `item_id` 与当前 `revision`。平台一次提交正文并归档来源，归档后可恢复来源条目。合并后仍处于阈值时在同一次整理中继续检查剩余候选。
4. 如果检查后确实没有可安全精简的组合用 `memory.defer`，附写入回执或启动提醒中的 `scope` 和 `threshold`，以及新 `request_id`，在 `reason` 简述检查过的主题以及保留原因。平台把新阈值设为当前有效记忆数加 10。无需为达到条数而合并。
5. 原结果未知时用相同 `request_id` 和参数重试。409 表示条目、授权或阈值已变化，先核对再决定是否需要继续。

Python 备用使用 `write-knowledge --scope <scope>`。合并 JSON 的 `operation` 为 `merge`，此外传 `kind: "memory"` 和上述合并参数。确认无需合并时传 `operation: "defer"`、`threshold`、`request_id` 和 `reason`，作用域用 `--scope`。

## 恢复合并前的记忆

平台为每个保留条目保存最近一次合并前的正文和元数据。具备写权限时用 `memory.read` 加 `history: true` 查询，`history` 首项为当前版本，第二项为可恢复版本。升级前的合并可能只有当前版本。用 `history: true` 和第二项的 `revision` 读回旧正文。Python 备用为 `read-knowledge project memory rule --history --revision 2`。

确认恢复时用 `memory.restore` 提交当前 `base_revision` 和旧 `revision`，例如 `{"action":"restore","scope":"project","item_id":"rule","base_revision":3,"revision":2,"request_id":"restore-rule-2","reason":"恢复合并遗漏的验收条件"}`。回执给出新版本读回核对正文。来源条目按各自的归档版本分别恢复。个人记忆新增授权对象时先核对授权再恢复。永久删除记忆会清除保留副本。

## 判断记忆是否值得写成 Skill

执行任务时 Agent 读到一条或几条成熟记忆即可主动评估。合并后也可以评估。只有同时满足以下条件才整理成 Skill，并在写入的 `reason` 里简述依据。

1. **重要。** 服务一个值得重复处理的任务，或遗漏步骤会造成明显返工、质量问题或风险。
2. **可标准化。** 有明确适用条件、可重复执行的步骤和可观察的验收结果，能用代表性任务复验。
3. **收益更大。** 操作指引比单条记忆更能减少查找、返工或执行差异。

满足时先用 `skill.search` 查同作用域的 Skill，找到匹配项就 `skill.update`，否则用 `skill.create`。引用来源记忆或验证依据，按代表性场景验收。发布留在原作用域，接触内容的用户范围不得扩大。

Skill 保存且验收通过、完全覆盖原记忆的适用场景、原读者都有权限访问时用 `memory.delete` 归档对应记忆。个人记忆带有逐条授权时通过 `memory.access` 和 `skill.access` 核对可见范围。有独立事实、例外或权限差异的记忆继续保留。原始合并来源已经归档时无需重复归档。

## 归档与永久删除

`memory.delete` 归档记忆，`skill.delete` 归档共享 Skill，目录和搜索结果会移除它。恢复归档时调用同一工具的 `restore`，`revision` 和 `base_revision` 都填当前归档版本。自动合并和用 Skill 替代时使用归档。

用户明确要求永久删除指定记忆后读取条目并用 `memory.purge` 传 `scope`、`item_id`、当前 `base_revision`、新的 `request_id` 和 `reason`。项目共享记忆需要项目删除权限，平台共享记忆需要平台设置写权限，个人记忆限所有者。归档后的当前变更编号可用 `memory.read` 并传 `history: true` 读取。

成功返回 `id` 和 `deleted: true`。删除移除平台管理的正文、条目和授权。原 ID 留作不可复用的删除回执。既有独立备份、导出和对话里的引用遵循各自的存储规则。结果未知时用相同参数重试。收到 409 时重新确认当前条目和版本。

Python 备用为 `write-knowledge --scope <scope>`，标准 JSON 用 `operation: "purge"`、`kind: "memory"`、`item_id`、`base_revision`、`request_id` 和 `reason`。

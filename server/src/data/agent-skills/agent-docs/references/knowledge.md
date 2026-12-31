# 知识整理与恢复

常规维护交给梦境，按需手动整理。[查询与授权](knowledge-use.md) · [写入与更新](knowledge-write.md)

## 自动精简同主题记忆

`memory_maintenance` 是作用域维护提醒。它返回 `scope`、`active_count` 和 `threshold`。初始整理阈值是每个作用域 40 条已发布记忆，达到后仍可保存条目。手动整理时按提示中的范围和阈值处理。

1. 用 `memory.search` 搜写入条目的主题和相近关键词，或从启动目录挑出主题相近的项目记忆。限定提示中的作用域只读取相关条目。个人作用域跳过带其他人 `owner_id` 的结果。
2. 只有同主题、同用途的记忆才合并。候选、争议或过期的个人偏好先按[偏好证据](knowledge-write.md#长期偏好与纠正)核实，不把重复条目当独立证据。保留适用条件、已验证依据和会影响判断的例外。发现冲突时先核实。个人记忆可用 `memory.access` 核对授权对象，授权不同则分别保留。
3. 用 `memory.merge` 传本次整理的 `scope`、保留条目的 `item_id`、当前 `base_revision`、完整的 `title`、`description`、`content`、`reason` 和新 `request_id`。在 `merge_sources` 列出其余 1 到 7 条的 `item_id` 与当前 `revision`。平台一次提交正文并归档来源，归档后可恢复来源条目。合并后仍处于阈值时在同一次整理中继续检查剩余候选。
4. 如果检查后确实没有可安全精简的组合用 `memory.defer`，附写入回执或启动提醒中的 `scope` 和 `threshold`，以及新 `request_id`，在 `reason` 简述检查过的主题以及保留原因。平台把新阈值设为当前有效记忆数加 10。无需为达到条数而合并。
5. 原结果未知时用相同 `request_id` 和参数重试。409 表示条目、授权或阈值已变化，先核对再决定是否需要继续。

Python 备用使用 `write-knowledge --scope <scope>`。合并 JSON 的 `operation` 为 `merge`，此外传 `kind: "memory"` 和上述合并参数。确认无需合并时传 `operation: "defer"`、`threshold`、`request_id` 和 `reason`，作用域用 `--scope`。

## 恢复合并前的记忆

每个条目最多保留三次普通编辑前的加密正文，每个目录共用 4 MiB 预算。记忆另保留最近一次合并前的版本。已归档的条目先恢复归档，再查看其他编辑记录。具备写权限时用 `memory.read` 加 `history: true` 查询，`history` 首项为当前版本，其余项为可恢复版本。升级前的合并可能只有当前版本。用 `history: true` 和选定旧版本的 `revision` 读回旧正文。Python 备用为 `read-knowledge project memory rule --history --revision 2`。

已发布 Skill 同样支持 `skill.read` 加 `history: true` 和 `skill.restore`。确认恢复记忆时用 `memory.restore` 提交当前 `base_revision` 和旧 `revision`，例如 `{"action":"restore","scope":"project","item_id":"rule","base_revision":3,"revision":2,"request_id":"restore-rule-2","reason":"恢复合并遗漏的验收条件"}`。回执给出新版本读回核对正文。来源条目按各自的归档版本分别恢复。个人记忆新增授权对象时先核对授权再恢复。永久删除记忆会清除保留副本。

## 判断记忆是否值得写成 Skill

普通步骤与单次经验留在项目资料。只保留改变下次决策的结论。多个独立任务已验证同一方法时再评估。只有同时满足以下条件才整理成 Skill，并在写入的 `reason` 里简述依据。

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

## 梦境

管理现有记忆的周期整理时，先调用 memory，传 `{"action":"dream","scope":"project"}` 读取 version、settings、timezone、next 和 runs。项目范围使用当前项目，个人范围仅限本人。需要对应范围写权限。默认按服务器时区每天 03:00 智能整理。

网页的项目梦境总表按范围调用浏览器专用 GET /api/knowledge/dreams，带 view=summary 只取数量和最近结果。agent 通过上面的 memory.dream 查询当前范围。inventory.memories 和 skills 是可参与整理的存量，pending 是待检查记忆数，含上次未完成项，changedSkills 是新增或更新的 Skill 数。checked 表示最近检查，可能晚于最近一条 runs。新记录的 reviewed 是检查的记忆条数，incremental 标记增量检查，validated 是有跨任务验证证据的条数。旧记录缺少这些字段时不要从 count 推断。related 是当前标题相近的记忆对，可按 ID 读原文，不能仅据此合并。

更换梦境整理模型时，从返回的 `availableModels` 选择一项，沿用当前设置并保存 `ai:true` 和 `model`。例如 `{"action":"dream","scope":"project","base_revision":2,"dream_command":{"action":"settings","settings":{"enabled":true,"time":"03:00","mode":"smart","ai":true,"onChanges":false,"model":{"agentId":"codex","modelId":"所选模型 ID"}}}}`。以实际版本和列表项替换示例值。手动和定时执行均核验执行者权限。不可选时保存返回 403，运行中失效则未完成项保留待查。切换模型会重新检查存量。读取 `settings.model` 核对选择，执行后核对 `runs[0].model`、`reviewed` 和 `warning`。省略 `model` 恢复自动选择。

保存新时间时沿用其他设置。示例 `{"action":"dream","scope":"project","base_revision":2,"dream_command":{"action":"settings","settings":{"enabled":true,"time":"04:30","mode":"smart","ai":false,"onChanges":false}}}`。以实际 version 替换 2。mode 用 smart 智能整理或 auto 自动整理，suggest 仅预览。ai 在没有保存过设置的项目共享范围默认开启，其他范围默认关闭，尊重已保存的选择。自动选择时使用平台辅助模型，未启用时交给执行者已授权的账号模型。AI 分批阅读正文，精简单条冗长记忆（simplify）、按同一具体用途归纳、合并，独立复核后可恢复归档无独特判断的过程回执、过时和已替代条目。权限、例外、用户明确要求、图表分支和每项独特信息须完整保留。按[记忆写法](knowledge-write.md)复核短文和长文。根据[使用结果](knowledge-use.md#工作笔记和使用结果)和原文按需增补条件、调整检索别名或保留。可按收益暂停或延后，指定 1 至 30 天后在计划中重查，新版本或新反馈可提前唤起。每条需要明确判断，漏答和可修正的遗漏补查一次。改写和归档须独立复核，合并要逐条核对来源。未答或复核缺失不计入 reviewed，留在 pending。同版本至少两个独立任务通过后由模型判断升级价值并单独复核。流程步数和编号由内容决定。整轮模型预算 15 分钟，连接中断先查版本和记录，勿重复提交。runs[].modelSource 为 platform 或 account，model 为可确认的模型名。proposals 中 retained 表示来源保留，reason 解释冲突或复核缺项。有 warning 时核对失败阶段、已应用的操作和剩余 pending。onChanges 允许在日程外按变化量提前检查。

先查设置和版本。处理存量仅在已启用且非预览的范围内沿用原模式。试跑指定版本可传 `dream_command` 为 `{"action":"run","items":[{"id":"rule","revision":2}]}`，1 至 8 条，只处理这些记忆，会按原模式实际生效。与 `pendingOnly` 互斥，版本变化、重复或不符合条件返回 409。跨项目请在目标项目中操作。核对整理前后、检索和撤销，再逐批续查。按适用范围核实新旧说法。明确纠正替换旧说法，无法核实时保留原文和争议。先问移除后下次哪项判断会变差。能直接再得的细节不因准确而保留，只有工单回执或已被同权限资料完全覆盖时可独立复核后归档。新版 `runs[].targets` 给出检查目标的 id、revision 和可用的保留理由 loss。AI 策略升级后旧版本重新排队，此后每 90 天轮查。增量每批最多 24 个目标，可一并比对相关记忆。检查 `inventory.pending`、`runs[0].reviewed` 和 `warning`。成本参考 `calls`、`inputChars`（UTF-16 输入长度）和 `elapsedMs`，不据此推断账单。

立即全量整理用 `{"action":"run"}` 作为 dream_command。仅续查未完成和有变化的版本用 `{"action":"dream","scope":"project","base_revision":15,"dream_command":{"action":"run","pendingOnly":true}}`，替换为最新版本。Skill 变化会让全部记忆排队。大项目可能超过 MCP 等待上限，先查版本和最近运行，执行中不要重发。已知需要长时间等待时可直接使用下方 Python 入口。系统直接完成合并和精简，冲突或证据不足时保留原文。只有不同任务验证过、适用条件、步骤、异常处理、验收和复用收益清楚的流程才升级。旧版未执行的建议失效，无需复验或确认。

按 runs 中的 id 和 proposals 从零开始的 index 撤销已生效的变更，如 `{"action":"undo","run":"运行 ID","index":0}`。整次撤销省略 index。状态为 applied、undone 或 preview。每次使用最新版本，409 或结果不明时先读回核对，切勿用新版覆盖后续编辑。

备用命令 `python3 scripts/platform_api.py dream project`，写入加 `--write` 并从标准输入传 `{"version":2,"command":{"action":"run"}}`。

## 网页按项目批量读取

浏览器登录后可用 `GET /api/knowledge/workspace?project_ids=p1,p2&scope=project&view=memory` 读取各项目首批 50 条。scope 支持 project 和 private-project，view 支持 memory、skill、dreams 和 drafts。记忆带预览，梦境只返回摘要且要求写权限，旧草稿要求恢复权限。后续页继续用单项目接口。目录型技能用 `GET /api/skills/workspace?project_ids=p1,p2`，全局目录只返回一次。两个接口都接受 1 至 8 个不重复的项目 ID，按请求顺序返回各项目数据或错误码，无权项目不返回内容。Agent 查阅记忆用 memory.search，整理用 memory.dream，查询项目目录型技能用 platform_api.call 的 skill.installed 并指定 project_id。

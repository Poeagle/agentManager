# 个人与共享知识

平台自动发现已发布的记忆标题。读取梦境设置时省略 `dream_command` 和 `base_revision`，变更时同时提供两者。记忆正文、标题和搜索索引在磁盘加密。读取可见记忆请使用 `memory.search` 和 `memory.read`，平台按现有作用域鉴权与解密。

记忆和 Skill 使用相同的作用域。个人作用域的所有者由服务端按当前登录的 Agents 用户识别。

| 作用域 | 生效范围 | 可见性 |
| --- | --- | --- |
| `project` | 指定项目，默认当前项目 | 项目内有权限的用户 |
| `platform` | 所有项目 | 平台有权限的用户 |
| `private-project` | 指定项目，默认当前项目 | 自己及指定接收者 |
| `private-platform` | 所有项目 | 自己及指定接收者 |

普通 agent 和无项目 superAgent 都可用 `projects.list` 选择已授权项目。`project` 和 `private-project` 传 `project_id`，从搜索、读回到写入与梦境整理都用同一 ID。没有来源项目时必须明确选择。平台范围不传。只读成员只能查看已发布内容，不能管理梦境或写入。项目授权不等于其他用户的个人授权。

跨项目命令：`python3 scripts/platform_api.py dream private-project --project-id TARGET`。变更追加 `--write`，从标准输入传 `{"version":4,"command":{"action":"run","items":[{"id":"rule","revision":2}]}}`，替换为实际条目及版本。目录查询用 `knowledge.dream_settings`，变更用 `knowledge.dream`，关键词查变更带 `method=POST`。

## 按人授权

个人条目默认仅所有者可用。网页从条目「详情 → 按人授权」选择或移除接收者。个人记忆、个人发布的 Skill 和从市场下载的「我的 Skills」都支持。项目个人条目的接收者还需有该项目访问权。

1. 用 `memory.access` 或 `skill.access` 查询自己条目的授权名单和候选用户。个人知识用 `scope` 和 `item_id`，市场下载用 `source: "personal"` 和 `skill_id`。项目条目默认使用当前项目，也可以传 `project_id`。
2. 用同一工具的 `grant` 或 `revoke` 沿用条目参数并传 `recipient_id`。例如 `memory` 传 `{"action":"grant","scope":"private-platform","item_id":"review-guide","recipient_id":"<用户 ID>"}`。
3. 接收者搜索记忆或列出 Skills，读取时带回返回的 `owner_id`。接收者只能读取当前内容和 Skill 文件。群聊、禁用个人知识的会话和共享 agent 跳过获授权条目。撤销后新的读取会失败，先前已经下载或写入对话的内容仍在原处。

无 MCP 时从 `agent-docs` 目录执行 `python3 scripts/platform_api.py list-knowledge-access private-platform memory review-guide`。用 `set-knowledge-access private-platform memory review-guide <用户 ID>` 授权，加 `--revoke` 撤销。读取接收的条目时 `read-knowledge` 加 `--owner-id=VALUE`。平台 Skill 客户端的 `files`、`read` 和 `copy` 也用同一写法。等号可让以连字符开头的所有者 ID 按值解析。

启动上下文按权限提供记忆标题与 Skill 目录，正文按需读取。用于个人偏好和交付位置的信息可用 `private-platform`。已使用个人知识的 agent 可按[分层权限与分享](access.md#分层权限与分享)向指定成员分享确认过的正文。计划直接共用对话时创建时可关闭「使用个人记忆与 Skill」。

个人工作目录、外部服务访问方式和凭据文件位置使用 `private-platform`，正文只保存路径、变量名和用法。项目协作约定使用 `project`。升级时已启用的旧共享资源说明迁入所有者的个人记忆，旧项目提示词迁入对应项目。凭据文件继续由本地维护。

## 快速查找

用 `memory.read` 传 `scope`、`item_id`，授权条目加 `owner_id`。按启动标题查找时用标题作为 `query`，限定其作用域。跨项目查询沿用 `projects.list` 返回的项目 ID，详见[写入](knowledge-write.md)和[整理与恢复](knowledge.md)。

受管会话使用 [`memory` 和 `skill`](mcp.md)。`memory.search` 和 `skill.search` 按相关性跨范围排序，完整标题优先。同分时项目优先于平台，同一范围内个人优先。收到 `next_offset` 时沿用筛选条件将它传给下一页的 `offset`，末页省略该字段。例如首次 `{"action":"search","query":"验收","limit":5}` 返回 `next_offset: 5`，下一次加 `"offset":5`。Python 备用命令用 `--offset 5`。

盘点本项目记忆时省略关键字。查具体主题时使用动作和对象作为关键字。已知条目 ID 时可直接读取。列表返回作用域、类型、ID、用途、当前 `revision` 和 `agent_read_count`。平台上的 Agent 正文读取会增加次数。读取次数只反映打开次数。按后续决策价值整理；同版本出现失败、纠正或过时反馈时先核实并修订，后续通过不会消除冲突。

新会话的启动目录按作用域列出最多 20 个记忆标题，实际数量受字符预算限制。按标题直读用 `memory.search`，例如 `{"action":"search","scope":"project","query":"表格窄屏约定","read_match":true}`。只用于首页。唯一完整匹配时直接使用 items[0].content，计一次读取，无需再读。重名或部分匹配时仅返回列表，核对 owner_id 后再读。偏好摘要只作默认参考，遇到冲突或变更通知时查最新版。目录之外的记忆也可用 `memory.search` 按主题检索，默认先看 3 条精简结果，保留范围、类型、ID、标题、版本、读取次数及适用的所有者和偏好信息。需要描述或关键词时传 `limit`（1–50）取完整摘要，或传 `select` 指定字段。结果较多时指定作用域并细化关键词。

```sh
python3 scripts/platform_api.py find-knowledge --scope private-platform --kind memory
python3 scripts/platform_api.py read-knowledge private-platform memory "$item_id"
python3 scripts/platform_api.py find-knowledge --scope project --kind memory
python3 scripts/platform_api.py find-knowledge "表格窄屏约定" --scope project --kind memory --read-match
python3 scripts/platform_api.py read-knowledge project memory "$item_id"
python3 scripts/platform_api.py find-knowledge "表格 列宽" --kind skill --limit 3
python3 scripts/platform_api.py read-knowledge project skill ui-table-layout
python3 scripts/platform_api.py find-knowledge "窄屏" --scope project --kind memory
python3 scripts/platform_api.py find-knowledge --project-id="$project_id" --kind memory
python3 scripts/platform_api.py read-knowledge project memory "$item_id" --project-id="$project_id"
```

目录中的 `id` 对应 `skill.read` 的 `skill_id`。仅 `source: builtin` 可用目录提供的本地备用路径模板，将 `{id}` 换成该条目的 ID。目录分段更新时，以各段最新内容为准。

共享 Skill 也出现在当前 agent 的 Skills 目录中。可用 `platform_skills.py read project <id>` 或 `read platform <id>` 读取。查询指定项目的 Skill 文件时对 `files project <id>` 或 `read project <id>` 加 `--project-id`。

## 查找和读取 Skill

Claude 和 Codex 共用当前 agent 获授权的 Skill 清单。授权条目同时传 `owner_id`。Claude 也可读取已加载的本地目录。下载和移除在平台「Skills」面板中操作。

- `skill.list` 列出当前 agent 能发现的内置、个人和共享 Skill 及其累计 `agent_read_count`。`read` 传 `source` 和 `skill_id` 可列出该 Skill 的文件。应用 Skill 前用 `file: "SKILL.md"` 读取入口文件，成功后读取次数加一。参考文件可按需读取。
- `skill.search` 搜索已发布的项目或平台共享 Skill。`read` 可传 `item_id` 和 `scope` 读取当前正文。使用 `source` 和 `skill_id` 浏览目录，再传 `file` 读取选中的参考文件或脚本。
- 读取其他项目的已发布 Skill 时用 `project_id` 搜索，再用 `read` 传 `source:"project"`、`skill_id` 和同一个 `project_id`。省略 `file` 可列文件。
- `access`、`grant` 和 `revoke` 同样适用于个人 Skill。市场下载用 `source: "personal"` 和 `skill_id`，个人发布条目也可用 `scope` 和 `item_id`。

## 下载 Skill 资源

在 `skill.read` 中指定文件的相对路径。例如读取 DOCX 模板的回执时传入以下参数。获授权的条目沿用列表中的 `owner_id`，项目条目可指定有权访问的 `project_id`。

```json
{"action":"read","source":"private-platform","skill_id":"document-guide","file":"assets/技术文档样式.docx"}
```

UTF-8 文本预览直接返回 `content`。二进制文件或超过 256 KiB 的预览返回 `content:null` 和 `download`。

- **受管工作区。** 执行 `download.copy_command`，将示例中的 `./skill-copy` 改为所需的新目录。命令用当前 agent 的凭据复制整个 Skill 包，单文件最多 16 MiB，整包最多 64 MiB。下载后从回执的 `path` 进入目录，按原相对路径打开文件。已有目录会被拒绝。
- **只下载一个文件。** 由受管客户端用当前 agent 的 Bearer 凭据向本实例发送 `GET download.path`，将响应正文按原始字节保存到文件。路径已带 `file`、`download=1` 及适用的项目和所有者参数。每次下载都会重新鉴权，单文件超过 16 MiB 返回 413。
- **网页或没有受管文件工具的渠道。** 在有权限的网页账户中打开「Skills → 对应 Skill → 文件」，选择「下载文件」。渠道中可以把文件名和网页操作入口告知用户。

旧版 `skill.read` 若只返回 `content:null`，仍可使用已加载的 `platform_skills.py copy`。脚本路径见当前会话的 Skill 目录。传入 `copy private-platform document-guide ./skill-copy`，获授权时补上 `--owner-id=VALUE`，读取指定项目时补上 `--project-id=VALUE`。

若启动目录已节选，用 `memory.search` 或 `skill.search` 按主题补查。提示范围暂不可用时稍后重试。记忆搜索优先匹配标题、摘要和关键词，也查当前正文索引。旧条目尚未建索引时，每个范围最多补读 48 条正文。`body_search_limited` 表示正文检查不完整，可换用标题或条目标识。查询不会计作任务验证。

## 工作笔记和使用结果

- `memory.working` 读当前 revision 和 notes，可选本人其他 `tab_id` 只读。更新本 agent 用 `{"action":"replace_working","request_id":"notes-1","base_revision":0,"notes":"已定位锁竞争，待复验重启"}`。整份覆盖，最多 4000 字符，空字符串清空，版本冲突重新读取。笔记限本人同一项目内接续。仅在有未完事项需要交接时记录目标、硬约束、未验收项和已核实的归档消息 ID 或协作回执 ID。例如“目标为导出 PDF。约束为只读。待验收中文字体。依据见回执 MESSAGE_ID”。归档未就绪标待查。版本冲突先重读，保留用户最新纠正，验收后移除已结事项。用 history.read 或 agents.read_message 核对原文，摘要和笔记仅作线索。
- `memory.search` 支持中文问句、空格组合和 `推送|发布` 候选词。`match` 说明命中字段和词。本人拥有且可写的其他项目可在 `read` 时带 `history:true` 查看保留版本。
- 对有写权限的记忆或 Skill 可用 `memory.use` 或 `skill.use` 记录使用版本和结果，例如 `{"action":"use","scope":"project","item_id":"deploy","base_revision":3,"outcome":"passed","reason":"重启后验收通过","request_id":"use-01"}`。结果可选 `adopted`、`passed`、`failed`、`obsolete`、`corrected`、`irrelevant`、`missed`。检索遗漏时写明查询词和适用情境。依据须适合所在范围的读者。
- 可传 `message_id` 引用本 agent 归档，或用已验收的 `result_message_id` 引用批次结果，accepted 对应 passed，rework 或 rejected 对应 failed。省略时尝试定位当前用户请求。同源委派只计一次，来源无法确认时只记录信号。核对 `feedback.independent_passes`。备用命令 `read-working`、`replace-working` 和 `write-knowledge --scope project`，后者传 `kind: "memory"` 或 `"skill"` 和 `operation: "use"`。

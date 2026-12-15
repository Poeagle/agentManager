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
2. 用同一工具的 `grant` 或 `revoke` 沿用条目参数并传 `recipient_id`。例如 `memory` 传 `{"action":"grant","scope":"private-platform","item_id":"review-guide","recipient_id":"<用户 ID>"}`。
3. 接收者搜索记忆或列出 Skills，读取时带回返回的 `owner_id`。接收者只能读取当前内容和 Skill 文件。群聊、禁用个人知识的会话和共享 agent 跳过获授权条目。撤销后新的读取会失败，先前已经下载或写入对话的内容仍在原处。

无 MCP 时从 `agent-docs` 目录执行 `python3 scripts/platform_api.py list-knowledge-access private-platform memory review-guide`。用 `set-knowledge-access private-platform memory review-guide <用户 ID>` 授权，加 `--revoke` 撤销。读取接收的条目时 `read-knowledge` 加 `--owner-id=VALUE`。平台 Skill 客户端的 `files`、`read` 和 `copy` 也用同一写法。等号可让以连字符开头的所有者 ID 按值解析。

启动上下文按权限提供记忆标题与 Skill 目录，正文按需读取。用于个人偏好和交付位置的信息可用 `private-platform`。已使用个人知识的 agent 可按[分层权限与分享](access.md#分层权限与分享)向指定成员分享确认过的正文。计划直接共用对话时创建时可关闭「使用个人记忆与 Skill」。

个人工作目录、外部服务访问方式和凭据文件位置使用 `private-platform`，正文只保存路径、变量名和用法。项目协作约定使用 `project`。升级时已启用的旧共享资源说明迁入所有者的个人记忆，旧项目提示词迁入对应项目。凭据文件继续由本地维护。

## 快速查找

用 `memory.read` 传 `scope`、`item_id`，授权条目加 `owner_id`。按启动标题查找时用标题作为 `query`，限定其作用域。跨项目查询沿用 `projects.list` 返回的项目 ID，详见[写入](knowledge-write.md)和[整理与恢复](knowledge.md)。

受管会话使用 [`memory` 和 `skill`](mcp.md)。`memory.search` 和 `skill.search` 按相关性跨范围排序，完整标题优先。同分时项目优先于平台，同一范围内个人优先。收到 `next_offset` 时沿用筛选条件将它传给下一页的 `offset`，末页省略该字段。例如首次 `{"action":"search","query":"验收","limit":5}` 返回 `next_offset: 5`，下一次加 `"offset":5`。Python 备用命令用 `--offset 5`。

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

共享 Skill 也出现在当前 agent 的 Skills 目录中。可用 `platform_skills.py read project <id>` 或 `read platform <id>` 读取。查询指定项目的 Skill 文件时对 `files project <id>` 或 `read project <id>` 加 `--project-id`。

## 查找和读取 Skill

Claude 和 Codex 共用当前 agent 获授权的 Skill 清单。授权条目同时传 `owner_id`。Claude 也可读取已加载的本地目录。下载和移除在平台「Skills」面板中操作。

- `skill.list` 列出当前 agent 能发现的内置、个人和共享 Skill 及其累计 `agent_read_count`。`read` 传 `source` 和 `skill_id` 可列出该 Skill 的文件。应用 Skill 前用 `file: "SKILL.md"` 读取入口文件，成功后读取次数加一。参考文件可按需读取。
- `skill.search` 搜索已发布的项目或平台共享 Skill。`read` 可传 `item_id` 和 `scope` 读取当前正文。使用 `source` 和 `skill_id` 浏览目录，再传 `file` 读取选中的参考文件或脚本。
- 读取其他项目的已发布 Skill 时用 `project_id` 搜索，再用 `read` 传 `source:"project"`、`skill_id` 和同一个 `project_id`。省略 `file` 可列文件。
- `access`、`grant` 和 `revoke` 同样适用于个人 Skill。市场下载用 `source: "personal"` 和 `skill_id`，个人发布条目也可用 `scope` 和 `item_id`。

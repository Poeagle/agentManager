# 项目与平台共享知识

项目级记忆、Skill 供同一项目的标签页复用。平台级知识对所有项目可用。项目工作约定可细化平台默认做法，实际权限由服务端校验。新会话会收到已发布记忆的标题。遇到相关任务时，先在对应作用域按标题搜索，再用结果的 ID 读取正文。Skill 入口文件同样按任务读取。

## 快速查找

受管会话已加载 MCP 时，使用 [`memory` 和 `skill`](mcp.md)。搜索时省略范围会先返回本项目，再返回平台条目。未加载 MCP 时可以使用以下 Python 命令。

盘点本项目记忆时省略关键字。查具体主题时使用动作和对象作为关键字。已知条目 ID 时可直接读取。列表返回作用域、类型、ID、用途、当前 `revision` 和 `agent_read_count`。平台上的 Agent 正文读取会增加次数。清理时将读取次数作为重要依据，并核对条目是否仍然适用或已被其他知识覆盖。

```sh
python3 scripts/platform_api.py find-knowledge --scope project --kind memory
python3 scripts/platform_api.py find-knowledge "表格窄屏约定" --scope project --kind memory
python3 scripts/platform_api.py read-knowledge project memory "$item_id"
python3 scripts/platform_api.py find-knowledge "表格 列宽" --kind skill --limit 3
python3 scripts/platform_api.py read-knowledge project skill ui-table-layout
python3 scripts/platform_api.py find-knowledge "窄屏" --scope project --kind memory
python3 scripts/platform_api.py find-knowledge --project-id "$project_id" --kind memory
python3 scripts/platform_api.py read-knowledge project memory "$item_id" --project-id "$project_id"
```

共享 Skill 也出现在当前标签页的 Skills 目录中。可用 `platform_skills.py read project <id>` 或 `read platform <id>` 读取。查询指定项目的 Skill 文件时，对 `files project <id>` 或 `read project <id>` 加 `--project-id`。

## 提炼并直接保存

完成有验证依据的工作，或收到明确的长期用户纠正时，先查同主题条目并读取正文。项目规则和稳定事实适合记忆，成套操作步骤和验收用例适合 Skill。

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

新条目用 `base_revision: 0`。更新用 `write` 覆盖固定路径的正文，提交完整内容和当前 `revision` 作为 `base_revision`。`archive` 将条目从检索和启动目录下线。`restore` 恢复当前归档的条目，`base_revision` 和 `revision` 都填归档后的当前变更编号。查到本标签页的归档消息时，可带上 `message_id`。已发布的记忆自动参与启动目录排序。

保存成功后，授权标签页下次查询即读取当前正文。如果返回 409，先获取当前条目再决定如何更新。`read-knowledge --history` 为兼容入口，只提供当前元数据，可读取已归档条目的变更编号。旧正文随更新覆盖，旧卡片保留保存原因。

日常任务优先写项目级。确认经验适用于所有项目，并有平台设置写权限时，可使用 `write-knowledge --scope platform`，或从「Skills → 共享知识」推广现有项目条目。对话历史加载后，标签页在相应轮次显示保存动作和条目名。空会话的记录可从共享知识查看。当前卡片和详情展示固定正文路径。Skill 目录可浏览 `SKILL.md` 及同目录中的参考文件和脚本。旧版待审核内容可从「旧版草稿」读取和保存。

# 项目与平台共享知识

项目级记忆、Skill 供同一项目的标签页复用。平台级知识对所有项目可用。项目工作约定可细化平台默认做法，实际权限由服务端校验。新会话会收到少量已发布的常用记忆，Skill 正文按任务读取。

## 快速查找

受管会话已加载 MCP 时，使用 [`memory` 和 `skill`](mcp.md)。搜索时省略范围会先返回本项目，再返回平台条目。未加载 MCP 时可以使用以下 Python 命令。

先按当前任务的动作和对象搜索，已知条目 ID 可直接读取。搜索默认优先显示项目结果，并返回作用域、类型、ID、用途和当前版本。

```sh
python3 scripts/platform_api.py find-knowledge "表格 列宽" --kind skill --limit 3
python3 scripts/platform_api.py read-knowledge project skill ui-table-layout
python3 scripts/platform_api.py find-knowledge "窄屏" --scope project --kind memory
```

共享 Skill 也出现在当前标签页的 Skills 目录中。可用 `platform_skills.py read project <id>` 或 `read platform <id>` 读取。

## 提炼并直接保存

完成有验证依据的工作，或收到明确的长期用户纠正时，先找同主题条目，再保存小范围修订。项目规则和稳定事实适合记忆，能复用的操作步骤、判断条件和验收用例适合 Skill。每次保存记录来源和验证依据。历史讨论用 [read-tab-memory](memory.md) 回查。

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

新条目用 `base_revision: 0`。修订或替换用 `write` 加当前版本，提交完整修订正文。`archive` 退出现行目录，`restore` 带历史 `revision` 恢复为一个新版本。查到本标签页的归档消息时，可带上 `message_id`。记忆条目用 `startup: true` 可纳入短启动快照。

保存成功后，其他授权标签页在下次查询时可读取当前版本。需要回滚时，用 `read-knowledge project skill ui-table-layout --history` 查版本，用 `--revision 1` 核对具体正文，再以实际当前版本为基线调用 `write-knowledge` 恢复。若返回 409，重新读取最新版再决定如何更新。保存时请限定可长期复用的适用范围和验证依据。

日常任务优先写项目级。确认经验适用于所有项目，并有平台设置写权限时，可使用 `write-knowledge --scope platform`，或从「Skills → 共享知识」推广现有项目条目。标签页在相应对话轮次用一行显示保存动作和条目名。点击记忆卡片直接阅读保存的完整正文。点击 Skill 卡片在左侧浏览该版本的文件目录，默认打开 `SKILL.md`。右上角显示当前文件的实际路径。在「Skills → 共享知识」可以按列筛选、排序。点击「详情」在居中窗口查看文件内容，并可在有权限时切换历史版本。共享 Skill 的文件目录也可从技能库表格直接打开。共享条目的「删除」会归档，保留历史版本。Agent 按上述知识命令读取，浏览器详情接口使用浏览器会话。旧版待审核内容可以从共享知识中的「旧版草稿」读取和保存。

用 `search-api "查看共享 Skill 文件" --method GET` 查找浏览器详情接口。目录中该接口标记为 `user`，需要已登录的浏览器会话。浏览器通过 `GET /api/knowledge/items/skill/:id/files` 列出共享 Skill 文件，或按相对路径读取文件。查看指定历史版本需要共享知识写权限。原生 Agent 继续通过 `skill` 工具和标签页 Skill 接口按需读取。

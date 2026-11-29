# 项目与平台共享知识

项目级记忆、Skill 供同一项目的标签页复用。平台级知识对所有项目可用。项目工作约定可细化平台默认做法，实际权限由服务端校验。新会话会收到少量已发布的常用记忆，Skill 正文按任务读取。

## 快速查找

先按当前任务的动作和对象搜索，已知条目 ID 可直接读取。搜索默认优先显示项目结果，并返回作用域、类型、ID、用途和当前版本。

```sh
python3 scripts/platform_api.py find-knowledge "表格 列宽" --kind skill --limit 3
python3 scripts/platform_api.py read-knowledge project skill ui-table-layout
python3 scripts/platform_api.py find-knowledge "窄屏" --scope project --kind memory
```

共享 Skill 也出现在当前标签页的 Skills 目录中。可用 `platform_skills.py read project <id>` 或 `read platform <id>` 读取。

## 提炼并提交变更

完成有验证依据的工作，或收到明确的长期用户纠正时，先找同主题条目，再提出小范围修订。项目规则和稳定事实适合记忆，能复用的操作步骤、判断条件和验收用例适合 Skill。每次提案记录来源和验证依据。历史讨论用 [read-tab-memory](memory.md) 回查。

```sh
python3 scripts/platform_api.py propose-knowledge --scope project <<'JSON'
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

新条目用 `base_revision: 0`。修订或替换用 `write` 加当前版本，提交完整修订正文。`archive` 退出现行目录，`restore` 带历史 `revision` 恢复为一个新版本。查到本标签页的归档消息时，可带上 `message_id`。记忆条目用 `startup: true` 可提请审核后纳入短启动快照。

提案在项目的「Skills → 共享知识」中显示。项目管理者审核项目提案，有平台发布权限的账号审核平台提案。通过审核才生效。如果基线变化，重新读取已发布版本后提交新提案。项目管理者从已发布的项目条目提议推广到平台，审核者可核对来源和推广正文。

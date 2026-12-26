# 按需求验收

## 用同一份清单追踪变更

开工前逐条对应最新用户要求和工单。按稳定编号记录需求来源、可观察的预期、真实入口、必测环境、责任人和证据位置。有参照功能时先核对原行为和有意保留的差异。把自动检查、业务验收、审查、适用的人工批准各自列项。小项目可用任务表，已有等价机制时沿用。

| 触发 | 更新方式 |
|---|---|
| 初版 initial | 明确交付终点、环境依据和所有必需项 |
| 原要求漏项 omission | 补回遗漏，引用原要求，保持已有编号 |
| 新增范围 extension | 核对授权和影响，纳入本轮或在关联任务单列并注明理由 |
| 纠正 correction | 修正预期或环境，保留旧版本和判断依据 |
| 缩减 reduction | 经授权后列出删除项或环境及理由，保留原记录，禁止为过关删项 |

按实际影响选取最小充分的场景。单一环境能证明效果时说明理由。涉及版本、角色、拓扑或规模差异时按受影响组合拆分，含不支持时的拒绝或降级、失败恢复及清理。生产只读结果不能替代写入验收。占用冲突时先做其他可独立验证项。没有授权的必测项标为阻断。

每项记录候选版本、计划版本、环境、步骤、预期、实测结果、证据与状态。失败留证退回，阻断和未执行保留待办。候选或计划变动后旧报告失效。核对差异、重验受影响项，其他项经复核后注明复用依据。对照原历史防止漏项或改写要求。合并、部署、客户发布分别核对约定终点。实际版本变化时附候选与生效版本的包含关系、重验结果和现场回执。

## 可选离线门禁

[acceptance.py](../scripts/acceptance.py) 使用 Python 3.10+，只读本地文件。下例在独立验收目录执行。将 `SKILL` 设为本 Skill 目录。两个 JSON 文件各限 4 MiB。先在变更记录中保存计划。

`plan.json` 的最小结构如下。后续在 `revisions` 末尾追加完整快照，每次填写变更类型和依据。编号用于同一要求，退役后不再使用。

```json
{
  "task": "selection",
  "mode": "actual",
  "revisions": [{
    "change": "initial",
    "reason": "用户要求刷新后保留选择，只交付预览",
    "endpoint": "preview",
    "scope": "当前仅支持桌面浏览器，采用隔离的 Chromium",
    "criteria": [
      {"id": "R1", "expected": "刷新后仍选中同一行", "environments": ["chromium"]}
    ]
  }]
}
```

~~~sh
python3 "$SKILL/scripts/acceptance.py" revision plan.json
~~~

把输出标识记在本轮验收记录中，从实际构建或快照独立确定候选。以下 `report.json` 仅展示结构，替换版本、观察值及证据。每个编号和环境恰好一条结果。证据使用报告目录下非空、可读、脱敏的相对文件。不可只给一个 URL，可留存引用原回执的本地核验记录。

```json
{
  "mode": "actual",
  "candidate": "build-42",
  "revision": "替换为验收开始时的计划标识",
  "results": [
    {"id": "R1", "environment": "chromium", "status": "passed", "observed": "第 7 行刷新后仍选中", "evidence": "browser.log"}
  ],
  "delivery": {"endpoint": "preview", "candidate": "build-42", "status": "passed", "observed": "接收人打开预览并核对版本", "evidence": "receipt.txt"}
}
```

~~~sh
python3 "$SKILL/scripts/acceptance.py" check plan.json report.json --candidate "$CANDIDATE" --stage ready
python3 "$SKILL/scripts/acceptance.py" check plan.json report.json --candidate "$CANDIDATE" --stage delivered
~~~

- 从可信的当前构建或版本入口设置 `CANDIDATE`，禁止从受检报告倒填。传入受控的最新计划，保留历次快照与报告。离线脚本无法识别整份计划被回退。
- `ready` 只核验交付前必需项。每项须为 `passed`。遇到 `failed`、`blocked`、`skipped`、重复、漏项或版本不符时停止，按报错补证或复验。脚本成功退出码为 0，失败非零。
- `delivered` 额外核对 `delivery` 中的约定终点、候选、成功状态、观察结果和回执文件。排队或结果未知时查原请求，禁止重复提交。
- 脚本核对记录的一致性和证据文件可读性。证据须为报告目录内可读、非空的独立文件，可共用同一日志。计划和报告自身及其链接不能作为证据。验收人仍须核对证据内容、权限、外部审批、实际版本及用户意图。脚本不执行发布。演练用独立的[行为验证流程](behavior.md)。

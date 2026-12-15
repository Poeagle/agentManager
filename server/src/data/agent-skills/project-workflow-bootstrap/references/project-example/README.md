# 项目工作流结构样例

这是一套虚构样例，用来理解规范的层次、每份文件承担的职责，以及任务如何从登记推进到结项。

| 层次 | 内容和用途 |
| --- | --- |
| 项目主入口 | [AGENTS.md](AGENTS.md) 给出工作流、四条开发原则、通用门禁和按职责阅读入口 |
| 专题规范 | [开发](docs/development.md)、[界面](docs/interface.md)、[文档](docs/documentation.md)、[测试验收](docs/verification.md)、[任务管理](docs/tracking.md)、[交付](docs/delivery.md) 说明具体责任、执行条件和证据 |
| 项目配置 | [配置结构](config/workflow.example.yaml) 展示任务记录、工作区、环境、凭据来源和交付记录如何对应 |
| 执行记录 | [任务走查](task-walkthrough.md) 演示验收失败退回、复验、交付与结项 |
| 迁移核对 | [迁移清单](migration-audit.json) 演示保留、迁移和替换的记录方法 |

## 套用方法

1. 先读目标项目的现行资料。沿用已被团队或 Agent 使用的规范入口。
2. 为每个阶段找到现有负责人、可观察状态、执行入口和退出证据。版本库可以用提交或变更编号，文件项目可以用快照编号及交接回执。
3. 按职责取用所需专题。以团队实际的工具、目录、环境和门禁替换示例内容。简单项目可用同一文档的章节承接。
4. 用 [任务走查](task-walkthrough.md) 对照正常交付、失败返回、阻塞和用户明确限定交付终点的路径。核对从旧规范迁移的规则都能按职责找到。

## 复制与检查

用 Skill 的 `scripts/workflow.py scaffold project-example` 把整套样例复制到一个新目录。用 `check` 从入口递归检查六份专题和任务走查，共八份 Markdown，并核对六条迁移规则，再按目标团队的运行方式实走流程。配置示例展示字段关系，套用时填写真实入口和授权配置。

~~~sh
python3 "<Skill目录>/scripts/workflow.py" scaffold project-example workflow-reference
python3 "<Skill目录>/scripts/workflow.py" check --root workflow-reference --entry AGENTS.md --audit migration-audit.json
~~~

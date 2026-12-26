---
name: project-design
description: 初始化、诊断、精简或迁移项目工作流。评估成熟度，按风险设计 Agent 协作、需求验收与交付流程。
---

# 项目工作流设计与改进

用于建立或改进项目工作流。日常开发、架构和数据建模沿用已有流程。先确认用户要到哪一步、允许哪些操作、谁验收。只读分析不建工作区、不跑测试、不写项目。范围扩大时，在新增操作前补齐授权和准备。

| 用户目标 | 做法 | 交付物 |
|---|---|---|
| 初始化新项目 | 识别项目特点和约束，用[工作流模板](assets/workflow-entry.md)补齐缺口 | 能走通一项任务的最小规范 |
| 只读审计 | 通过[执行审计](references/audit.md)从结果反查真实任务和历史问题 | 证据、影响、优先级、改法、待核实项 |
| 局部改进 | 追踪受影响环节和上下游，先复现，在现有入口修改 | 规则差异、失败样例和复验结果 |
| 整体迁移 | 固定旧版本，按[迁移清单](assets/migration-audit.json)逐条登记旧规则与新落点 | 可达的新规范、迁移依据和走查记录 |

## 从诊断到复验

1. [诊断与选型](references/diagnosis.md)。按需取证，分维度评估成熟度，选轻量、标准或增强方案。新项目没有历史时用代表性任务演练，标出假设。小改动只评估受影响环节。
2. [设计协作规则](references/agents.md)。明确谁执行、谁核对、状态入口、完成凭据和交接方式。沿用团队工具、语言与权限边界。首页只写决策，按职责链接专题。可参考[示例项目](references/project-example/README.md)。
3. [按需求验收](references/acceptance.md)。逐项绑定预期、候选和环境。保留失败与范围变化，复核当前版本。优先复用项目门禁，需要离线核对时用验收脚本。
4. [验证工作流行为](references/behavior.md)。按[项目场景](references/scenarios.md)选正常交付、限定终点、拒绝或失败恢复及一项改进。实测、演练、待核实分开汇报。核对交付版本、剩余事项和清理责任。
5. [复盘与精简](references/improvement.md)。验证正反例，修订原入口，清除已被等价覆盖的重复要求。

## 结构检查

在目标项目使用 Python 3.10+ 和 [workflow.py](scripts/workflow.py)。将 `SKILL` 设为本 Skill 目录。已有入口按实际路径替换。整体迁移时加 `--audit`。

~~~sh
python3 "$SKILL/scripts/workflow.py" check --entry AGENTS.md
python3 "$SKILL/scripts/workflow.py" check --entry AGENTS.md --audit migration-audit.json
~~~

检查项目内 Markdown 行内链接、章节、占位符和迁移登记。用 `--document` 补查指定文件。文档需原样展示模板变量时，用 `--literal service.name` 按变量名精确豁免，可重复指定。迁移目标须从主入口可达，`pending` 解决后复验。命令和规则语义按执行审计核对。创建新文件用 `scaffold entry AGENTS.md` 或 `scaffold audit migration-audit.json`，保留已有文件。

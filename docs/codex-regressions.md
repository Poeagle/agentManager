# Agent 对话与 Codex 账号回归用例

每个已确认问题保留独立命名的回归用例，描述触发条件和可观察结果；修复前应能失败，
修复后通过。不要以修改断言、跳过用例或仅记录一次手工成功代替修复。
测试使用临时数据库、模拟原生协议和隔离项目，不调用真实模型、不消耗账号额度。

## 执行入口

```bash
npm run test:regression:conversation
npm run test:regression:accounts
```

两条命令各自包含服务端、页面组件和浏览器 E2E。先安装项目依赖及 Playwright Chromium
（`npx playwright install chromium`）；如浏览器安装在其他目录，用 `PLAYWRIGHT_BROWSERS_PATH`
指定位置。E2E 使用独立的 43110/43111 端口，请顺序运行这两条命令。它们不启动 Claude。

## 对话页面

| 问题 / 触发条件 | 预期结果 | 自动化用例 |
|---|---|---|
| 生成期间发布知识变更导致同一轮出现两条 Final | Codex 空闲后再接收变更。旧记录的前一版可展开，最后一版只显示一次，合计包含两次生成，真实追问分开显示 | [投递时机](../server/tests/agent-docs.test.ts)、[状态复核](../server/tests/conversation-stream.test.ts)、[历史恢复](../server/tests/conversation-reader.test.ts)、[结论用量](../dashboard/tests/conversation-context.test.ts)、[浏览器刷新](../e2e/conversation-statistics-duplicates.spec.ts) |
| 本地发送气泡与原生回执先后到达、HTTP 回应较晚 | 通过 client_id 合并为一个气泡，不清掉新草稿 | [SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx) 的 delayed acknowledgement / native echo 用例 |
| 用户有意连续发送相同文字 | 两条消息保留，不能按文字去重 | [conversation-timeline.test.ts](../dashboard/tests/conversation-timeline.test.ts) 的 intentional identical messages；[conversation-duplicate-input.spec.ts](../e2e/conversation-duplicate-input.spec.ts) |
| 原生完成事件和 rollout 同时含同一输入或回答 | 依据原生 item 身份只显示一次 | [conversation-reader.test.ts](../server/tests/conversation-reader.test.ts) 的 completed Codex UserMessage identity / completed agent item 用例 |
| 历史晚于实时消息到达，时间戳或 turn 容器不同 | 用户、进展、回答按原生顺序合并，无重复、不按时钟重排 | [conversation-order.spec.ts](../e2e/conversation-order.spec.ts)；[conversation-timeline.test.ts](../dashboard/tests/conversation-timeline.test.ts) 的 durable gaps 用例 |
| 旧的历史投影比已显示的流式回答短 | 正文不回退、不被较短版本覆盖 | [conversation-timeline.test.ts](../dashboard/tests/conversation-timeline.test.ts) 的 stale history frame 用例 |
| 历史文件被替换，原来的 after 游标仍存在 | 服务端返回完整基线；页面不得用增量尾部覆盖旧消息 | [conversation-reader.test.ts](../server/tests/conversation-reader.test.ts) 的 replaced history baseline；[SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx) 的 replaced history generation；[conversation-history-replacement.spec.ts](../e2e/conversation-history-replacement.spec.ts) |
| 跨用户历史镜像只是新增一轮 | 保持 inode、generation 和已加载的旧分页 | [codex-account-files.test.ts](../server/tests/codex-account-files.test.ts) 的 appended turns 用例 |
| 历史发生实际重写 | 更换 generation，移除失效内容并重新读取基线 | [codex-account-files.test.ts](../server/tests/codex-account-files.test.ts) 的 actual transcript rewrite 用例 |
| 断网、半开连接、增量序号缺口 | 重新获取基线，保留草稿，不重发用户输入 | [SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx) 的 browser resume / stream gap；[conversation-reconnect.spec.ts](../e2e/conversation-reconnect.spec.ts) |
| 切换对话或刷新页面 | 已有气泡内容与顺序保持一致 | [conversation-order.spec.ts](../e2e/conversation-order.spec.ts)；[conversation-history-replacement.spec.ts](../e2e/conversation-history-replacement.spec.ts) |
| 多个 Progress Item、工具还在运行、追问插入 | 及时显示工具和已确认用量，按输入边界汇总 Item、轮次和调用数 | [ConversationProgressPending.test.tsx](../dashboard/tests/ConversationProgressPending.test.tsx)；[SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx)；[conversation-activity.spec.ts](../e2e/conversation-activity.spec.ts)；[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) |
| API 原生回执跨过已接受的追问、迟到或重复投递 | 相邻 Progress 的 Token、费用、Round 和 Call 各自等于段内明细。Final 与所有区间合计一致，实时和重开后归属一致 | [session-statistics.test.ts](../server/tests/session-statistics.test.ts) 的 adjacent Progress groups 用例、[conversation-context.test.ts](../dashboard/tests/conversation-context.test.ts) 的 native segment spans 用例、[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) 的 live Codex API Progress 用例 |
| 缓存率或实际命中的输入 Token 变动 | 已确认的缓存率可见，达到阈值的实际缓存损失只显示一次提醒，刷新后保留 | [conversation-streaming.spec.ts](../e2e/conversation-streaming.spec.ts)；[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) |
| Claude 先收到思考、后收到带同一原生 ID 的 Final | 回复期间保持执行状态，Final 和用量各结算一次，刷新后一致 | [claude-sdk-runtime.test.ts](../server/tests/claude-sdk-runtime.test.ts)；[session-statistics.test.ts](../server/tests/session-statistics.test.ts)；[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) |
| 中间步骤的回执在断线期间到达，之后又收到新步骤 | 重连后中间步骤和新步骤分别显示各自用量，合计与进展汇总一致。已连接的页面继续接收增量 | [conversation-file-stream.test.ts](../server/tests/conversation-file-stream.test.ts) 的 Codex 和 Claude 重连用例、[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) 的 missed middle receipt 用例 |
| 回执延迟、历史回填或原生记录尚未写完 | 两个 Agent 使用同一套底栏状态，收到完整记录后及时清除提示 | [ConversationControls.test.tsx](../dashboard/tests/ConversationControls.test.tsx)；[session-statistics.test.ts](../server/tests/session-statistics.test.ts)；[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) |
| Claude 或 Codex 的历史输入含截图 | 简要压缩保留附件引用，刷新后仍可打开预览 | [claude-history.test.ts](../server/tests/claude-history.test.ts)、[conversation-reader.test.ts](../server/tests/conversation-reader.test.ts)、[brief-conversation-card.spec.ts](../e2e/brief-conversation-card.spec.ts) |
| 对话图片和 Mermaid 图表放大后被截断 | 窗口居中随图扩展，到达整图上限后可继续放大查看细节。适应窗口恢复全图，窄屏工具栏可以换行 | [ConversationImagePreview.test.tsx](../dashboard/tests/ConversationImagePreview.test.tsx)、[conversation-attachments.spec.ts](../e2e/conversation-attachments.spec.ts)、[mermaid-rendering.spec.ts](../e2e/mermaid-rendering.spec.ts) |
| 对话收到可展示的思考内容 | Claude 和 Codex 共用一行预览，位于正文之前，展开后去掉空行，亮色和暗色主题都采用次级文字颜色 | [SessionConversationClaudeOutput.test.tsx](../dashboard/tests/SessionConversationClaudeOutput.test.tsx)、[claude-output-ui.spec.ts](../e2e/claude-output-ui.spec.ts)（使用平台事件夹具） |
| Claude 上游限流或 Codex 模型容量不足 | 以错误消息进入对话，刷新后仍是同一条错误 | [claude-sdk-runtime.test.ts](../server/tests/claude-sdk-runtime.test.ts)、[conversation-errors.spec.ts](../e2e/conversation-errors.spec.ts) |
| Claude 工具中断时已提交跟进消息 | 跟进仍能完成，诊断信息不会替代最终回复 | [claude-sdk-runtime.test.ts](../server/tests/claude-sdk-runtime.test.ts) |
| Claude Provider 保存新密钥 | 同一会话的下一次请求使用新密钥 | [claude-sdk-runtime.test.ts](../server/tests/claude-sdk-runtime.test.ts) |
| Codex Engine 在工具前后返回思考文本 | 各步骤下方的单行思考预览独立更新。紧接最终回复的思考归入 Final，结论到达和刷新后归属一致 | [codex-reasoning.spec.ts](../e2e/codex-reasoning.spec.ts)、[conversation-reader.test.ts](../server/tests/conversation-reader.test.ts) |
| 发送保护规则的条件分组在桌面或窄屏编辑 | 条件行保持对齐且不产生横向溢出，组内“且／或”连接器可点击切换并保存 | [SendGuardSettings.test.tsx](../dashboard/tests/SendGuardSettings.test.tsx)、[send-guard-settings.spec.ts](../e2e/send-guard-settings.spec.ts) |
| 发送保护启用且当前账号额度用尽 | 仅在已确认的 Codex 官方订阅账号之间换号，候选必须有可确认的剩余额度。全部耗尽时保留原会话和草稿。额度大于 0% 或未知时，原账号执行命中的规则动作 | [codex-account-status.test.ts](../server/tests/codex-account-status.test.ts)、[conversation-send-guard.test.ts](../server/tests/conversation-send-guard.test.ts)、[ConversationSendGuard.test.tsx](../dashboard/tests/ConversationSendGuard.test.tsx) |
| Agent 间消息命中发送保护后被要求手动确认 | 目标空闲且可以接续时自动简要压缩，使用原消息 ID 投递一次。目标正在执行且只命中普通提醒时允许即时投递。无法完成自动规则要求的操作或读取历史时返回未投递 | [agent-docs.test.ts](../server/tests/agent-docs.test.ts) |
| QQ 普通消息命中自动发送保护后显示 409 | QQ、企微普通发送提醒和后台项目汇报自动简要压缩，旧会话归档后删除，原消息 ID 保留。忙碌或暂时无法读历史时排队，未知回执等待原生记录，绑定撤销时停止。历史中的失败消息显示未投递 | [channel-workspace.test.ts](../server/tests/channel-workspace.test.ts)、[SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx)、[platform-ai.spec.ts](../e2e/platform-ai.spec.ts) |
| Codex 订阅额度耗尽时中断或重复派发 | 捕获原生额度错误，简要压缩后在同一个 agent 内换号，核对旧轮次与投递状态 | [conversation-send-guard.test.ts](../server/tests/conversation-send-guard.test.ts)、[conversation-retry.test.ts](../server/tests/conversation-retry.test.ts)、[conversation-queue-drain.test.ts](../server/tests/conversation-queue-drain.test.ts)、[conversation-errors.spec.ts](../e2e/conversation-errors.spec.ts) |
| 子 Agent 的提问和报错直接触达用户 | 原生提问、授权请求和执行报错仅进入直属父 agent 协作收件箱。子 agent 在网页可查看记录，输入走协作协议 | [agent-docs.test.ts](../server/tests/agent-docs.test.ts)、[notifications.test.ts](../server/tests/notifications.test.ts)、[SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx) |
| 换号后的新会话收到无路径标题的 AGENTS.md 和运行环境 | 实时及刷新后显示在自动信息卡片，长规则也不进入简要历史 | [conversation-context.test.ts](../dashboard/tests/conversation-context.test.ts)、[conversation-brief-context.test.ts](../dashboard/tests/conversation-brief-context.test.ts)、[brief-conversation-card.spec.ts](../e2e/brief-conversation-card.spec.ts) |

## 账号与 Provider

| 问题 / 触发条件 | 预期结果 | 自动化用例 |
|---|---|---|
| Key 首次采样、旧空账本或旧原生快照导致请求数停在 1 | 地址不变时历史身份稳定；拒绝旧来源，重复发布、日、小时和项目合计均为 68 | [余额](../server/tests/codex-engine-balance.test.ts)、[旧账本](../server/tests/codex-account-usage.test.ts)、[发布](../server/tests/codex-usage-collection.test.ts) |
| 新建 Key 和引擎设置的生成验证也发生用量 | 已返回的用量按原地址和 Key 单列，不能串给其他 Key 或项目 | [上游管理](../server/tests/api-upstreams.test.ts) |
| Provider 增加时挤占工作区顶栏 | 顶栏保留一个 Codex 入口。Provider 标签显示额度或余额，切换时窗口保持居中和同样宽高。账号信息与 Token 摘要同一行，窄屏可横向滚动，使用重置卡后更新对应标签的额度。共享钱包仍可查看同组数据 | [顶栏 E2E](../e2e/workspace-header-accounts.spec.ts)、[额度权限与切换](../dashboard/tests/CodexAccountQuotaIndicators.test.tsx)、[共享钱包](../dashboard/tests/CodexEngineGrouping.test.tsx) |
| 账号与 API 用量格式不一致，或网关倍率变更 | 时间、项目行逐项附估算，订阅日报可展开用户。倍率匹配确切模型和请求时间，缺证据时保持未知 | [CodexAccountInsights.test.tsx](../dashboard/tests/CodexAccountInsights.test.tsx)、[usage-periods.spec.ts](../e2e/usage-periods.spec.ts)、[model-pricing.test.ts](../server/tests/model-pricing.test.ts) |
| Claude 官方模型经兼容网关接入 | 悬停显示发布日期、官方参考价和已配置倍率。编辑与重开 Provider 保留倍率 | [claude-agent.test.ts](../server/tests/claude-agent.test.ts)、[ConversationControls.test.tsx](../dashboard/tests/ConversationControls.test.tsx)、[claude-provider-flow.spec.ts](../e2e/claude-provider-flow.spec.ts) |
| 两个登录账号都使用 openai Provider | 以环境 ID 路由，不能串到另一个账号 | [codex-environments.test.ts](../server/tests/codex-environments.test.ts) 的 two OpenAI accounts 用例 |
| 普通用户未获授权，或管理员不在授权列表 | 普通用户不可见且直接请求拒绝；管理员默认有权配置和使用 | [codex-environments.test.ts](../server/tests/codex-environments.test.ts) 的 private accounts / direct REST / administrators 用例；[codex-environments.spec.ts](../e2e/codex-environments.spec.ts) |
| 收回使用权限 | 已连接页面断开，不回退到别的账号 | [codex-environments.test.ts](../server/tests/codex-environments.test.ts) 的 revokes existing tabs 用例 |
| 已登录账号、缺少登录、SSH 认证或连接错误 | 复用已有登录；缺登录只提示目标用户登录；预检准确显示失败阶段 | [codex-account-transport.test.ts](../server/tests/codex-account-transport.test.ts)；[codex-environments.test.ts](../server/tests/codex-environments.test.ts) 的 distinct preflight step；[CodexEnvironments.test.tsx](../dashboard/tests/CodexEnvironments.test.tsx) |
| 在同一 Provider 页面填写 SSH 密码并保存/修改 | 密码加密，不出现在参数、助手文件及返回 DTO；空值保留原密码 | [codex-account-transport.test.ts](../server/tests/codex-account-transport.test.ts) 的 password askpass；[codex-environments.test.ts](../server/tests/codex-environments.test.ts) 的 encrypts SSH passwords；[CodexEnvironments.test.tsx](../dashboard/tests/CodexEnvironments.test.tsx) |
| 打开账号 Provider 详情 | 展示所选系统用户的身份、版本、目录和公开默认设置，凭据受保护 | [codex-account-details.test.ts](../server/tests/codex-account-details.test.ts)、[CodexAccountProvider.test.tsx](../dashboard/tests/CodexAccountProvider.test.tsx) |
| 展开本机或 SSH 账号 Provider | 使用共用模型表展示 Codex 返回的模型和配置窗口，隐藏账号模式的探测和模型编辑入口 | [ProviderEngineEditor.test.tsx](../dashboard/tests/ProviderEngineEditor.test.tsx)、[codex-account-details.test.ts](../server/tests/codex-account-details.test.ts) |
| 从账号 Provider 切回原生或 API Provider | 正确切换，不把默认项当成已选项，也不无故提示未保存修改 | [codex-environments.spec.ts](../e2e/codex-environments.spec.ts) 的 switches from account Providers 用例 |
| 空闲会话切换账号 | 完整原生记录保留，目标恢复成功后才换绑定，不自动发送任务 | [codex-environment-transfer.test.ts](../server/tests/codex-environment-transfer.test.ts) 的 full native transfer 用例 |
| 分页历史包含祖先、工具结果或后来新增的兄弟分支 | 只迁移正确祖先前缀，保留工具与子会话，不携带后来的分支，不改原始文件 | [codex-history-bundle.test.ts](../server/tests/codex-history-bundle.test.ts) 的 ancestor prefixes / projects inherited turns 用例 |
| 分页祖先缺失、字节截断或 ordinal 错误 | 拒绝迁移，不以空白会话冒充成功 | [codex-history-bundle.test.ts](../server/tests/codex-history-bundle.test.ts) 的 missing ancestor / corrupt prefix 用例 |
| 目标恢复失败或迁移中原会话又开始执行 | 清理或归档目标副本，保留原绑定和历史 | [codex-environment-transfer.test.ts](../server/tests/codex-environment-transfer.test.ts)；[conversation-new.test.ts](../server/tests/conversation-new.test.ts) |
| Provider 有正在执行的任务 | 禁止调整连接和重启 | [codex-environment-usage.test.ts](../server/tests/codex-environment-usage.test.ts) 的 rejects a running model task；[codex-environments.spec.ts](../e2e/codex-environments.spec.ts) 的 pending tabs 用例 |
| 任意用户仍保留空闲或已停止的 agent | 配置页隐藏占用表；删除弹窗列出全部占用，清空前不能确认删除 | [codex-environment-usage.test.ts](../server/tests/codex-environment-usage.test.ts) 的 ended-but-open tabs；[codex-environments.spec.ts](../e2e/codex-environments.spec.ts) 的 idle tabs from every user |
| 嵌套 agent 删除确认中按 Escape | 只关闭内层确认，保留 Provider 删除弹窗 | [ProviderDeleteDialog.test.tsx](../dashboard/tests/ProviderDeleteDialog.test.tsx) 的 nested tab confirmation |
| 命令字段填写 `codex --dangerously-bypass-approvals-and-sandbox` | 就地解释只填可执行文件，修正前不发送无效预检或保存 | [CodexEnvironments.test.tsx](../dashboard/tests/CodexEnvironments.test.tsx)；[codex-account-transport.test.ts](../server/tests/codex-account-transport.test.ts) |
| 单独关闭一个用户的 agent | 其他用户的 agent 保留，仍禁止删除 Provider | [codex-environment-usage.test.ts](../server/tests/codex-environment-usage.test.ts) 的 closes one selected tab；[codex-environments.spec.ts](../e2e/codex-environments.spec.ts) |
| 跨用户批量关闭 agent | 确认后停止并删除所选 agent，历史记录保留；全部关闭后才能删 Provider | [ProviderUsageTable.test.tsx](../dashboard/tests/ProviderUsageTable.test.tsx)；[codex-environment-usage.test.ts](../server/tests/codex-environment-usage.test.ts)；[codex-environments.spec.ts](../e2e/codex-environments.spec.ts) |
| 批量操作部分失败 | 显示失败项、保留失败 agent，不误删其他 Provider 的会话 | [ProviderUsageTable.test.tsx](../dashboard/tests/ProviderUsageTable.test.tsx) 的 partial failure；[codex-environment-usage.test.ts](../server/tests/codex-environment-usage.test.ts) 的 partial success |
| Codex 订阅额度采集成功，缺少余额且未标明有积分或不限量 | 接口返回字符串 `"0"`，账号详情刷新后显示 0.00。无快照和采集失败不补零 | [codex-account-status.test.ts](../server/tests/codex-account-status.test.ts)、[codex-environments.test.ts](../server/tests/codex-environments.test.ts)、[usage-periods.spec.ts](../e2e/usage-periods.spec.ts) |
| Codex Credits 金额换算及未知模型费率 | 以 25 Credits = 1 USD 换算各项模型用量，显示统一金额；未知模型不套用相似费率；金额固定两位小数，低于一分钱显示小于一分钱 | [estimated-token-cost.test.ts](../dashboard/tests/estimated-token-cost.test.ts)、[CodexAccountInsights.test.tsx](../dashboard/tests/CodexAccountInsights.test.tsx)、[model-pricing.test.ts](../server/tests/model-pricing.test.ts) |
| 进行中的 Progress 分项金额实时更新 | 每笔原生 Token 回执到达时，按模型与速度重新计算 USD 总额和输入、缓存、推理、输出分项；待完成 Item 按边界取差，刷新后保持一致 | [conversation-live-cost.test.ts](../server/tests/conversation-live-cost.test.ts)、[ConversationStatisticsLabel.test.tsx](../dashboard/tests/ConversationStatisticsLabel.test.tsx)、[SessionConversationSend.test.tsx](../dashboard/tests/SessionConversationSend.test.tsx)、[session-metadata.spec.ts](../e2e/session-metadata.spec.ts) |

真实双账号测试另外验证目标系统用户、项目路径、上下文回忆、原生历史双向复制和浏览器
展示。真实 SSH 密钥路径、登录凭据及会话内容不进入测试仓库；实际 SSH 密码认证仍需在
具备对应认证条件的环境验收，自动化覆盖密码传递、加密、保留及错误展示。

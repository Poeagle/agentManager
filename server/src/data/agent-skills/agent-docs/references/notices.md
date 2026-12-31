# 配置渠道通知

用 platform_api.call 调用 GET /api/platform-ai/project-notifications，query 为 `{"scope":"owned","agents":"true"}`。核对 projects、recipients、默认 rules、custom_rules 和 agents。优先选具体 chat 会话。仅在用户要求的范围内开启外发。

PUT /api/platform-ai/project-notifications 原子替换所选范围。要求本人项目及可写的本人独立 agent。项目默认示例为 `{"scope":"project","project_id":"P","recipient_ids":["chat:C"]}`。批量示例为 `{"scope":"agents","project_id":"P","session_ids":["A","B"],"mode":"custom","recipient_ids":["chat:C"],"policy":"always"}`。inherit 跟随项目，off 关闭，这两种不传接收目标。普通对话 policy 可选 smart、alerts、always。渠道设置的 projects.overrides 接受 [{project_id,session_id,selected}]，只改变对应会话。保存后重查生效范围。

scheduled_tasks.create 和 update 在 task 顶层传 notification。用 PATCH /api/scheduled-tasks/:id 修改时一次传完整 notification，省略则保持不变。例如 `{"site":"never","channel":"custom","condition":"发现新增风险","content":"status","recipient_ids":["chat:C"]}`。site 选 never、alerts（含恢复）、always。channel 另支持 smart、custom（必填 condition）和 signal（程序最终输出布尔 notify 为 true）。content 选 result、summary（AI）、status。smart、custom 和摘要会调用接收会话评估。省略 recipient_ids 跟随有效完成通知，指定时仅可缩小范围。渠道 AI 提示词只回当前外部会话。旧配置未更新时保留原行为。

例行程序只留执行记录时，程序配置选 `analyze:"never"`（交给 AI 分析 → 不自动调用），通知配置传 `{"site":"never","channel":"never","content":"result"}`。两项独立。程序输出 trigger_agent 或 notify 也不会覆盖关闭选项。站内通知可单独开启。后续对话仅按需用任务和运行编号查结果。提示词任务本身需要 agent 执行，关闭渠道通知只停止结果外发和渠道协调。

scheduled_tasks.runs 核对 execution、notice_reason 和 delivery_details。sent 只确认渠道发送成功。已确认失败可 POST /api/scheduled-tasks/:id/deliveries/:delivery/retry，使用 delivery_details 的 id。不得重跑原任务来重发通知。

## 聊天收发授权

每个已绑定的聊天可选一个独立项目 agent 接收普通新消息。仅接收时结果留在项目内，开启回复后，平台将对应轮次的最终答复发回原聊天，避免再调用主动发送。明确引用的任务通知仍按原任务续接。项目订阅和主动发送分别授权。网页读取 `GET /api/platform-ai/project-notifications?scope=owned&agents=true` 的 `chats.targets` 与 `chats.grants`。仅网页登录本人通过 PUT 在单个 agent 的设置中附 `chats:[{conversation_id,receive,reply,send}]` 替换授权，省略保留，空数组全部撤销。

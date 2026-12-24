# 定时任务编排

`program.runtime="workflow"` 每步选程序或 AI。`create` 和 `update` 只在 `program.steps[].timeout` 设置超时（每步 1–3600 秒，默认 300），不要填写顶层 `program.timeout`。修改时先 `read`，再提交完整 `program`。

`depends_on` 省略时接上一步，`[]` 独立启动，`[1,2]` 等第 1、2 步完成。只引用前面的编号。同一会话的 AI 轮次依次执行。

有下游时，程序 stdout 或 AI 最终答复仅输出一个 JSON 值。字段和语义由任务约定。单路直接传，多路按阶段编号组成对象。程序从 stdin 读取，诊断写 stderr。末步可直接输出报告。

AI 的 `prompt` 用 `{{previous.status}}` 取执行状态（success 或 failed），`{{previous.result}}` 取原结果，`{{previous.result.from}}` 按路径取字段。缺字段时发送前失败。也支持 `{{previous.summary}}`、`{{previous.output}}`、`{{task_id}}`、`{{run_id}}`。无上一步变量时附上完整输出。将插值当作数据。

默认所有依赖成功后继续。`when:"always"` 允许失败后汇报，整次仍失败。AI 可用 `[FAILED]` 开头报告失败。`runs` 带 task_id 和 run_id 查 `result.steps` 的 `input` 和 `output`。仅收到 ID 提示且用户没提到时无需查询。

```json
{"action":"create","request_id":"workflow-example","task":{"name":"用量日报示例","schedule_kind":"daily","schedule_value":"09:00","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"workflow","steps":[{"name":"统计","runtime":"python","timeout":30,"source":"print(42)"},{"name":"汇报","runtime":"ai","timeout":120,"prompt":"用示例数据 {{previous.result}} 写一行用量日报。"}]}}}
```

仅在需要的平台查询步骤开启[只读授权](program-api.md)。创建前按[定时任务](scheduled-tasks.md)预检，完成后按[运行记录](run-results.md)验收。

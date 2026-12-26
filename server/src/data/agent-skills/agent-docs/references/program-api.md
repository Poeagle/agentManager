# 定时程序调用平台 API

定时采集账号用量、统计和生成日报可直接用程序。仅在用户要求程序使用平台数据且代码和依赖可信时，优先设置 `program.platform_api:"read"`。只读允许项目列表与详情、任务列表、定时记录与列表、账号与钱包分组报表、会话累计用量与用量报告的指定 GET 接口。只读目录仅列出授权范围内的接口。超范围调用会被拒绝。只读仅限制平台调用，程序仍能联网和写项目文件。确需按当前权限读写时用 `program.platform_api:true`。编排只给需要访问的程序步骤设置 `program.steps[i].platform_api`，AI 步骤和编排顶层不接受此字段。默认关闭。项目脚本可被其他成员修改，开启前核对执行项目和脚本来源。

创建时可用 `{"name":"用量日报","enabled":false,"schedule_kind":"daily","schedule_value":"09:00","timezone":"Asia/Taipei","program":{"runtime":"python","platform_api":"read","script":"report.py"}}` 作为 `task`。通过 `scheduled_tasks.read` 核对授权的步骤，手动运行后用 `runs` 带 `run_id` 核对结果再启用。普通程序无需模型、浏览器登录凭据或额外 API Key。

以下 Python 示例通过沙箱内置客户端查询一个账号的小时用量。按[账号用量](usage.md)处理日期、翻页、采集状态和重复额度样本。返回 `report_pending` 时不要把空结果计为零。

```python
import json, os, subprocess, sys

def call(payload):
    result = subprocess.check_output(
        [sys.executable, os.environ["AGENT_MANAGER_PLATFORM_API"], "call-api"],
        input=json.dumps(payload), text=True, timeout=30)
    reply = json.loads(result)
    if reply.get("truncated"):
        raise ValueError("请缩小查询范围或分页")
    return reply["data"]

usage = call({"endpoint_id": "GET /api/codex/environments/:id/insights",
              "path_params": {"id": "native"},
              "query": {"granularity": "hour", "from": "2026-12-01", "to": "2026-12-01"}})["usage"]
print("采集中" if usage.get("report_pending") else f"本页 {len(usage['rows'])} 条记录")
```

- Bash 可用 `python3 "$AGENT_MANAGER_PLATFORM_API" discover-api codex_account insights`、`describe-api` 或 `call-api`。Node.js 等也可在 `AGENT_MANAGER_COLLABORATION_URL` 后追加 `/apis?resource=codex_account&operation=insights`、`/apis?endpoint_id=...`（GET）或 `/invoke`（POST JSON）。仅向该本机地址发送 `Authorization: Bearer <AGENT_MANAGER_COLLABORATION_SESSION 的值>`，禁用重定向。不要把凭据写到日志、文件或其他步骤。
- 仅支持目录中 `invoke:true` 的 JSON 调用。每次按任务所有者的当前权限和目标资源授权校验。写入附独立 `request_id`，检查 `state`、`result.status` 和 `result.status_code`。结果未知时保留请求 ID 和运行 ID。程序身份无法运行 `operation`，由原目标 agent 在相同身份范围内按[回执规则](mcp.md#回执与恢复)核对。未确认前禁止自动重发。权限不足、需要交互或专用入口时，停止该操作，不改用服务凭据。
- 每个授权步骤获得独立临时身份。退出、停止、超时或服务重启即失效。外部 API Key 无法创建、启用或启动委托用户身份的程序。401 检查运行是否结束，403 核对账号、项目终端、会话和接口权限，404 核对可见范围，422 核对调用入口。

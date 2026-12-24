# 单程序任务

Linux 需 bubblewrap，macOS 需 sandbox-exec，均需所选运行时。macOS 运行后清理临时目录，禁止直接管理宿主服务。仅按用户要求创建可信程序，需执行项目终端权限和本人目标会话写权限。支持项目 agent 和 Channels，不支持 Terminal。创建后执行项目和结果会话固定。结果在对话中独立展示，默认仅向后续输入附加 ID。示例默认暂停，手动验收后再启用。

```json
{"action":"create","request_id":"program-demo","task":{"name":"项目检查","schedule_kind":"interval","schedule_value":"15","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"python","source":"print('OK')","timeout":30,"display":"each","notify":"alerts","analyze":"never"}}}
```

Channels 用 `projects.list` 核对执行项目。设置 `program.execution_project_id`，保留当前会话。

```json
{"action":"create","request_id":"channel-demo","task":{"name":"渠道巡检","schedule_kind":"daily","schedule_value":"09:00","timezone":"Asia/Taipei","enabled":false,"program":{"runtime":"python","execution_project_id":"PROJECT_ID","source":"print('OK')"}}}
```

- 普通程序用 `program.timeout` 设置超时（1–3600 秒，默认 300）。runtime 可选 python、node、shell（Bash）。用 `script:"scripts/check.py"` 代替 source 运行项目文件。args 为字符串数组，cwd 和 interpreter 用项目相对路径，如 .venv/bin/python。程序可写项目文件、联网，不继承服务凭据。[程序调用平台 API](program-api.md) 按步骤优先设置 `platform_api:"read"`。同一任务不并发。更新需完整替换 program，执行方式及绑定固定。
- display 省略或填 each。每次执行都保留记录。对话中同一任务连续执行时只展示最新一条，其他任务或对话会分隔记录。notify 可选 never、alerts、always。用户明确指定同步通知时再开启 channel_notify，将同一摘要加入已订阅本项目完成通知的渠道队列，不向渠道发送文件和原始日志。analyze 可选 never、alerts、signal（输出 trigger_agent 为 true）、always。prompt 是可选分析指令。通知和分析默认关闭。
- 单程序也支持纯文本和可选富文本 JSON。示例 `{"version":1,"level":"warning","summary":"负载偏高","content":[{"type":"metrics","items":[{"label":"CPU","value":92,"unit":"%"}]}]}`。支持 text、markdown、code、log 的 text 字段，table 的 columns 与 rows，chart 的 labels 与 values，file 或 image 的工作目录相对 path。输出总计最多 64 KiB，每次最多 12 个附件、合计 8 MiB。

按[定时任务](scheduled-tasks.md)预检，再按[运行记录](run-results.md)核对结果。

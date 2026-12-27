# 文件传输、事件流与敏感结果

`call-transport` 接收相同的 `endpoint_id`、`path_params`、`query` 和可选 `body`。使用 `--upload` 从本地文件流式上传二进制，或用 `--json` 从本地文件发送较大的 JSON。输出只能写入新的文件，权限为 `0600`。凭据结果保存在私有目录。`--lines` 可限制 SSE 或 NDJSON 读取行数。`--timeout` 是连接和读取等待上限。直接传输沿用原接口的结果与重试语义，写入不明时先通过平台状态核对。

```sh
python3 scripts/platform_api.py call-transport --output ./export.zip <<'JSON'
{"endpoint_id":"GET /api/files/export","query":{"path":"平台提供的授权目录","project_id":"项目 ID"}}
JSON
```

通用请求格式见[平台 API](api.md)。长连接见 [WebSocket](socket.md)。

## 项目指令文件

`GET /api/files/read` 在授权的项目内读取不存在的文件返回 404，403 表示拒绝访问。使用 HTTP 传输入口 `file.write` 时，`expectedContent` 传读取时的原文可检查冲突，省略时只更新已有文件。显式传 `null` 仅支持在指定项目根目录独占创建 `CLAUDE.md`、`AGENTS.md` 或 `.claude/settings.json`，需项目写权限、`project_id` 和已存在的父目录。409 时保留草稿并重新读取核对。

```sh
python3 scripts/platform_api.py call-transport --output ./project-file-result.json <<'JSON'
{"endpoint_id":"PUT /api/files/write","query":{"project_id":"项目 ID"},"body":{"path":"/workspace/demo/AGENTS.md","content":"项目指令","expectedContent":null}}
JSON
```

## 交付文件

将文件写入当前 agent 的 `artifact_directory`，用实际绝对路径生成 Markdown 链接，例如 `[下载清单](/workspace/agent/artifacts/report.xlsx)`。交付前用 `platform_api.call` 核对文件类型，将示例路径和项目 ID 换成实际值。

```json
{"action":"call","endpoint_id":"GET /api/files/stat","query":{"path":"/workspace/agent/artifacts/report.xlsx","project_id":"项目 ID"}}
```

无项目会话省略 `project_id`。返回的 `type` 应为 `file`。普通文件还返回 `version`。检查文档是否更新时，将它与同一路径上次 `GET /api/files/read` 返回的 `version` 比较。该值来自文件元数据，只用于判断是否需要重新读取。核对旧链接时，项目相对路径返回 404 才可检查当前 agent 产物目录下的对应文件。403 表示无权访问，停止查找。

## 图表渲染

用 `platform_api.discover` 查 `diagram.render`，用 `platform_api.call` 调用 `POST /api/diagrams/render`，或把同一请求交给 `call-api`。每次传入一个不带代码围栏的 `mermaid`、`svg` 或 `table` 源文。表格使用完整的 Markdown 表头、分隔行与数据行。只支持自包含内容。多图按原顺序逐项提交，每项用独立请求 ID。

```sh
python3 scripts/platform_api.py call-api <<'JSON' > receipt.json
{"endpoint_id":"POST /api/diagrams/render","request_id":"chart-unique-001","body":{"type":"mermaid","content":"pie showData\n \"通过\" : 570\n \"待复核\" : 30","theme":"light","width":860,"scale":2}}
JSON
python3 - <<'PY'
import json, subprocess, sys
with open("receipt.json") as f:
    result = json.load(f)["result"]
if result["status"] != "responded":
    raise SystemExit(result.get("error", "用原 request_id 核对回执"))
item = result["data"]["items"][0]
print(item["index"], item["type"], item["width"], item["height"])
for fmt in ("png", "svg"):
    if fmt in item:
        subprocess.run([sys.executable, "scripts/platform_api.py", "call-transport",
                        "--output", "chart." + fmt], input=json.dumps(item[fmt]), text=True, check=True)
PY
```

默认浅色 `light`，深色用 `dark`。容器宽度 280–1600 CSS 像素，默认 860。倍率 1–3，默认 2。输出宽高是 PNG 实际像素。表格会展开滚动区域，可能超过指定宽度。安全的矢量版本可用时返回 `svg`。每项索引为 0。下载须使用原平台用户，五分钟内在同一服务实例完成。渲染需要 Agent API、文件、文件导出写权限，下载需要读权限。

参数错误检查字段名，422 检查源文、大小及超时提示，429 等前一项完成或稍后重试，503 检查平台渲染部署。过期或实例重启后用新请求 ID 重新渲染。原请求状态不明时先按[回执规则](api.md#回执与重试边界)核对。

## 查找整个 agent 的交付物

用 platform_api.call 调用 GET /api/files/artifacts，传 `query: {"session_id":"当前 agent ID"}`。仅本人有权读取的 agent 可列目录。files 返回 path、name、size、modified。用 next_offset 续读同一目录，directories 中的相对路径可传入 directory。隐藏文件和符号链接不列出。按需通过原文件预览或下载接口核对内容。

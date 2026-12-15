# 文件传输、事件流与敏感结果

`call-transport` 接收相同的 `endpoint_id`、`path_params`、`query` 和可选 `body`。使用 `--upload` 从本地文件流式上传二进制，或用 `--json` 从本地文件发送较大的 JSON。输出只能写入新的文件，权限为 `0600`。凭据结果保存在私有目录。`--lines` 可限制 SSE 或 NDJSON 读取行数。`--timeout` 是连接和读取等待上限。直接传输沿用原接口的结果与重试语义，写入不明时先通过平台状态核对。

```sh
python3 scripts/platform_api.py call-transport --output ./export.zip <<'JSON'
{"endpoint_id":"GET /api/files/export","query":{"path":"平台提供的授权目录","project_id":"项目 ID"}}
JSON
```

通用请求格式见[平台 API](api.md)。长连接见 [WebSocket](socket.md)。

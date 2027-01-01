# 服务器监控

查看用户与会话监控需要监控读权限。先取概况，再把 `details` 换成要查看的会话 ID，多个用逗号分隔，每次最多 100 个。返回的用户、项目和会话范围不变，未采样的运行状态、最近输出和活动时间为空。省略参数会采样全部会话。

```json
{"action":"call","resource":"monitor","operation":"read","query":{"details":"none"},"select":["users.username","users.active_sessions","users.projects.sessions.id"]}
```

## 磁盘占用

需要监控读权限。用 `platform_api.call` 读取服务所在磁盘的容量，单位为字节。macOS 按总量减可用量计算磁盘已用空间，`volume_used_bytes` 单列当前卷占用。目录统计只覆盖挂载卷，不能用目录之和推算磁盘使用率。

```json
{"action":"call","resource":"monitor","operation":"resources","select":["server_resources.disk"]}
```

```json
{"action":"call","resource":"monitor","operation":"breakdown","query":{"kind":"disk","progressive":true},"select":["path","scanning","partial","rows.path","rows.bytes"]}
```

省略 `path` 从挂载点开始，下钻时传返回的绝对目录路径。`scanning=true` 时隔两秒再查同一路径，扫描最多 60 秒。结束后若 `partial=true`，仅报告已读取的结果。最多列出同一文件系统下最大的 100 个子目录。结果复用 60 秒，主动刷新仅在首次请求加 `refresh=true`。省略 `progressive` 可按原方式等待扫描。其他目录忙时等其结束后再查。

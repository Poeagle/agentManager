# 新开与简要压缩的测量流程

先从已发生的请求取证。需要主动复现时，使用独立 worktree、临时平台数据库和专用测试会话。测原生进程耗时可以连接独立启动的真实 Codex App Server，使用临时 HOME、Engine 配置、Unix Socket 和本地模型响应服务。模型首字和外部网络耗时需要另采获授权的真实请求。

## 创建与预热

网页创建从点击到收到 `running` 与原生 ID、输入框可编辑分别计时。单列先前的准备耗时、首次输入接收和首个回复。兼容接口的 HTTP 202 只说明正在启动。检查预留标识与新会话一致，首条消息只接收一次。批量同时验证实际可用数量、去重身份、后台补充、回收连接和内存高水位。模拟引擎与真实进程分表，区分引擎常驻内存、平台服务内存和操作系统线程数。

## 采样

1. 记录实例、Git 提交、App Server 版本、入口（Projects 或 SuperAgent）、操作（新开或简要压缩）、同账号或跨账号、当前对话规模、累计归档条数、同时活跃的会话数以及是否带附件。同一轮只改变一个条件。单独测首次冷切换、前台操作后预热命中和连续切换，保留失败及未知结果。
2. 网页开发者工具的 Network 和 Performance 分开记点击到新会话可用、提交输入到接收确认、接收到首个可见回复。Network 分开记录切换前后的 `POST .../input-check`、`GET .../conversation/brief`、`POST .../new-conversation`、归档首批加载和输入提交。新开通常没有简要读取或自动提交。没有观察到的阶段留空。
3. 在平台日志按请求 ID 配对请求起止，读取 `responseTime`。对照同一次切换的 `[Codex fresh]` 记录。该行目前没有请求 ID，按时间窗及串行操作匹配。并发切换或同窗有多条候选时，HTTP 耗时仍可按请求 ID 使用，原生阶段只能作为独立样本。采样尽量串行，记录每组样本数、中位数、P90 和失败数。
4. 同时检查切换成功后可读取旧对话分界、草稿保留及后续输入只接收一次。主动复现结束后，先确认 Engine、模型响应服务和平台测试进程退出，端口与 Socket 释放，再清理数据目录。

Linux systemd 开发实例可使用下列日志入口。填入该次采样的时间窗口。日志报告只保留耗时、状态和脱敏后的关联信息。

```bash
journalctl -u octoally-dev.service --since "$sample_start" --until "$sample_end" --no-pager -o cat |
  rg 'incoming request|request completed|reqId|responseTime|statusCode|/conversation/brief|/new-conversation|\[Codex fresh\]|\[Conversation switch\]'
```

本地前台启动的服务可对标准输出使用同一筛选式。`[Codex fresh]` 在原生准备成功后输出，不能据此确认整个切换成功。

| 字段或证据 | 计时范围 |
| --- | --- |
| `warm` | 本次原生准备是否实际使用备用线程 |
| `planMs` | 建立连接及读来源线程、核对模型、账号和配置，到进入目标准备回调 |
| `startMs` | 领取并检查备用线程，或调用 `thread/start` 取得新线程 |
| `persistAndVerifyMs` | 注入平台指引、持久化空线程并恢复验证 |
| HTTP `responseTime` | 单次 HTTP 请求。切换接口还包含平台会话状态检查、绑定与分界写入 |
| 归档分界及索引 | 浏览器切换将待合并分界写入 SQLite。后台归档保存索引并确认分界已合并。分别观察切换回执和历史归档可读时间 |

网页纯文本简要压缩可在切换请求中用 `brief_check_input` 携带准备好的文本，收到 `send_guard` 后仍须核对新身份和发送条件。未收到时单独调用 `input-check`，不可重复切换。带附件和批处理保持原来的复核流程。

手动简要压缩在已知原生会话身份时同时开始发送检查和历史读取。两项均通过后才发起切换，重叠时间只算一次。分隔线记录前端准备时间加服务端从进入切换流程到确认新绑定可用的时间。它不含切换请求的完整往返、分界写入、后续复查和输入确认。验收 10 毫秒目标时，从浏览器点击开始，到新会话可用为止。切换回执只能给出这一过程的时间下限。单独列出输入接收确认和模型首字。

后台归档模式下，从进入切换到完成统计绑定超过 10 毫秒时，`[Conversation switch]` 按顺序记录准备与预检、原生准备、原会话复核、停止与重新绑定、激活和分界写入。`serverMs` 只统计以上服务端步骤，`preparationMs` 是单列的前端准备时间。`[Codex fresh]` 的各阶段已包含在 `nativeMs` 中。多请求并发时不能按相邻日志推断它们属于同一次切换。

分界、切换事件、完成统计和新绑定统计在同一个 SQLite 事务提交。提交耗时计入 `statisticsMs`，提交后的通知单列为 `publishMs`。有提前探测时，`probeLeadMs` 为领取前已执行的时间，`turnsMs` 只包含剩余等待。

查看 `preflightMs` 时，先看进入并行检查前的 `setupMs`，再比较引擎预检 `engineCheckMs` 和平台工具与知识准备 `toolsMs`。后两项同时启动，不能相加。

命中预热时，`[Codex fresh]` 中的 `startMs` 仍包含取得预留会话和核验空会话的时间。`probes` 记录读取空会话的次数，`blankReadMs`、`queueMs` 和 `turnsMs` 分别累计会话、队列和轮次的读取时间，每轮三项并行。显式更新推理强度耗时记为 `settingsMs`，更新后重新核验。`persistAndVerifyMs` 中的 `injectMs` 和 `verifyMs` 分别记录注入上下文与恢复核验。所有耗时按毫秒取整，不记录请求参数、内容或身份。

`bindingMs` 包含旧会话快照 `snapshotMs`、停止 `stopMs`、复核及数据库迁移 `dbMs` 和原生绑定 `fileMs`。分界之后的事件写入和原会话完成记录计入 `eventMs`，新会话的统计绑定计入 `statisticsMs`。`throughStatisticsMs` 从服务端切换开始计到统计绑定完成，包含 `serverMs`，不含后续清理排队、响应传输与页面渲染。不同版本改变统计写入位置时，优先比较完整 HTTP 请求和浏览器端耗时。

浏览器自动采样可用点击捕获、MutationObserver 观察已确认的会话分界，再记下首次 requestAnimationFrame 回调。分别报告 DOM 就绪和下一帧回调时间。回调发生在浏览器绘制之前，不能据此确认像素已显示。悬停或键盘聚焦触发的预读可能早于点击，应注明入口与预读条件。

平台日志不会单独量出原生内部步骤或索引合并耗时。如需拆分，在隔离进程中对对应调用采样。用相同累计条数比较版本，确认返回前索引字节未被改写、重启后仍可读分界、后续归档合并。已有确定性回归可单独执行。

```bash
npm --prefix server test -- --run tests/conversation-reader.test.ts -t 'persists a switch without rewriting the index'
```

[多会话性能复测](platform-many-sessions-20261215.md)中的模拟引擎基准用于对照平台开销。真实 App Server 配本地模型响应服务的结果用于观察引擎和平台开销。浏览器及外部模型的体验数据分别报告。

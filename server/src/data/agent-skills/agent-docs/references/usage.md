# 用量与钱包

## 今日用量

登录网页后在对话阅读工具栏查看今日 Token 用量摘要。汇总按浏览器时区计算，包含本人各原生会话已记录的模型请求和工具调用，继承的历史请求只计入原会话。已验证的 Codex 原生子代理在分叉后新增的请求，按同一 Engine 内最近的平台绑定归属。后台采集后自动更新。总 Token 后显示预计费用。单个 Codex Engine 有可用的当天额度观测时同一括号也显示预计耗用的周额度百分比。有 Agent API 读权限的浏览器在后台写入额度或余额后自动重读账号状态。用量报表发布后管理员打开的报表也会自动刷新。

第三方 DeepSeek 模型缺少独立费率时，按 `-` 分隔的最长已知模型前缀查官方参考价，再按请求时的峰谷时段和服务商倍率估算。例如 `deepseek-v4.1-flash-1214-uncensored` 采用 Flash 参考价，用量明细保留完整模型名。

点击 Token 用量摘要打开当天明细，可按模型、项目或 Engine 账号分组，再展开其他两级。切号前的请求仍计入原 Engine。Claude 按请求原始绑定的 `claude-provider:<id>` 分组，原生和旧版 `native` 记录合并到 `claude-provider:anthropic`。Claude API 费用按原币种汇总。没有可确认或可访问的项目、Engine 名称时用量计入未归属行。Engine 名后的括号显示有权查看的当前周额度余额或 API 钱包余额。

在接口目录搜索「我的今日用量」。`GET /api/auth/me/daily-usage?timezone=Asia%2FTaipei&group_by=model` 使用浏览器会话，返回 UTC 日界 `start_at` 和 `end_at`、用量 `usage`、`estimated_credits`、`estimated_credits_complete` 和 `estimated_quota_percent`。管理员使用 `group_by` 时另返回全平台 `reconciliation` 对账汇总，包含已归属请求 `assigned`、其中缺少项目绑定的 `missing_project`、未归属请求 `unassigned`、其 Token 合计 `unassigned_tokens`（有缺失时为 `null`）、排除的继承请求 `inherited` 和已排除副本 `copies`。无绑定回执与已归属回执的 agent 类型、请求 ID、时间和五类 Token 全部一致且总量已知时，单列为副本，不再计入未归属。未改写归属，不返回来源身份，个人合计保持不变。可选 `group_by=model|project|engine` 返回 `breakdown.dimensions` 和嵌套的 `breakdown.rows`，每行有 `key`、`name`、用量、费用和 `children`。按 Engine 分组时项目行的 `estimated_quota_percent` 按该账号下的订阅费用分摊。有相同 Codex 请求的账本凭据时缺失关联的用量可按注册目录归入有访问权的项目。`include_engines=true` 继续提供以 `environment_id` 标识的平面 Engine 列表。浏览器收到本人的 `user.daily-usage` 时刷新摘要和已打开的明细。目录登记为 `transport: user`。

查询一个 agent 和下属 agent 的累计用量时，搜索「子代理用量」，调用 `GET /api/sessions/:id/tab-usage`，传入父 agent 的 `path_params={"id":"<agent ID>"}`。核对 `usage.total_tokens`、`costs` 和 `complete`。累计值包括已确认的原生子代理新增用量，跨日期。无权访问时返回 404。个人今日用量只包括本人当天已归属请求，共享账号日报还可能包含其他来源。

## Claude Provider 用量和余额

有 `agent_api` 读权限的管理员先调 `GET /api/claude/environments`，将返回的 `id` 传给下列接口。权限不足返回 403，环境不可用返回 404。

- 搜索「查询 Claude Provider 用量报表」，用 `platform_api.call` 调用 `GET /api/claude/environments/:id/insights`，例如 `path_params={"id":"anthropic"}`、`query={"dimension":"day","from":"2026-11-01","to":"2026-11-30","page":"0"}`。`dimension` 支持 `hour/day/week/month/total/project/model`。本地日期含首尾，周从周一开始，周和月扩展到自然周期。`search` 查项目、目录或模型，`project` 和 `model` 精确匹配 ID。用 `sort=total&direction=desc` 排序，`filters` 传 JSON 字符串，例如 `{"total":{"min":"1000"}}`。旧调用 `granularity=day|hour` 读取平铺的 `rows`。
- 读取 `usage.groups`，按 `total` 翻页，`limit` 默认 10，最多 100。带回 `version` 和从 0 开始的 `page`，展开时用 `parent` 传分组 `key` 并重置页码。版本变化后从新首页读取。`summary` 覆盖所选范围，`sources` 反映全部来源，`inventory` 记录 Claude 扫描。核对 `partial`、缺价原因、未归属和原生来源待确认数。`api_pricing.today` 独立统计今日，历史 USD 与 CNY 按原值合计。
- 搜索「查询 Claude Provider 钱包余额」。例如 `GET /api/claude/environments/anthropic/balance?refresh=1` 强制刷新，默认复用 60 秒内的成功值。`status=available` 时读取 `amount` 和可选的 `todayActualCost`。`stale` 时标明 `lastSuccessAt`。`unsupported` 表示缺少余额协议，`unavailable` 表示读取失败。无效参数返回 400，读取期间配置变化返回 409，队列繁忙返回 503。`provider.usage.updated` 仅向有权的管理员浏览器通知变化的环境。

## Codex 账号项目用量

查询某个 Codex 账号近期的项目消耗时把同一个请求对象用于 `platform_api.call` 或 `call-api`。日期按响应的 `usage.timezone` 解释，包含开始与结束日。使用 `usage.next_offset` 翻页并保留其余查询参数。每页的 `quota_hours` 都覆盖同一日期范围，汇总时只计一次。项目和模型的 `actual_quota` 是按请求预估费用分摊的百分点。

明细读取后台生成的内存报表。普通 HTTP 请求可通过 `Accept-Encoding: gzip` 协商压缩。MCP 查询大范围历史时继续按日期分页。首次生成时 `usage.report_pending` 为 `true`，空行表示报表尚未就绪。读取就绪报表时可用 `usage.report_generated_at` 核对各页属于同一代。API 钱包分组通过 `GET /api/codex/balance-groups/:group/insights` 读取，`path_params.group` 使用 Engine 列表的 `balance_group`，可传 `granularity=hour`。

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/codex/environments/:id/insights","path_params":{"id":"native"},"query":{"granularity":"hour","from":"2026-11-27","to":"2026-11-30","limit":"100"}}
JSON
```

另见 [Codex 消费 Credits 与重置卡](credits.md)。

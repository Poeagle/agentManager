# 用量与钱包

## 今日用量

共享 API Key 的网关回执按确认的发送人和请求开始的本地日统计。按 Engine 查询时，同一上游同一 Key 的可见绑定合并，当前账号可匹配行的 key 或 binding_aliases。不同 Key 即使同名也分列。

单个 agent 今日用量用 `conversation.usage_report`，路径参数 `id` 是 agent ID，`query` 是 JSON 字符串，例如 `{"view":"total","timezone":"Asia/Shanghai","from":"2026-12-31","to":"2026-12-31"}`。非区间视图合并留存账本和当前受管会话按结束时间结算的回合；不含进行中快照。`report: null` 表示不可确认，不能当成零。

登录网页后在对话阅读工具栏查看今日 Token 用量摘要。汇总按浏览器时区计算，包含本人各原生会话已记录的模型请求和工具调用，继承的历史请求只计入原会话。已验证的 Codex 原生子代理在分叉后新增的请求，按同一 Engine 内最近的平台绑定归属。后台采集后自动更新。总 Token 后显示预计费用。项目和个人用量独立统计。同轮追问优先按唯一确认的发送人和项目计入，项目所有者不代替发送人。输入记录不全时，仅当账号、原生会话、轮次、请求、时间和五项 Token 回执相符，且原会话绑定与登记项目目录或 superAgent 专属目录一致，才补计给会话用户。多人混用、跨项目、失败、重复关联或无绑定时保留待确认。补计不改变账号总额和平台已确认发送量。

「今日用量」使用浏览器会话查询 `GET /api/auth/me/daily-usage?timezone=Asia%2FTaipei&group_by=engine&view=personal`，不返回全平台对账。按 Engine 展开到项目，或使用 `group_by=project`，可以在本人登记的项目行下看到「平台外用量（按目录）」。仅对有 `agent_api` 读取和对应账号控制权限的管理员返回。项目行可选的 `external_usage` 包含次数 `requests` 和预估美元金额 `estimated_usd`。仅统计可逐笔核对且工作目录唯一匹配的 Codex 订阅请求，排除平台发送记录、会话绑定及原生子会话等关联证据。目录不能证明具体客户端或发送人。这部分单列，不计入个人合计、额度和排名。

管理员在浏览器接口中指定分组并省略 `view` 时可查看 reconciliation.projects。它按有权查看的账号及已登记项目列出当日可逐笔核对的订阅请求，按同一时段核对 total_usd = mine_usd + others_usd + pending_usd，requests 为已核对请求数，pending_requests 为其中发送人待确认的次数。别名目录匹配同一实际路径时合并，归属不明的部分不计入个人。个人分摊依据不足时额度为 null。有 Agent API 读权限的浏览器在后台写入额度或余额后自动重读账号状态。用量报表发布后管理员打开的报表也会自动刷新。

第三方 DeepSeek 模型缺少独立费率时，按 `-` 分隔的最长已知模型前缀查官方参考价，再按请求时的峰谷时段和服务商倍率估算。例如 `deepseek-v4.1-flash-1214-uncensored` 采用 Flash 参考价，用量明细保留完整模型名。

点击 Token 用量摘要打开当天明细，可按模型、项目或 Engine 账号分组，再展开其他两级。切号前的请求仍计入原 Engine。Claude 按请求原始绑定的 `claude-provider:<id>` 分组，原生和旧版 `native` 记录合并到 `claude-provider:anthropic`。Claude API 费用按原币种汇总。没有可确认或可访问的项目、Engine 名称时用量计入未归属行。Engine 名后显示有权查看的当前周额度余额或 API 钱包余额。

网页和渠道 superAgent 的用量按已确认的会话绑定归入虚拟项目 `virtual:superAgent`，不计入管理员的缺少项目数。例如在浏览器使用 `GET /api/auth/me/daily-usage?timezone=Asia%2FTaipei&group_by=engine`，展开 superAgent 后，在「平台」下查看 JIRA 等网页 agent，QQ、企微等显示「机器人 / 会话名」。按项目和模型分组也可查看。项目行优先读 `channels`，渠道行优先读 `agents`，缺少对应数组时读取 `children`。agent 行的 `children` 继续保留其余维度。每层只选一种展开方式，避免重复计数。名称按本人当前侧栏和 `agent_api` 读取权限解析，未匹配的用量保留匿名。agent 的 `key` 仅供本次响应内分组。

手机顶部「我的今日项目排名」与合计共用一次浏览器查询 `GET /api/auth/me/daily-usage?timezone=Asia%2FShanghai&group_by=project&view=ranking`。只返回顶层项目行，不读取子分组和管理员对账，不能同时指定 `include_engines=true`。

在接口目录查 `account.usage`。`GET /api/auth/me/daily-usage?timezone=Asia%2FTaipei&group_by=model` 使用浏览器会话，返回 UTC 日界 `start_at` 和 `end_at`、用量 `usage`、`estimated_credits`、`estimated_credits_complete` 和 `estimated_quota_percent`。同一天使用多个 Codex 订阅账号时，汇总的 estimated_quota_percent 为 null，quota_by_engine 只列出本人可见且有用量的订阅账号，每项含 environment_id、name 和 estimated_quota_percent。例如两个账号分别消耗 12% 和 3%，逐个显示，不相加。未知显示「—」，已确认零消耗显示 0.00%。管理员使用 `group_by` 且省略 `view` 时另返回全平台 `reconciliation` 对账汇总，包含已归属请求 `assigned`、其中缺少项目绑定的 `missing_project`、未归属请求 `unassigned`、其 Token 合计 `unassigned_tokens`（有缺失时为 `null`）、排除的继承请求 `inherited` 和已排除副本 `copies`。无绑定回执与已归属回执的 agent 类型、请求 ID、时间和五类 Token 全部一致且总量已知时，单列为副本，不再计入未归属。未改写归属，不返回来源身份，个人合计保持不变。可选 `group_by=model|project|engine` 返回 `breakdown.dimensions` 和嵌套的 `breakdown.rows`，每行有 `key`、`name`、用量、费用和 `children`。个人和 Engine 下的项目额度按已匹配请求预估金额占该账号当日全部已计价金额的比例分摊当日观测耗用，可能只覆盖部分用量。无匹配时为 null，当日有效读数不变时为 0。有相同 Codex 请求的账本凭据时缺失关联的用量可按注册目录归入有访问权的项目。`include_engines=true` 继续提供以 `environment_id` 标识的平面 Engine 列表。浏览器收到本人的 `user.daily-usage` 时刷新摘要和已打开的明细。目录登记为 `transport: user`。

查询一个 agent 和下属 agent 的累计用量时，查 `session.usage`，调用 `GET /api/sessions/:id/tab-usage`，传入父 agent 的 `path_params={"id":"<agent ID>"}`。核对 `usage.total_tokens`、`costs` 和 `complete`。累计值包括已确认的原生子代理新增用量，跨日期。返回前复核权限和会话绑定，失去访问权或绑定变化时返回 404。用量查询返回 503 时保留未知值，稍后再查，勿将缺失数据当成零。个人今日用量只包括本人当天已归属请求，共享账号日报还可能包含其他来源。

## Claude Provider 用量和余额

有 `agent_api` 读权限的管理员先调 `GET /api/claude/environments`，将返回的 `id` 传给下列接口。权限不足返回 403，环境不可用返回 404。

- 查 `claude_account.insights`，用 `platform_api.call` 调用 `GET /api/claude/environments/:id/insights`，例如 `path_params={"id":"anthropic"}`、`query={"dimension":"day","from":"2026-11-01","to":"2026-11-30","page":"0"}`。`dimension` 支持 `hour/day/week/month/total/project`。本地日期含首尾，周从周一开始，周和月扩展到自然周期。`search` 查项目、目录或模型，`project` 和 `model` 精确匹配 ID。用 `sort=total&direction=desc` 排序，`filters` 传 JSON 字符串，例如 `{"total":{"min":"1000"}}`。旧调用 `granularity=day|hour` 读取平铺的 `rows`。
- 读取 `usage.groups`，按 `total` 翻页，`limit` 默认 10，最多 100。带回 `version` 和从 0 开始的 `page`，展开时用 `parent` 传分组 `key` 并重置页码。版本变化后从新首页读取。`summary` 覆盖所选范围，`sources` 反映全部来源，`inventory` 记录 Claude 扫描。核对 `partial`、缺价原因、未归属和原生来源待确认数。`api_pricing.today` 独立统计今日，历史 USD 与 CNY 按原值合计。
- 查 `claude_account.balance`。例如 `GET /api/claude/environments/anthropic/balance?refresh=1` 强制刷新，默认复用 60 秒内的成功值。`status=available` 时读取 `amount` 和可选的 `todayActualCost`。`stale` 时标明 `lastSuccessAt`。`unsupported` 表示缺少余额协议，`unavailable` 表示读取失败。无效参数返回 400，读取期间配置变化返回 409，队列繁忙返回 503。`provider.usage.updated` 仅向有权的管理员浏览器通知变化的环境。

## Codex 账号项目用量

API Key 换绑后对账，管理员用 `codex_account.insights` 查当前绑定，指定同一天的 `from` 和 `to`。明细及 `view=periods` 的 `usage.recovered_requests` 是所选日期已计入的旧绑定请求数，跨页只取一次，分组报表同样适用。用 `codex_account.balance` 的 `todayRequests`、`todayTokens`、`todayActualCost` 和 `checkedAt` 核对上游采样。差额可能包含采样时间差和缺少本地回执的请求。仅比较同币种且全部计价的金额。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"provider:<当前路由>"},"query":{"from":"2027-01-01","to":"2027-01-01"},"select":["usage.recovered_requests","usage.rows.usd_coverage.total","usage.rows.api_cost.amount","usage.partial","usage.checked_at","usage.next_offset"]}
```

账号用量和额度分别按本地日期保存为 CSV。后台每分钟增量更新内存报表。服务重启后登录和项目操作可先恢复。`codex_account.insights` 返回 `usage.report_pending=true` 时，等后台索引和首份报表就绪后再查。若该值为 `false` 且没有快照，按加载失败处理，核对 `usage.error`。这两种情况都不能当成零用量。排查时通过接口核对 `usage.checked_at`、`usage.partial` 和 `quota_range`，避免直接读取包含身份与目录信息的归档。

查询「Codex 渠道用量归属」时，账号和余额分组报表都保留工作目录 `cwd`。带 `super_agent` 的行统一归入虚拟项目 `superAgent`，再按 `super_agent.id` 合并，显示 `super_agent.name`。例如同一个 agent 的旧产物目录和新工作目录只占一个明细分组，两个 QQ 会话的 ID 不同就分开统计。其余行按工作目录分组。平台专属目录缺少绑定时显示「未归属」。工作目录归类不能认定请求发起人或被委派的项目。

查询某个 Codex 账号近期的项目消耗时把同一个请求对象用于 `platform_api.call` 或 `call-api`。日期按响应的 `usage.timezone` 解释，包含开始与结束日。下一页将 `usage.next_offset` 和 `usage.version` 分别传给 `offset` 和 `version`，保留日期与粒度，直到偏移为 null。收到 409 丢弃全部旧页并从头查。默认首页最多 5,000 行，指定日期、offset 或 limit 后每页最多 100 行。以 `next_offset` 判定是否继续，末页实收累计行数应等于 `total_rows`。行数不符时停止汇总并重新查询。任一页 `partial=true` 时，即使末页 `next_offset=null`，也只能报告已覆盖部分。仅累计服务端已给出的份额，不能用可见项目金额重新分配全部观测额度。`summary.total_tokens` 覆盖本次查询的全部快照行，未知为 null。收到 `partial_reason=snapshot_limit` 表示仅覆盖快照内的记录。每页的 `quota_hours` 都覆盖同一日期范围，汇总时只计一次。项目和模型的 `actual_quota` 是按整日或整小时预估金额占比分摊的额度百分点。跨时段项目排名用 view=rankings 按整个选区重算，不能相加各日项目份额。缺乏依据为 null。

`quota_basis=period` 时，`quota_range` 为全部历史区间汇总。订阅额度与会话用量每分钟独立采集。项目分摊随扫描更新，尚未覆盖的区间等待后续扫描。页面每五分钟兜底读取缓存。排查「未分摊额度」时，按上例读取账号报表一次，查看 quota_range.unallocated_reasons 中的百分点（no_receipt 缺少回执、unknown_weight 估价依据不足、pending 待补采、identity 身份变化）。gap_reasons 统计无法比较的区间个数（gap 超时、window 窗口变化、rollback 读数回退、zero_shift 零读数重置时间后移、identity 身份变化），不得把区间数当作百分点。历史缺失诊断按无会话标识、未盘点到会话、会话存在但未匹配列出。重置时刻允许 1 秒取整差，末次采样必须早于两个重置时刻。observed 是有效观测，unallocated 是采样当时未分摊的部分，缺回执或缺权重的读数仍可按整个时段已知金额分配。quota_hours 排除待补采，legacy=true 仅供查看，seconds 是有效秒数，gaps 是无效区间数，identity_changes 表示登录身份变化次数（出现时停止该来源的项目分摊），legacy 是只有小时观测的旧档。未限定日期且账本完整时可查 `source_tokens` 的 platform、pending 与 external。external 为 null 代表缺少独立证据，不把 pending 全算作平台外。

Codex 的公开美元估值按每次请求的模型、速度和输入长度选择价目表档位，再按会话、用户、项目、日期或小时汇总。Fast 费率已含速度倍率，原始 Token 数保持不变。订阅积分按独立的积分表估算。默认明细接口保留模型计价信息。周期行没有 `models` 属于正常情况。历史状态 `retained` 表示原账与历史原始文件不能完整核对，保留原账，采集详情显示差异。

查询每小时消耗金额时，读取 `estimated_usd` 和 `usd_coverage`。部分缺价时金额保留已计价请求的小计，全部缺价时为 null。没有记录的小时不能当成零。订阅账号的 `usd_references` 仅在使用参考估价时返回，含 reason（spark 或 missing_model）、参考 model、requests 和 amount，已计入小计，不要重复相加。无独立费率的 Spark 参照 GPT-5.3-Codex，缺模型名时仅参考同账号当天唯一已知模型。保留原始模型和额度记录。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"view":"periods","granularity":"hour","limit":24},"select":["usage.rows","usage.partial","usage.version","usage.next_offset"]}
```

只查账号按小时或按天的 Token 和实际消耗额度，用 `codex_account.insights` 或 `codex_account.group_insights` 的 `view=periods`。按天用 `granularity=day`。按小时示例如下。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"view":"periods","granularity":"hour","limit":5},"select":["usage.rows.hour","usage.rows.tokens.total_tokens","usage.rows.actual_quota","usage.partial","usage.version"]}
```

额度单位是百分点，null 表示未知。version 为 null 表示快照尚不可用，不能把空行当成零用量。先检查 partial 和 next_offset，续页保持筛选条件并带 version。明细省略 view，按需用 from 和 to 缩小日期范围。

单个账号已有完整的日或小时汇总时，可用上次同一查询的 `usage.version` 刷新。示例 `query={"view":"periods","granularity":"day","since":"0123456789abcdef01234567"}`。将示例版本替换为实际值。保持账号、粒度和 `include_rankings` 不变，省略日期、分页参数和 `version`。若 `usage.base_version` 匹配，先删除本地 `replace_dates` 中的所有日期，再插入返回行，同步最新元数据。没有替换行的日期即删除。此时 `total_rows` 是本次返回行数，合并后的行数应等于 `full_rows`。没有 `base_version` 就按普通分页读取完整结果。基准不匹配或行数不符时丢弃本次增量并去掉 `since` 重读。

同时查看趋势和项目占比时，传 `query={"view":"periods","granularity":"hour","include_rankings":true}`，在无日期筛选的首页读取 `usage.rankings`。超出内嵌预算或旧快照没有此字段时，继续请求 `view=rankings`。

查模型 API 转发的订阅用量时，用 `codex_account.insights` 传 `query={"view":"cycle","dimension":"user","secondary":"project"}`，展开 `agents` 的 `children` 查看各手动 Key。项目名使用当前 Key 名称，无法定位的旧回执和已删除 Key 显示「未识别的 Key」。路径示例为 `模型 API/t2`，无法识别时只显示 `模型 API`。`agents` 是报表分组，不能据此判断共用 Key 的个人身份。这里的 `cwd` 是分组标识，没有对应的本机 JSONL 文件。

订阅账号的日报、小时统计和分层排名读取后台发布的内存快照。已结束的分钟按账号和日期分别归档用量与额度，正在采集的分钟只合并到当次报表。首次生成时 `report_pending=true` 表示等待发布，不能解读为零用量。翻页遇到 409 时从首页读取新版本。示例查询 `codex_account.insights` 时传 `query={"view":"cycle","dimension":"project","secondary":"user"}`，按项目展开用户。

查 Grok 订阅周额度，用 `codex_account.list` 找到 `auth_mode=grok` 的账号，传 `{"action":"call","resource":"codex_account","operation":"grok_allowance","path_params":{"id":"provider:<providerId>"}}`。需要 Agent API 读取和该账号使用权限。`allowance.usedPercent` 和 `remainingPercent` 是官方本轮百分比，`resetsAt` 为重置时间（Unix 秒）。后台每分钟采样，首次无缓存时同步读取。`stale=true` 表示上次读数，核对 `checkedAt`。无权限或账号不存在时返回 403 或 404，无可用样本时返回 502。

管理员查 Grok 每日额度和每点美元估值，用同一账号调用 `codex_account.insights`，传 `query={"view":"periods","granularity":"day","from":"2027-01-01","to":"2027-01-01"}`，日期换成目标日期。每小时改用 `hour`。`actual_quota` 来自同一身份、同一周期的有效样本差值，单位为百分点。缺失时保留未知。只在点数为正时用同期 `estimated_usd` 除以点数，核对 `usd_coverage` 和 `partial`。订阅估价按平台可计价请求计算。Codex 本机订阅排除已识别的旧本机 API Key 回执。查项目和用户按下方本轮或单日排名示例操作。

查 Grok 或 Gemini 订阅今日项目用量，在 `codex_account.list` 中按 `auth_mode` 和绑定找到账号，沿用下方 `codex_account.insights` 示例。查全天时省略 `granularity`，按小时传 `hour`，两者都省略 `dimension`。`api_cost.amount` 是平台预估。Freehand、Pi、OpenCode 和 dsh 的新请求按请求开始时间记账，旧会话可核验的结算统计按整轮开始时间补记，缺失时用结算时间。`insights` 和 `group_insights` 按所选时段判断网关和 Claude 回执的计价、Token 和项目归属缺口。采集未完成、日期缺失或快照截断会影响整个报表。`usage.partial=true` 且项目行为空时，用量待确认。

查共享 API Key 全引擎项目用量，先在 `codex_account.list` 定位授权的 API 环境。下例将 `ENV_ID` 换成该环境的 id，日期换成目标本地日。省略 `dimension`，翻页沿用 `usage.version`。同一项目按顶层行汇总 `usd_coverage.total` 和 Token，模型子行不重复相加。同一上游、同一凭据的已授权 Codex 新旧绑定按请求去重，`sources` 可含多个来源。例如旧 `native` 合入共享 Key 后，只查共享 Key 一次，勿再加旧绑定总数。上游账号合并用 `codex_account.group_insights`。上游钱包总量可能包含没有本地项目证据的请求。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"ENV_ID"},"query":{"from":"2026-12-31","to":"2026-12-31","granularity":"hour"},"select":["usage.rows.project_name","usage.rows.hour","usage.rows.usd_coverage.total","usage.rows.tokens.total_tokens","usage.partial","usage.version","usage.next_offset"]}
```

核对共享订阅跨引擎用量时，先用 `codex_account.list` 找到订阅账号 ID。用下方同一日的项目或用户排名示例，将 `native` 换成该 ID。只加顶层行的 `requests` 和 `tokens.total_tokens`，其中已含 Codex 原生及 Claude Code、OpenCode、dsh、Pi 和 Freehand 通过共享订阅网关的回执。历史补记仅涵盖仍有绑定和已保存统计的 OpenCode、dsh、Pi 轮次，按整轮计数，不能据此还原逐笔时间。缺少采样时，`observed` 为 null。

查账号本轮重置后项目排名，管理员用 `codex_account.insights`，仅限可访问的单个 Codex 或 Grok 订阅账号。传 `view=cycle`，可附加分组和分页参数。按 `cycle.start_at`（下次重置减去账号返回的额度窗口时长，例如 7 天或 30 天）到 `checked_at` 的请求时间汇总。账号已用 `used_percent` 和剩余 `remaining_percent` 取自 `quota_checked_at` 的采样，`reset_at` 为下次重置。项目 `actual_quota` = 本轮 used_percent × 项目本轮预估金额 ÷ 账号本轮全部已计价金额，先分配再分页。缺失值保留 null。cycle 为 null 时无法确认本轮，勿以今日用量代替。检查 partial、cycle.stale 和 usd_coverage。续页带 version 与 offset，409 时从首页重读。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"view":"cycle","limit":10},"select":["usage.cycle","usage.rows.name","usage.rows.requests","usage.rows.tokens","usage.rows.estimated_usd","usage.rows.usd_coverage","usage.rows.actual_quota","usage.partial","usage.version","usage.next_offset"]}
```

查项目加速请求占比，管理员用 `{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"view":"cycle","dimension":"project","limit":5},"select":["usage.rows","usage.next_offset"]}`。在同一行用 `accelerated_requests` 除以 `requests`。只计明确标为 fast、priority 或 ultrafast 的请求，没有记录到加速时省略该字段。重置前后分别取对应分段的行。占比按次数计算，不能替代金额或额度占比。

查项目或用户最后活跃时间，管理员用 `codex_account.insights`，例如 `{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"view":"cycle","dimension":"project"},"select":["usage.rows.name","usage.rows.last_active_ms","usage.next_offset","usage.version"]}`。查用户时改传 `dimension=user`。项目和用户行的 `last_active_ms` 是所选范围内最近一笔有时间记录的请求时间（Unix 毫秒）。展开后只计算该用户在该项目中的请求。重置分段读对应段的行。字段缺失表示未知，不能用扫描时间替代。

按小时查询项目和用户用量时，管理员先从单个可访问的订阅账号的小时汇总读取 `hour` 和 `report_generated_at`。传相同的本地日期 `from` 和 `to`，省略 `view`。将首尾两个小时的起点换算为 Unix 毫秒传给 `start_ms` 和 `end_ms`，两端均包含。单小时传相同值，例如东八区 2026-12-31 08 点。用 `dimension=user` 对调展开顺序。核对快照时间，只汇总顶层行，整个选区按金额占比分摊。时间不明的请求只在全天计入。跨日、非整点或缺少一端返回 400。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"from":"2026-12-31","to":"2026-12-31","granularity":"hour","dimension":"project","start_ms":1798675200000,"end_ms":1798675200000},"select":["usage.report_generated_at","usage.observed","usage.rows","usage.partial","usage.version","usage.next_offset"]}
```

查账号项目与用户交叉用量，管理员对单个订阅账号传 `dimension=project` 或 `dimension=user`，第二层自动使用另一维度。可用 `secondary` 显式指定另一维度。旧的模型分组请求返回 400，核对计价请读取不带维度的明细。只累计同一层的行，逐层读 `children`，子行已计入父行。本轮加 `view=cycle`，单日改传相同的 `from` 和 `to`，省略 view 和 granularity。重置日的单日报表包含重置前后的用量，`observed` 汇总当天可确认的额度增量。采集截止日发生重置时，按顺序读取 `quota_segments` 的本地起止时间、耗用和各段独立排名 `rows`，缺失额度保留 null。每个重置时刻 `start_ms` 是后一段包含的首毫秒。用同一个 `version` 和 `next_offset` 续页，分别拼接每一段的行。段内按该段金额占比分摊。全天合计只读顶层 `usage.rows`，其中还包含缺少时间的请求。同名项目合并，单日项目行读取 `cwd` 或多目录计数 `directory_count`。按用户统计时，优先采用平台发送人及原会话绑定。平台外按 `/data/<用户>/…` 或 `/home/<用户>/<项目>` 识别用户。`/home/xlli/<项目>` 归 xlli，`/home/xlli/<用户>/<项目>` 归内层用户。特例 `/home/xlli/ymchen` 的用户和项目均为 ymchen。无需注册，同名合并。用户行可选的 `directory_requests` 是已包含在 `requests` 中的目录归属笔数。例如某用户 10 笔中有 3 笔按目录识别，合计仍为 10 笔。用户跨项目合并，`unattributed=true` 的未归属行保留在分母。用户额度按同一时段用户预估金额占账号已计价总额的比例分摊。`usd_breakdown` 中 input 不含 cache，展示输入金额时二者相加，缓存率为 cached_input_tokens 除以 input_tokens。查询其他维度或时段时从首页重新读取。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"dimension":"user","view":"cycle"},"select":["usage.cycle","usage.rows","usage.partial","usage.version","usage.next_offset"]}
```

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"dimension":"project","secondary":"user","from":"2026-12-28","to":"2026-12-28"},"select":["usage.checked_at","usage.observed","usage.quota_segments.start","usage.quota_segments.end","usage.quota_segments.quota","usage.quota_segments.rows","usage.rows","usage.partial","usage.version","usage.next_offset"]}
```

同一账号或余额分组只看项目占比时，管理员可用 `view=rankings`。查项目占比活跃时间，读 `usage.rows[].last_active_ms`，它是该项目在选区内最后一笔已知请求的 Unix 毫秒时间。周期首页内嵌的 `usage.rankings` 和按目录返回的明细也有这个可选字段。缺失时保留未知。只返回 `kind=project` 的行。未知值保留 null，`amount` 是美元估价，`api_amount` 是 API 计价金额，`quota` 是额度百分点。仅需选区时成对传入 `start_ms`、`end_ms`，包含两端的时段起点，日标签按 UTC 零点转换。默认最多 5000 项，可指定 limit 1–100。用同一筛选条件、version 和 offset 续页。409 重新读取，413 缩小范围，503 稍后重试。

```json
{"action":"call","resource":"codex_account","operation":"insights","path_params":{"id":"native"},"query":{"view":"rankings","granularity":"hour","limit":10},"select":["usage.rows.kind","usage.rows.label","usage.rows.last_active_ms","usage.rows.tokens","usage.version","usage.next_offset"]}
```

查询 `codex_account.read` 时登录身份和运行配置实时读取，安装信息复用 10 秒，模型目录按环境缓存。需要重新探测时传 `query={"refresh":true}`。只取 details.id 跳过探测。管理员查询 `monitor.breakdown` 时 CPU 和内存可共用 5 秒内的同一次采样，传 `query={"kind":"cpu","refresh":true}` 可立即重新采样。

明细读取后台生成的内存报表。普通 HTTP 请求可通过 `Accept-Encoding: gzip` 协商压缩。MCP 查询大范围历史时继续按日期分页。首次生成时 `usage.report_pending` 为 `true`，空行表示报表尚未就绪。读取就绪报表时可用 `usage.report_generated_at` 核对各页属于同一代。API 钱包分组通过 `GET /api/codex/balance-groups/:group/insights` 读取，`path_params.group` 使用 Engine 列表的 `balance_group`，可传 `granularity=hour`。

按上游账号查用量时，先读 `codex_account.list`，每个不同的 `balance_group` 只查一次。分组按上游地址和账号区分，优先使用 Key 设置中的账号，其次使用上游返回的账号名。账号未标注的 Key 在该上游单独汇总，不能据此推断共用钱包。用 `codex_account.balance` 逐个核对 Key 余额和扣费。切换账号或遇到 404 时重新读取列表。管理员需有 Agent API 读取权限和相应环境权限。

```json
{"action":"call","resource":"codex_account","operation":"group_insights","path_params":{"group":"<当前 balance_group>"},"query":{"view":"periods","granularity":"day"}}
```

```sh
python3 scripts/platform_api.py call-api <<'JSON'
{"endpoint_id":"GET /api/codex/environments/:id/insights","path_params":{"id":"native"},"query":{"granularity":"hour","from":"2026-11-27","to":"2026-11-30","limit":"100"}}
JSON
```

另见 [Codex 消费 Credits 与重置卡](credits.md)。

## 本机登录

手机进入「我的 → 我的账户 → 切换用户」，仅在本站当前浏览器生效。以下操作限本人在浏览器完成，Agent 不代填密码或转交 Cookie。

- 例如首次添加另一用户，网页通过 POST /api/auth/login 提交 username、password 和 keep_user_id（当前用户 ID）。不传后者时为普通登录。身份变化返回 403，重复或超过六个用户返回 409。
- GET /api/auth/accounts 返回 accounts，仅含本机其他有效登录的 id、username、display_name。点用户名时 POST /api/auth/accounts/switch 提交 user_id，成功后网页重新加载。
- POST /api/auth/accounts/logout 携带 user_id 退出一个其他登录。切换和单独退出成功返回 ok，无有效对应会话返回 403。POST /api/auth/logout 退出本站本机当前用户及关联登录，之后需要密码。

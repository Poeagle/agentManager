# Codex 余额与重置卡

## Codex 消费 Credits 余额

从 `GET /api/codex/environments` 取得账号环境 ID。管理员用 `platform_api.call` 查询所选环境。接口读取每分钟更新的后台缓存，`checked_at` 和 `stale` 表示采集时间和新鲜度。

```json
{"action":"call","endpoint_id":"GET /api/codex/environments/:id/reset-credits","path_params":{"id":"native"}}
```

`usageCredits.balance` 是保留原精度的数字字符串。订阅额度采集成功后，若未提供余额且未标明有积分或不限量，接口返回 `{"usageCredits":{"balance":"0","unlimited":false}}`，按 0 积分回答。`usageCredits.unlimited: true` 表示不限量。

`usageCredits: null` 表示余额仍无法确认，例如缺少额度快照、余额格式异常或上游明确有积分却未给出金额。采集失败时结合 `stale` 和 `error` 区分上次读数。`resets.availableCount` 是独立的重置卡数量。

## Codex 重置额度

管理员在网页的 Codex 账号详情打开「重置卡」，点击「重置额度」并确认账号。兑换成功使用一张可用卡，随后立即采集该账号的额度窗口、下次重置时间和剩余卡数。结果未知时使用页面上的「核对重置结果」复用同一次请求。

网页使用 `POST /api/codex/environments/:id/reset-credits/redeem`，请求体包含 `expected_email` 和用于同一次兑换的 UUID `request_id`。响应的 `outcome` 是兑换结果，`refreshed` 表示是否取得最新快照，`status` 包含额度窗口和重置卡。该接口需要管理员浏览器会话。Agent 可用 `GET /api/codex/environments/:id/reset-credits` 读取已采集的结果。

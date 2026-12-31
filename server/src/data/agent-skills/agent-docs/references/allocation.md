# 选择执行配置

## 资源分配

- 按用户授权、时间和费用预算，从当前账号实际可用的目录选择模型、推理强度和速度。按需查看 `agents.meter` 最近的验收结果、用量与上下文，考虑任务风险、返工代价和剩余预算。
- 下方 `gpt-6.2-sol` 配 `high` 或 `gpt-6-luna` 配 `max` 是组合示例。按实际目录核对，`service_tier: "default"` 表示标准速度。
- 尽量复用已有子 agent。新建和复用都在派工前核对配置。在已授权的引擎和账号中选择符合要求的配置。

## 修改已有 agent 的模型

openCode、dsh、Pi 或 Freehand 从当前 Provider 返回的目录选择 `model_id`。先查 `agents.controls`，仅在目标模型的 `reasoning_efforts` 列出相应值时修改强度。用户选择低延迟时可用 `low` 减少推理，复杂任务可能受影响。用 `default` 恢复客户端默认行为。共享订阅创建时省略强度，若模型支持调整，读回的 `execution.reasoning_effort` 为 `default`。模型和强度已匹配时 `pending_execution` 为空，无需再次提交。当前轮次及其工具续写保留原设置，下一条输入应用选择并保留历史。

```json
{"action":"update_controls","tab_id":"<目标 agent ID>","request_id":"<新的请求 ID>","execution":{"reasoning_effort":"low"}}
```

```json
{"action":"update_controls","tab_id":"<目标 agent ID>","request_id":"<新的请求 ID>","execution":{"model_id":"<可用模型 ID>"}}
```

用 `agents.controls`（备用命令 `tab-controls`）查询目标当前绑定的模型目录和执行设置。从 `list-tabs` 确认目标，当前 agent 直接用 `capabilities` 返回的 `source_tab_id`。响应里的 `can_update` 标明是否可修改，`supported` 标明可修改的参数。比较 `execution` 与 `pending_execution` 可以区分现有设置和待应用设置。修改自己 agent 的 Fast 时使用该账号目录返回的 `service_tiers` ID。独立 Codex 账号通过已经绑定的引擎应用设置。

```sh
python3 scripts/platform_api.py list-tabs
python3 scripts/platform_api.py tab-controls -- "$target_tab_id"
# 确认目标目录支持此组合后，按资源分配原地更新。
python3 scripts/platform_api.py update-tab-controls --request-id="$request_id" \
  --model-id gpt-6.2-sol --reasoning-effort high --service-tier default -- "$target_tab_id"
```

- `--model-id`、`--reasoning-effort`、`--service-tier` 可单独或组合提交，再用 `tab-controls` 核对生效设置。
- 省略参数时沿用原设置。变更时按目标模型支持的选项指定配置。
- `applied` 表示运行时已接受设置，后续模型请求使用新设置，已发出的模型请求继续运行。Claude Harness 在下一次 SDK 查询启动时使用新模型。`saved` 表示等待恢复时应用，`submitted` 表示等待原生确认。用 `tab-controls` 查看最新设置。`unsupported` 表示该 Agent 无此能力，`rejected` 带具体原因，`unknown` 时查询原操作和当前设置。结果待确认时保留原会话，也保留原请求 ID。
- 一次修改多个 agent 时逐个查询，每个目标使用独立请求 ID，并汇总实际回执。先核对设置再按用户要求继续派单。

HTTP 接口是 `GET /tabs/{tab_id}/controls` 和 `POST /tabs/{tab_id}/controls`。写请求包含 `request_id` 和 `execution`，后者接受 `model_id`、`reasoning_effort` 和 `service_tier`。回执与权限范围详见 [平台身份与 API](access.md)。

## 切换已有 Codex agent 的账号

用 `agents.list` 查项目的 agent，有 `next_cursor` 时继续翻页。用显示名称 `name` 或系统账号名 `system_username` 取得唯一的环境 `id`，选择启用且 `can_control: true` 的环境。服务端在迁移前和切换绑定前确认原生会话空闲。

1. 用 `agents.environments` 传 `tab_id`，读取当前账号 `current`、原生会话 `native_id` 和可选账号。只处理 `can_switch: true` 且 `current` 与目标不同的 agent。
2. 用 `agents.switch_environment` 传 `tab_id`、独立的 `request_id`、目标 `environment_id` 和刚读到的 `native_id`（填在 `expected_native_id`）。平台校验原模型和推理强度，验证历史副本后再切换绑定。用户同时要求调整模型时用 `agents.environments` 加目标 `environment_id` 读取模型选项，再同时传 `model` 和 `effort`。`provider` 用于区分目标模型来源。
3. 查看每项的 `result.status`。`applied` 后复核绑定，`unchanged` 表示已绑定目标账号。`rejected` 带原因。目标不支持原配置时先确认用户需要的替代配置。结果未知时用 `agents.operation` 查原 `request_id` 并读取当前绑定。批量结果有 `truncated:true` 时可用对应回执读取完整的权限诊断。

平台按目标协议和模型已明确拒绝的类型处理迁移副本中的推理项与工具声明。对话正文、工具调用和结果随会话迁移，完整记录可在原会话查看。新发现的兼容限制在后续迁移时生效。

跨系统账号要能进入工作目录、读取历史附件并写入此 agent 的 `artifacts`。收到权限诊断时由部署管理员核对报错用户和路径的有效 ACL，针对该路径修复。

Python 备用命令如下。凭据由平台提供。

```sh
python3 scripts/platform_api.py tab-environments -- "$target_tab_id"
python3 scripts/platform_api.py switch-tab-environment --request-id="$request_id" \
  --environment-id="$target_environment_id" --expected-native-id="$native_id" -- "$target_tab_id"
```

显式调整模型时可给第一条命令加 `--environment-id` 查看目标目录，再给换号命令同时加 `--model`、`--effort`。目标目录返回最近采集时间 `checked_at`、`default_model` 和 `state`。状态为 `pending` 时等待下一次后台采集。

## 新建子 agent

先查 `GET /api/projects` 的 `tool_access`、可用引擎及 `launch_providers`。示例 `{"action":"create","request_id":"verify-01","project_id":"PROJECT_ID","name":"验收","execution":{"agent_id":"codex","environment_id":"ACCOUNT_ID"}}`。按回执核对 `applied_execution`，切换引擎时不会继承其他引擎的账号。 新建 Codex 子 agent 时显式填写 `execution`，按预算选择模型、推理强度与速度。遇到额度不足或绑定不可用时报告阻塞，保持本次派发的 Provider 和账号不变。

先调用 `agents.execution_options` 核对可用配置，需要额度时加 `include_quota: true`。响应的 `source_execution` 报告当前 agent 的 `agent_id` 和 `environment_id`，`environments` 只包含该环境可用的选项。每个模型列出 `model_id`、`reasoning_efforts` 和 `service_tiers`。

```sh
python3 scripts/platform_api.py execution-options
python3 scripts/platform_api.py execution-options --include-quota
```

- 额度影响派发时查看该账号的 `status`、`observed_at`、`windows` 中的 `remaining_percent` 和 `resets_at`。额度读数未知且预算要求明确时报告缺少的读数。
- 发送创建请求后用回执的 `applied_execution` 核对绑定、模型、推理强度和速度。只有配置确认符合要求后才继续派工。

例如复杂的 Codex 排查任务可在确认当前 Provider 支持后使用以下配置。较简单的任务按可用选项下调模型或推理强度。

```sh
: "${request_id:?先生成并记录本次请求 ID}"
python3 scripts/platform_api.py create-tab <<JSON
{
  "request_id": "$request_id",
  "name": "复杂问题根因排查",
  "execution": {"model_id": "gpt-6.2-sol", "reasoning_effort": "high", "service_tier": "default"}
}
JSON
```

选择 Luna 且任务需要 `max` 时确认当前 Provider 支持后使用以下 `execution`。复用已有子 agent 时可按同一组合原地更新。

```json
{"model_id": "gpt-6-luna", "reasoning_effort": "max", "service_tier": "default"}
```

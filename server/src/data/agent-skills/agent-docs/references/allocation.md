# 选择执行配置

## 资源分配

遵守用户指定的模型、账号和预算。沿用已有 agent 的设置可直接派工。新建时省略 `execution` 使用启动默认值。已知目标和可用配置时直接提交，按回执判断是否生效。

## 新建子 agent

项目 agent 默认沿用当前引擎和账号。新会话使用该账号的启动默认值，父 agent 在会话中调整过的模型、强度和速度未必会沿用。[创建示例与回执](lifecycle.md#创建并交付任务)。

- 指定其他授权引擎或账号时传 `execution.agent_id` 和 `execution.environment_id`。切换引擎时不会带入原引擎账号。需要查找目标项目的引擎与账号时查看项目的 `tool_access` 和 `launch_providers`。
- openCode、dsh、Pi 和 Freehand 可仅传 `execution.reasoning_effort`，前提是该账号默认模型支持这个档位。也可指定 `model_id`。Codex 创建时指定强度或速度需同时传 `model_id`。Claude 只接受模型选择。
- 需要了解当前项目 agent 所绑定账号的可用配置时，用 `agents.execution_options`。查看 `source_execution`、`environments[].default_model_id`（如有）及对应模型的 `reasoning_efforts`、`service_tiers`。需要额度才加 `include_quota:true`，读数未知时保留未知。

例如，默认模型支持 `medium` 且任务要求该强度时，可直接创建并发送首条任务。

```json
{"action":"create","request_id":"check-01","name":"问题复现","execution":{"reasoning_effort":"medium"},"initial_message":"复现问题并回传最小示例。"}
```

## 修改已有 agent 的模型

直接调用 `agents.update_controls`，在 `execution` 中给出需要修改的 `model_id`、`reasoning_effort` 或 `service_tier`。每个目标使用独立请求 ID。原生会话和账号保持不变，已发出的模型请求继续运行。

```json
{"action":"update_controls","tab_id":"<目标 agent ID>","request_id":"change-01","execution":{"model_id":"<可用模型 ID>"}}
```

需要查可用选项或核实结果时，用 `agents.controls`。查看 `can_update`、`supported` 和目标模型的选项。对比 `execution` 和 `pending_execution` 区分当前和待应用设置。支持 `default` 的推理强度可用它恢复原生默认行为。

- `applied` 表示运行时已接受设置。Claude Harness 在下一次 SDK 查询时使用新模型。openCode、dsh、Pi 和 Freehand 在下一轮应用选择，当前轮工具续写沿用原设置。
- `saved` 等待恢复时应用，`submitted` 等待原生确认。需要依赖新配置时先确认生效。
- `unsupported` 表示无此能力，`rejected` 带原因。`unknown` 时用原 `request_id` 查 `agents.operation` 和当前设置，避免重复提交。

备用命令对应 `GET /tabs/{tab_id}/controls` 和 `POST /tabs/{tab_id}/controls`。写请求包含 `request_id` 和 `execution`。回执与权限范围见[平台身份与 API](access.md)。

```sh
python3 scripts/platform_api.py update-tab-controls --request-id="$request_id" --model-id "$model_id" -- "$target_tab_id"
python3 scripts/platform_api.py tab-controls -- "$target_tab_id"
```

## 切换已有 agent 的账号

先查 `agents.environments`。仅当 `preserve_settings=true` 时才能省略模型和强度。Claude 切换 Provider 会新开会话并归档旧对话，传目录里的 `model` 和空字符串 `effort`。先核对 `history_mode`。目标模型记录带 `provider` 时，显式选模型要原样传回该字段，不能根据选择器类型省略。选择 `fresh` 会新开对话，`copy` 复制并验证原生历史，`full` 要求管理员本人持有可写会话并完整迁移公开历史，超限时保留原绑定。openCode、dsh、Pi 和 Freehand 换号时明确传目标模型和强度，无强度时传空字符串。换号完成后记录 `history_id` 与 `previous_conversation_deletion`。验证过的原生副本沿用同一归档，其他模式先归档再清理。失败时按旧记录重试清理，避免重复切换。若需简要迁移或清空历史，按 [切换引擎](engine.md) 操作。

以下以 Codex 复制历史为例。

目标 ID 未知时用 `agents.list` 查找。用显示名称 `name` 或系统账号名 `system_username` 取得唯一的环境 `id`，选择启用且 `can_control: true` 的环境。将返回的 `id` 原样传给 `environment_id`，例如 `provider:example`，不要传显示名称、`.` 或 `..`。服务端在迁移前和切换绑定前确认原生会话空闲。

1. 用 `agents.environments` 传 `tab_id`，读取当前账号 `current`、原生会话 `native_id` 和可选账号。只处理 `can_switch: true` 且 `current` 与目标不同的 agent。
2. 用 `agents.switch_environment` 传 `tab_id`、独立的 `request_id`、目标 `environment_id` 和刚读到的 `native_id`（填在 `expected_native_id`）。平台校验原模型和推理强度，验证历史副本后再切换绑定。用户同时要求调整模型时用 `agents.environments` 加目标 `environment_id` 读取模型选项，再同时传 `model` 和 `effort`。`provider` 用于区分目标模型来源。
3. 查看每项的 `result.status`。`applied` 后复核绑定，`unchanged` 表示已绑定目标账号。`rejected` 带原因。目标不支持原配置时先确认用户需要的替代配置。结果未知时用 `agents.operation` 查原 `request_id` 并读取当前绑定。批量结果有 `truncated:true` 时可用对应回执读取完整的权限诊断。

平台按目标协议和模型已明确拒绝的类型处理迁移副本中的推理项与工具声明。对话正文、工具调用和结果随会话迁移，可在新绑定中查看。新发现的兼容限制在后续迁移时生效。

跨系统账号要能进入工作目录、读取历史附件并写入此 agent 的 `artifacts`。收到权限诊断时由部署管理员核对报错用户和路径的有效 ACL，针对该路径修复。

Python 备用命令如下。凭据由平台提供。

```sh
python3 scripts/platform_api.py tab-environments -- "$target_tab_id"
python3 scripts/platform_api.py switch-tab-environment --request-id="$request_id" \
  --environment-id="$target_environment_id" --expected-native-id="$native_id" -- "$target_tab_id"
```

显式调整模型时可给第一条命令加 `--environment-id` 查看目标目录，再给换号命令同时加 `--model`、`--effort`。目标目录返回最近采集时间 `checked_at`、`default_model` 和 `state`。状态为 `pending` 时等待下一次后台采集。

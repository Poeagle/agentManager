# 平台身份、授权和 API

平台新建 agent 时记录创建人、项目和 agent ID。支持的运行时在启动时自动获得这项技能的名称和入口，以及供客户端读取的 agent 凭据。技能正文只在 Agent 决定使用时读取。

```sh
python3 scripts/platform_api.py capabilities
```

客户端自动使用平台注入的本地 API 地址与会话凭据。命令需要位置参数 ID 时把选项放在 `--` 前面、把 ID 放在 `--` 后面，兼容以连字符开头的 ID。这个命令不需要任何认证参数。凭据留在运行时，禁止打印、读取给用户看或塞入任务消息。只向平台指定的地址发请求。

如果客户端报告「当前运行时未提供 Agent Manager 协作连接」，请求尚未到达平台。受管 Codex 在新建、订阅重连、读取设置和换号恢复时使用当前 agent 的凭据。旧线程已加载且缺少连接时，可由另一个有权控制该 agent 的入口在其空闲无排队时，先查 `agents.environments`，再用 `session.switch_environment` 传原账号的 `environment_id` 和 `expected_native_id` 复制并核验历史。省略模型和强度可保留原设置。同账号调用 `agents.switch_environment` 仅返回 unchanged。核对新绑定和旧历史，恢复后用 `agents.whoami` 或 `capabilities` 核实身份。仅对明确未受理的消息补投。定时触发本身不授予渠道派工权限。

`GET /capabilities` 返回当前有效的 `user`、`source_tab_id`、`parent_tab_id`、`project_id`、`operations` 和 `limits`。`parent_tab_id` 标明创建当前子 agent 的父 agent，直接创建的根 agent 返回 `null`。其中的用户就是平台记录的创建人。服务器每次请求重新检查账户、项目、agent 可用性和操作权限。所有写操作按这个身份执行。用户切换浏览器账户与已有 agent 的创建人是两回事。关闭 agent 或撤销授权后，旧 agent 凭据失效。

agent 协作读取需要 Agent API 读权限，协作写入需要对应写权限。通用调用承接当前平台用户，授权与资源校验由原接口执行。平台会根据 Agent 的适配能力列出操作和执行配置。配置变更、跨项目授权、对外发送等工作仍分别使用项目原有流程。收到授权失败时子 Agent 把具体受阻操作回传父 Agent，由协调 Agent 判断是否需要用户决定。当前运行时没有注入协作能力时，仅使用已获授权的当前会话能力。

## 分层权限与分享

用 `platform_api.discover` 查 `user.features`，核对参数后通过 `platform_api.call` 调用。先读 `GET /api/rbac/me` 的 `features` 和 `feature_limits`。`GET /api/rbac/users/:id/features` 需要用户和角色查看权，返回个人 `feature_limits`、角色 `role_limits`、生效 `effective_limits` 和基础 `permissions`。多角色基础授权取最高，功能限制取最严。受限操作返回 403，当前身份不可见的目录项返回 404。

例如用户要求只允许某成员查看 Git，先读取个人限制，保留其他项并把 `git` 设为 `read`。用 `PUT /api/rbac/users/:id/features` 提交 `path_params` 中目标 `id`、唯一 `request_id` 和完整 `body`，原限制为空时可用 `{"feature_limits":{"git":"read"}}`。写入需要用户查看和角色修改权。清除单项时移除对应键，空对象清除全部个人限制。管理员目标返回 409，无效键或级别返回 400。创建或更新自定义角色也可提交 `feature_limits`，更新时省略会保留已有设置。

用 `GET /api/users/:id/codex-environments` 查询各引擎注册的可独立授权环境，需用户和设置查看权。路径保留历史名称，以每行的 `agent_id` 判断归属。例如调用 `user.codex_accounts`，传 `path_params: {"id":"<用户 ID>"}`。共享 Key 按 `key_group_id` 合并展示，缺失时按 `id` 单列。用 `source_agent_id` 区分绑定来源，逐条核对 `access`、`effective` 与 `can_control`。修改时使用 `grant_id` 指向的原绑定，缺失时用本行 `id`，不能按组推断授权。直接提交带有 grant_id 的转发行自身 ID 将返回 400。同路径 `PUT`（`user.update_codex_accounts`）需用户和设置修改权，额外角色还需角色修改权。仅提交变更项，例如 `{"entries":[{"id":"native","access":"use"}]}`。`inherit` 继承，`deny` 禁止，`use` 仅使用，`allow` 允许使用和控制。

平台功能角色、项目权限、agent 直授和 Engine 使用权共同决定最终权限。项目与 agent 级别为 `read < write < delete`，项目级别限制直授上限。项目可写时创建者可删除自己的普通 agent。成员需有项目和 Engine 权限。创建者或管理员查 `agent.access` 和 `agent.grant`，用 `GET /api/sessions/:id/access` 查看候选成员、授予级别、有效级别、授权人和时间。用 `PUT /api/sessions/:id/access/:userId` 授权，`DELETE` 撤销。变更写入事件历史。

`requires_review=true` 时，仅创建者可以首次分享已确认的 `shared_history` 正文（1 至 32000 字符）。接收者用返回的 `shared_session_id` 读取 `GET /api/sessions/:id` 的 `shared_history`。有写权限者用 `POST /api/sessions/:id/resume` 发送 `initial_input` 启动独立对话。个人记忆、Skill、原生上下文和附件留在原会话，删除权限仅适用于独立对话。调整级别时省略正文，换正文先撤销再分享。409 时重新读取授权和会话状态。按人授权和匿名链接分别管理，已加载个人知识的原会话仅支持按人分享摘录。

```json
{"action":"call","endpoint_id":"PUT /api/sessions/:id/access/:userId","path_params":{"id":"原 agent ID","userId":"成员 ID"},"body":{"level":"read","shared_history":"已确认的评审结论"},"request_id":"share-history-1"}
```

项目授权由项目所有者、管理员或具备 `project_access` 写权限的人管理。接口为 `GET /api/projects/:id/access`、`PUT /api/projects/:id/access/:userId` 和 `DELETE /api/projects/:id/access/:userId`。写入体包含 `access_level`（`read`、`write`、`delete` 或 `null`）、`can_session`、`can_terminal` 与 `session_clients`。`can_terminal` 是程序执行权限。只读项目不能创建会话、运行程序或写入文件和 Git。Agent 环境的“可使用”允许托管会话；“可控制”还允许账号级控制。撤销环境使用权会停止该用户在该环境运行的会话；已结束的本人记录仍可读取和删除。

## agent 共享链接

在对话顶部工具栏点击「章节目录」右侧的链条图标「共享链接」，在有效链接表格上方点击「新增链接」。窄屏对话顶部也有链条图标。具备 agent 写权限的创建者或管理员可创建、撤销链接。有效链接可以按权限、短 ID 和到期时间核对。接收方可通过浏览器直接打开链接。只读允许查看该 agent 的基本信息和当前对话正文。可提问另允许将文本送到原 Agent 会话，由现有发送保护校验。会话结束或当前无法接收时仍可阅读。发送请求返回明确拒绝时可按原因处理。接收结果未知时先检查对话再决定是否重发。

使用 `platform_api.call` 或 `call-api` 调用 `GET /api/sessions/:id/share-links` 列出有效链接。创建请求包含 `permission`（`read` 或 `ask`）与未来 30 天内的 `expires_at`（UTC Unix 毫秒）。用 `call-transport --output` 保存一次性响应，禁止把凭据写入日志。前端站点地址与响应的 `link.share_path` 组成共享链接。使用 `DELETE /api/sessions/:id/share-links/:linkId`，在 `path_params` 中传入 `id`、`linkId`，随通用写入请求提供 `request_id`。到期和撤销后请求即失效，服务每小时回收过期记录。

确认目标与共享权限后，将 `AGENT_ID` 设为实际 ID，在私有目录中选择未占用的输出文件。下例从执行时起只读共享 24 小时，按授权调整期限。

```sh
python3 - "${AGENT_ID:?请先设置目标 agent ID}" <<'PY' | python3 scripts/platform_api.py call-transport --output ./tab-share.json
import json, sys, time
expires = time.time_ns() // 1_000_000 + 24 * 60 * 60 * 1000
print(json.dumps({"endpoint_id": "POST /api/sessions/:id/share-links",
                  "path_params": {"id": sys.argv[1]},
                  "body": {"permission": "read", "expires_at": expires}}))
PY
```

执行前把示例的到期时间替换为有效的未来时间。收件人在共享页可以读取对话、预览图片和下载附件，可提问链接还可以发送文本。共享页使用 `Authorization: Bearer <link token>` 访问 `GET /api/tab-share`，读取 `theme`、分页正文及附件的 `id`、名称和类型。点击附件时共享页使用同一个链接凭据调用 `GET /api/tab-share/attachment`，并通过 `X-Tab-Share-Attachment` 提交对应的 `id`。附件不存在、属于其他链接或链接已失效时返回 404。可提问的共享页通过 `POST /api/tab-share/input` 发送文本。自动注入的上下文及上次会话的接续摘要仅供原会话使用。

查询或调整权限后读回受影响的授权和有效权限。被拒绝时核对登录身份、项目和资源范围，记录缺少的授权及可继续的操作。

通用调用见[平台 API](api.md)，协作命令见[客户端对照](cli.md)。

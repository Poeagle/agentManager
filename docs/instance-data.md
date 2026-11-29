# 实例数据目录标准

平台数据根目录是运行实例配置的 `AGENTMANAGER_DB_PATH` 所在目录。开发和生产分别使用自己的数据根目录。当前开发实例使用 `/home/xlli/ymchen/.agentmanger-dev/`。默认生产路径为运行账号的 `~/.agentmanager/`。

| 数据归属 | 数据位置 | 保存格式 |
|---|---|---|
| 平台业务状态 | `agentmanager.db` | SQLite 保存用户、权限、项目登记、标签和原生会话绑定、任务、通知、配置和会话统计。`-wal` 和 `-shm` 由 SQLite 管理。 |
| 标签页对话归档 | `tab-memory/<标签页 ID>/conversation.md` | 用户消息、Progress 和 Final 追加到同一个 Markdown 文件。`index.json` 保存时间、消息编号和增量位置。 |
| 项目共享记忆与 Skill | `knowledge/projects/<项目 ID>/` | `memory/<条目 ID>.md` 和 `skills/<Skill ID>/SKILL.md` 保存当前正文。Skill 目录可带 `references/`、`scripts/` 等文件。`index.json` 保存变更编号、来源、回执和最近一次卡片的高亮位置。 |
| 平台共享记忆与 Skill | `knowledge/platform/` | 使用同一目录结构和索引格式。平台发布后对所有项目的授权标签页可用。 |
| 平台附件 | `attachments/` | 原始文件，按项目存放。部署可以用 `AGENTMANAGER_ATTACHMENTS_DIR` 指向独立存储。 |
| 内置与下载 Skill | `platform-skills/` | `builtin/.claude/skills/` 和 `personal/<账号 ID>/.claude/skills/` 下的独立文件。 |
| 平台密钥、绑定与衍生文件 | 数据根目录下的受控密钥文件及 `shared-resource-keys/`、`codex-bindings/`、`account-history/`、`usage-csv/` 等 | 使用原服务管理的文件和权限。密钥与对应配置使用同一备份边界。 |
| 本机运行态 | `codex-engine/`、`codex-providers/`、`account-tunnels/` 等运行目录 | Unix socket 等由服务创建，升级和迁移时核对其进程归属。 |
| Codex、Claude 原生历史 | Codex 的 `$CODEX_HOME/sessions/`、`archived_sessions/`，Claude 的 `~/.claude/projects/` | Agent 原生格式，跟随各自的账号、Provider 或远程环境。平台通过适配器读取。 |
| 项目源码、用户共享资料和外部凭据 | 项目登记路径及用户配置的授权目录 | 按项目和外部系统原有规则管理。 |

旧目录首次访问时会迁到固定路径。升级前已存在的目录和旧版草稿移入对应作用域的 `.legacy/`，用于保留原始文件和恢复未发布草稿。后续更新覆盖固定路径，不向 `.legacy/` 写入副本。

新增平台持久化文件在数据根目录下使用按职责命名的子目录。会话内容用稳定的标签页 ID 归属，禁止用用户填写的标签名直接构造路径。平台配置和索引与大段用户正文分别保存。对外读取走平台鉴权，使用范围限制和分页。

迁移开发数据时，先用 SQLite 在线备份与文件副本搭建临时实例，验证后再停旧服务做最后同步。将 `tab-memory/` 和 `knowledge/` 各自连同索引和正文作为整体备份。生产实例独立运行。旧路径可作为兼容入口保留，以继续解析数据库或历史中已有的绝对附件路径。

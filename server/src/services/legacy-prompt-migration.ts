import { getDb } from '../db/index.js';
import { writeKnowledge, type KnowledgeScope, type KnowledgeSource } from './shared-knowledge.js';

const migrationKey = 'legacy_prompt_settings_migrated';

type LegacyResources = {
  user_id: string;
  directory: string;
  scope_path: string;
  env_file: string;
  instructions: string;
};
type LegacyProject = {
  id: string;
  owner_id: string | null;
  session_prompt: string | null;
  openclaw_prompt: string | null;
};

async function importMemory(scope: KnowledgeScope, source: KnowledgeSource, id: string, title: string, description: string,
  keywords: string[], content: string, reason: string) {
  let remaining = content.trim();
  for (let part = 1; remaining; part++) {
    // Split at a line boundary when possible. Keep UTF-16 surrogate pairs together on long lines.
    const limit = Math.min(remaining.length, 2200);
    const boundary = remaining.lastIndexOf('\n', limit);
    const end = limit < remaining.length && boundary > 1100 ? boundary
      : /[\uD800-\uDBFF]/.test(remaining[limit - 1]) ? limit - 1 : limit;
    const itemId = part === 1 ? id : `${id}-${part}`;
    await writeKnowledge(scope, {
      request_id: `migrate-${itemId}`, operation: 'write', kind: 'memory', item_id: itemId, base_revision: 0,
      title: part === 1 ? title : `${title}（续 ${part}）`,
      description, keywords, content: remaining.slice(0, end), reason, startup: true,
    }, source);
    remaining = remaining.slice(end).trimStart();
  }
}

/** Runs before the API opens. Replayed writes keep their existing revision after an interrupted startup. */
export async function migrateLegacyPromptSettings() {
  const db = getDb();
  if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(migrationKey)) return;

  const resources = db.prepare(`SELECT user_id, directory, scope_path, env_file, instructions
    FROM user_shared_resources WHERE enabled = 1 AND env_file <> ''`).all() as LegacyResources[];
  for (const { user_id, directory, scope_path, env_file, instructions } of resources) {
    await importMemory({ scope: 'private-platform', userId: user_id }, { user_id },
      'legacy-shared-resource-usage', '共享工作目录与外部服务凭据用法',
      '在原配置适用的项目使用共享目录或访问外部服务时阅读。',
      ['共享目录', '.env', '凭据', '外部服务'],
      [
        `共享工作目录：${directory}`,
        `凭据文件：${env_file}`,
        `适用范围：原配置限于目录 ${scope_path} 及其下原账号有权使用的项目。访问服务前由本地程序按需读取凭据文件，仅传递任务所需的值。`,
        instructions,
      ].join('\n\n'),
      '从已启用的个人共享资源配置迁移目录和用法。');
  }

  const projects = db.prepare(`SELECT id, owner_id, session_prompt, openclaw_prompt FROM projects
    WHERE trim(COALESCE(session_prompt, '')) <> '' OR trim(COALESCE(openclaw_prompt, '')) <> ''`).all() as LegacyProject[];
  for (const { id, owner_id, session_prompt, openclaw_prompt } of projects) {
    const content = [
      '以下是旧项目设置中保存的内容，供整理项目知识时查阅。',
      ...(session_prompt?.trim() ? [`## Session Prompt\n\n${session_prompt.trim()}`] : []),
      ...(openclaw_prompt?.trim() ? [`## OpenClaw Session Prompt\n\n${openclaw_prompt.trim()}`] : []),
    ].join('\n\n');
    await importMemory({ scope: 'project', projectId: id }, { user_id: owner_id ?? 'platform-migration', project_id: id },
      'legacy-project-session-prompts', '旧项目会话提示词', '整理旧项目设置里的 Session Prompt 或 OpenClaw Session Prompt 时阅读。',
      ['项目设置', 'Session Prompt', 'OpenClaw'], content, '从已退役的项目提示词字段保留原文。');
  }

  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(migrationKey, '1');
}

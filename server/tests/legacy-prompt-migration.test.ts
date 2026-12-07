import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { migrateLegacyPromptSettings } from '../src/services/legacy-prompt-migration.js';
import { getKnowledge, knowledgeStartupCatalog, listKnowledge, writeKnowledge } from '../src/services/shared-knowledge.js';
import { privateResourcePath } from '../src/services/shared-resources/path-guard.js';
import { createTestDatabase } from './helpers/database.js';

it('moves usage instructions to their owners and preserves old project prompts and credential protection', async () => {
  const fixture = createTestDatabase();
  try {
    const owner = createUser({ username: 'owner', password: 'fixture-password' }).id;
    const other = createUser({ username: 'other', password: 'fixture-password' }).id;
    const env = join(fixture.dir, '.company-env');
    writeFileSync(env, 'TOKEN=credential-fixture\n', { mode: 0o600 });
    const old = getDb().prepare(`INSERT INTO user_shared_resources
      (user_id,directory,scope_path,env_file,instructions,enabled) VALUES (?,?,?,?,?,?)`);
    old.run(owner, fixture.dir, fixture.dir, env, 'Read DDB_MANAGER_PASSWORD only when needed.', 1);
    old.run(other, fixture.dir, fixture.dir, join(fixture.dir, '.other-env'), 'Previously disabled instructions.', 0);
    getDb().prepare('INSERT INTO projects (id,name,path,owner_id,session_prompt,openclaw_prompt) VALUES (?,?,?,?,?,?)')
      .run('project', 'Project', fixture.dir, owner, 'Legacy session note', 'Legacy OpenClaw note');

    await migrateLegacyPromptSettings();
    await migrateLegacyPromptSettings();
    const personal = { scope: 'private-platform', userId: owner } as const;
    const entries = await listKnowledge(personal, { kind: 'memory', limit: 10 });
    expect(entries).toHaveLength(1);
    const note = await getKnowledge(personal, 'memory', entries[0].id);
    expect(note?.content).toContain('Read DDB_MANAGER_PASSWORD only when needed.');
    expect(note?.content).toContain(env);
    expect(note?.content).not.toContain('credential-fixture');
    await writeKnowledge(personal, {
      item_id: entries[0].id, operation: 'write', kind: 'memory', request_id: 'owner-edit',
      base_revision: 1, title: entries[0].title, description: entries[0].description,
      keywords: entries[0].keywords, startup: true, content: 'Owner edited the imported instructions.', reason: 'Test user edits',
    }, { user_id: owner });
    // Simulate a restart after the file writes committed and before the SQLite receipt was stored.
    getDb().prepare("DELETE FROM settings WHERE key = 'legacy_prompt_settings_migrated'").run();
    await migrateLegacyPromptSettings();
    expect((await getKnowledge(personal, 'memory', entries[0].id))?.content).toBe('Owner edited the imported instructions.\n');

    expect((await knowledgeStartupCatalog('another-project', owner)).titlesByScope['private-platform']).toEqual([entries[0].title]);
    expect((await knowledgeStartupCatalog('another-project', other)).titlesByScope['private-platform']).toBeUndefined();
    const project = { scope: 'project', projectId: 'project' } as const;
    const [legacy] = await listKnowledge(project, { kind: 'memory', limit: 10 });
    expect((await getKnowledge(project, 'memory', legacy.id))?.content).toContain('Legacy OpenClaw note');
    expect((await getKnowledge(project, 'memory', legacy.id))?.content).toContain('Legacy session note');
    expect((await knowledgeStartupCatalog('different-project', owner)).titlesByScope.project).toEqual([]);
    expect(privateResourcePath(env)).toBe(true);
    expect(privateResourcePath(fixture.dir, true)).toBe(true);
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=credential-fixture\n');
  } finally {
    fixture.cleanup();
  }
});

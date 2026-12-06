import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db/index.js';
import { createUser } from '../src/auth.js';
import { readConversation } from '../src/services/conversation-reader.js';
import { backfillTabConversationMemory } from '../src/services/tab-conversation-memory.js';
import { tabStoragePath } from '../src/services/tab-storage.js';
import { createTestDatabase } from './helpers/database.js';

vi.mock('../src/services/conversation-reader.js', () => ({ readConversation: vi.fn() }));

describe('agent conversation archive migration', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let userId: string;

  beforeEach(() => {
    database = createTestDatabase();
    userId = createUser({ username: 'archive-test-owner', password: 'test-only-password' }).id;
    const project = join(database.dir,'project');
    mkdirSync(project);
    getDb().prepare('INSERT INTO projects (id, name, path) VALUES (?,?,?)')
      .run('archive-test-project', 'Archive test', project);
    vi.mocked(readConversation).mockReset().mockImplementation(async session => ({
      available: session.native_session_id !== 'missing',
      generation: 'archive-test-generation',
      reset: false,
      has_more: false,
      messages: session.native_session_id === 'readable'
        ? [{ id: 'first-message', role: 'user', text: 'Public transcript fixture', timestamp: '2026-11-30T00:00:00Z' }]
        : [],
      statistics: [],
      metadata: null,
      cache_drops: [],
    }));
  });

  afterEach(() => database.cleanup());

  function addTab(id: string, nativeId: string | null, mode = 'session') {
    getDb().prepare(`INSERT INTO sessions (id,project_id,created_by_user_id,task,status,mode,agent_id,native_session_id)
      VALUES (?,'archive-test-project',?,'Archive migration fixture','completed',?,'codex',?)`)
      .run(id, userId, mode, nativeId);
  }

  it('archives readable dialogue once and accounts for empty and missing sources', async () => {
    addTab('readable-terminal', 'readable', 'terminal');
    addTab('missing-tab', 'missing');
    addTab('empty-tab', 'empty');
    addTab('unbound-tab', null);

    expect(await backfillTabConversationMemory()).toEqual({
      saved: 1, empty: 1, unavailable: 1, failed: 0, changed: 0, unbound: 1, unowned: 0,
    });
    const archive = join(tabStoragePath('readable-terminal'), 'conversation.md');
    expect(readFileSync(archive, 'utf8')).toContain('Public transcript fixture');
    expect(existsSync(join(tabStoragePath('missing-tab'), 'conversation.md'))).toBe(false);
    expect(existsSync(join(tabStoragePath('empty-tab'), 'conversation.md'))).toBe(false);
    expect(existsSync(join(tabStoragePath('unbound-tab'), 'attachments'))).toBe(true);
    expect(existsSync(join(tabStoragePath('unbound-tab'), 'artifacts'))).toBe(true);
    vi.mocked(readConversation).mockClear();
    expect(await backfillTabConversationMemory()).toBeUndefined();
    expect(readConversation).not.toHaveBeenCalled();
  });

  it('discards a page if its agent changes native identity during the read', async () => {
    addTab('changed-tab', 'readable');
    vi.mocked(readConversation).mockImplementationOnce(async () => {
      getDb().prepare("UPDATE sessions SET native_session_id='replacement' WHERE id='changed-tab'").run();
      return {
        available: true, generation: 'generation', reset: false, has_more: false,
        messages: [{ id: 'old', role: 'user', text: 'Previous binding', timestamp: null }],
        statistics: [], metadata: null, cache_drops: [],
      };
    });

    expect(await backfillTabConversationMemory()).toMatchObject({ changed: 1, saved: 0 });
    expect(existsSync(join(tabStoragePath('changed-tab'), 'index.json'))).toBe(false);
  });
});

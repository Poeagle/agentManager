import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { copyFile, link, lstat, open, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { assertOutsideProjects, canonicalStoragePath, isProjectAttachment } from './attachment-storage.js';

export const legacyTabStorageRoot = () => join(dirname(resolve(config.dbPath)), 'tab-memory');

function contains(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

export function tabStorageRoot(): string {
  const path = canonicalStoragePath(process.env.AGENTMANAGER_TAB_STORAGE_DIR?.trim() || legacyTabStorageRoot());
  if (contains(path, canonicalStoragePath(config.dbPath))) throw Error('agent 存储目录不能包含平台数据库');
  return path;
}

function tabPathComponent(id: string) {
  if (!/^[\w-]{1,100}$/.test(id)) throw Error('无效的 agent 标识');
  return id;
}

export const tabStoragePath = (id: string) => join(tabStorageRoot(), tabPathComponent(id));

function ensureDirectory(path: string, mode: number, recursive = false) {
  mkdirSync(path, { mode, recursive });
}

function ensureChildDirectory(path: string, mode = 0o770) {
  try { ensureDirectory(path, mode); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (!lstatSync(path).isDirectory()) throw Error('agent 存储目录无效');
}

// Platform workspaces are independent of the configurable attachment/archive store.
export function superAgentWorkspaceRoot(): string {
  return join(realpathSync(dirname(resolve(config.dbPath))), 'workspaces');
}

// SDK rollouts are private platform data. The ordinary account scanner must
// not import them a second time alongside the gateway's subscription receipts.
export function sdkWorkspace(account: string, key: string) {
  const root = superAgentWorkspaceRoot();
  const api = join(root, 'api');
  const workspace = join(api, tabPathComponent(account));
  const cwd = join(workspace, tabPathComponent(key));
  const logs = join(api, '.sessions');
  const sessions = join(logs, account);
  ensureChildDirectory(root, 0o710);
  for (const path of [api, workspace, cwd, logs, sessions]) ensureChildDirectory(path, 0o700);
  return { workspace, cwd, sessions };
}

export function ensureSuperAgentWorkspace(id: string): string {
  const root = superAgentWorkspaceRoot();
  const path = join(root, tabPathComponent(id));
  const storage = tabStorageRoot();
  if (contains(root, storage) || contains(storage, root)) throw Error('工作目录与 agent 存储目录必须独立');
  ensureChildDirectory(root, 0o710);
  ensureChildDirectory(path);
  if (realpathSync(path) !== path) throw Error('工作目录不可用');
  return path;
}

// Existing agents keep their platform IDs and files. Never move older deliverables.
export function prepareSuperAgentWorkspaces() {
  const rows = getDb().prepare(`
    SELECT COALESCE(c.session_id, c.id) AS id FROM platform_ai_conversations c
    LEFT JOIN sessions s ON s.id=c.session_id
    WHERE s.project_id IS NULL AND (c.session_id IS NOT NULL OR c.external_chat_id GLOB 'manager:*')
    AND NOT EXISTS (SELECT 1 FROM session_record_deletions d WHERE d.session_id=c.session_id AND d.close_tab=1)
  `).iterate() as Iterable<{id:string}>;
  let failed = 0;
  for (const {id} of rows) {
    try { ensureSuperAgentWorkspace(id); } catch { failed++; }
  }
  return failed;
}

export function tabFileDirectory(id: string, kind: 'attachments' | 'artifacts', create = false): string {
  const path = join(tabStoragePath(id), kind);
  if (create) {
    const root = tabStorageRoot();
    assertOutsideProjects(root);
    ensureDirectory(root, 0o700, true);
    ensureChildDirectory(tabStoragePath(id));
    ensureChildDirectory(path);
  }
  return path;
}

export function tabArtifactDirectory(id: string, create = false): string | undefined {
  try {
    assertOutsideProjects(tabStorageRoot());
    return tabFileDirectory(id, 'artifacts', create);
  } catch { return undefined; }
}

/** Lexical identity only. Never use this to grant file access. */
export function tabUserFileLocation(path: string): { id: string; kind: 'attachments' | 'artifacts'; path: string } | undefined {
  const absolute = resolve(path);
  const root = tabStorageRoot();
  if (!contains(root, absolute)) return;
  const [id, kind, ...parts] = relative(root, absolute).split(sep);
  if (!/^[\w-]{1,100}$/.test(id) || kind !== 'attachments' && kind !== 'artifacts' || !parts.length) return;
  return { id, kind, path: absolute };
}

export function tabUserFile(path: string) {
  const location = tabUserFileLocation(path);
  if (!location) return;
  const absolute = location.path;
  try {
    // The platform never follows links out of an Agent-writable directory.
    if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile()) return;
    return location;
  } catch { return undefined; }
}

export function tabFileAlias(id: string, path: string): string {
  if (!isAbsolute(path)) return path;
  const row = getDb().prepare('SELECT relative_path FROM tab_file_migrations WHERE session_id=? AND old_path=?')
    .get(id, resolve(path)) as { relative_path: string } | undefined;
  return row ? join(tabStoragePath(id), row.relative_path) : path;
}

export function tabFileAliasOwners(path: string): string[] {
  return (getDb().prepare('SELECT session_id FROM tab_file_migrations WHERE old_path=? ORDER BY session_id')
    .all(resolve(path)) as Array<{ session_id: string }>).map(row => row.session_id);
}

async function digest(path: string) {
  const hash = createHash('sha256');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw Error('原文件不是普通文件');
    for await (const chunk of file.createReadStream({autoClose:false})) hash.update(chunk);
    return hash.digest('hex');
  } finally { await file.close(); }
}

/** Copy outside the destination name, then publish without overwriting an existing file. */
async function copyOnce(source: string, destination: string) {
  if (!lstatSync(source).isFile()) throw Error('原文件不是普通文件');
  const temporary = join(dirname(destination), '.' + randomUUID() + '.migration');
  try {
    const prior = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (prior) {
      if (prior.isFile() && await digest(destination) === await digest(source)) return;
      throw Error('迁移目标已存在且内容不同');
    }
    const before = await stat(source);
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    const copied = await open(temporary, 'r+');
    try {
      await copied.chmod(basename(dirname(destination)) === 'attachments' ? 0o644 : 0o600);
      const after = await stat(source);
      if ((await copied.stat()).size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
        || await digest(temporary) !== await digest(source))
        throw Error('原文件在迁移过程中发生变化');
      await copied.sync();
    } finally { await copied.close(); }
    await link(temporary, destination);
  } finally { await rm(temporary, { force: true }); }
}

export async function migrateTabStorage() {
  const report = { archives: 0, attachments: 0, missing: 0, unresolved: 0, failed: 0 };
  const root = tabStorageRoot();
  const legacy = canonicalStoragePath(legacyTabStorageRoot());
  if (legacy !== root) {
    if (contains(root, legacy) || contains(legacy, root)) throw Error('新旧 agent 目录必须互相独立');
    const directories = await readdir(legacy, { withFileTypes: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const directory of directories) {
      if (!directory.isDirectory() || !/^[\w-]{1,100}$/.test(directory.name)) continue;
      const index = join(tabStoragePath(directory.name), 'index.json');
      try {
        if (await stat(index).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) continue;
        tabFileDirectory(directory.name, 'artifacts', true);
        const source = join(legacy, directory.name);
        const cipher = await lstat(join(source, 'conversation.enc')).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        const body = cipher ? 'conversation.enc' : 'conversation.md';
        await copyOnce(join(source, body), join(tabStoragePath(directory.name), body));
        await copyOnce(join(legacy, directory.name, 'index.json'), index);
        report.archives++;
      } catch { report.failed++; }
    }
  }

  const db = getDb();
  const read = db.prepare(`SELECT a.session_id,a.client_id,a.attachments,p.path AS project_path
    FROM conversation_attachments a JOIN sessions s ON s.id=a.session_id JOIN projects p ON s.project_id=p.id
    WHERE (a.session_id,a.client_id)>(?,?) ORDER BY a.session_id,a.client_id LIMIT 100`);
  const insert = db.prepare(`INSERT OR IGNORE INTO tab_file_migrations(session_id,old_path,relative_path)
    VALUES(?,?,?)`);
  let cursor = ['', ''];
  for (;;) {
    const rows = read.all(...cursor) as Array<{ session_id: string; client_id: string; attachments: string; project_path: string }>;
    if (!rows.length) break;
    for (const row of rows) {
      cursor = [row.session_id, row.client_id];
      let paths: string[];
      try {
        paths = JSON.parse(row.attachments).map((file: { path: string }) => file.path)
          .filter((path: unknown): path is string => typeof path === 'string' && isAbsolute(path));
      } catch { report.unresolved++; continue; }
      for (const value of new Set(paths)) {
        const path = resolve(value);
        if (tabUserFile(path) || tabFileAlias(row.session_id, path) !== path) continue;
        if (!isProjectAttachment(path, row.project_path, true)) {
          if (await stat(path).then(() => true, () => false)) report.unresolved++;
          else report.missing++;
          continue;
        }
        try {
          const dir = tabFileDirectory(row.session_id, 'attachments', true);
          const filename = createHash('sha256').update(path).digest('hex').slice(0, 24) + '-' + basename(path);
          await copyOnce(realpathSync(path), join(dir, filename));
          report.attachments += insert.run(row.session_id, path, join('attachments', filename)).changes;
        } catch { report.failed++; }
      }
    }
  }
  return report;
}

export async function preserveReferencedTabAttachments(id: string) {
  const db = getDb();
  const rows = db.prepare(`SELECT DISTINCT a.session_id, json_extract(item.value,'$.path') AS path
    FROM sessions owner JOIN sessions retained ON retained.project_id=owner.project_id
      AND retained.created_by_user_id IS owner.created_by_user_id AND retained.id<>owner.id
    JOIN conversation_attachments a ON a.session_id=retained.id
    JOIN json_each(CASE WHEN json_valid(a.attachments) THEN a.attachments ELSE '[]' END) item
    WHERE owner.id=? AND item.type='object' AND json_type(item.value,'$.path')='text'`).all(id) as Array<{session_id:string;path:string}>;
  const insert = db.prepare('INSERT OR IGNORE INTO tab_file_migrations(session_id,old_path,relative_path) VALUES(?,?,?)');
  for (const row of rows) {
    const original = tabUserFile(tabFileAlias(id,row.path));
    if (original?.id !== id || original.kind !== 'attachments' || tabFileAlias(row.session_id,row.path) !== row.path) continue;
    const filename = createHash('sha256').update(row.path).digest('hex').slice(0, 24) + '-' + basename(original.path);
    await copyOnce(original.path, join(tabFileDirectory(row.session_id,'attachments',true), filename));
    insert.run(row.session_id,resolve(row.path),join('attachments',filename));
  }
}

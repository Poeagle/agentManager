import { lstat, opendir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { attachmentStorageRoot, projectAttachmentDirectory, projectStorageKey } from './attachment-storage.js';
import { getDb } from '../db/index.js';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FILES = 50;

/** Keep only the newest 50 candidates in memory, even for a large backlog. */
export async function prunePastesDir(dir: string, canRemove = () => true): Promise<void> {
  const now = Date.now();
  const recent: Array<{ path: string; mtime: number }> = [];
  let validated = false;
  try {
    if (await realpath(dir) !== dir) return;
    for await (const entry of await opendir(dir)) {
      if (!entry.name.startsWith('paste-')) continue;
      const path = join(dir, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isFile()) continue;
        let expired = path;
        if (now - info.mtimeMs <= RETENTION_MS) {
          recent.push({ path, mtime: info.mtimeMs });
          if (recent.length <= MAX_FILES) continue;
          recent.sort((a, b) => b.mtime - a.mtime);
          expired = recent.pop()!.path;
        }
        if (!validated) {
          if (!canRemove()) return;
          validated = true;
        }
        if (await realpath(dir) !== dir) return;
        await unlink(expired);
      } catch { /* removed concurrently */ }
    }
  } catch { /* directory absent or unavailable */ }
}

/** Probe directories asynchronously. Only a directory that needs a deletion
 * pays for the full project/Git/symlink guard again. */
export async function sweepAllPastes(): Promise<void> {
  try {
    const db = getDb();
    const projects = db.prepare('SELECT path FROM projects WHERE path IS NOT NULL').all() as Array<{path:string}>;
    const root = attachmentStorageRoot();
    for (const project of projects) {
      if (!db.open) return;
      try {
        const key = projectStorageKey(await realpath(project.path));
        const dir = join(root,key,'pastes');
        await prunePastesDir(dir, () => db.open && projectAttachmentDirectory(project.path) === dir);
      } catch { /* project unavailable */ }
    }
  } catch { /* database or storage unavailable */ }
}

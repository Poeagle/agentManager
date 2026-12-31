import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// Never run Git (including repository-provided helpers) on the unsandboxed host.
// Git links are short, single-line regular files. A FIFO must not block launch.
function linkText(path: string, owner?: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || (owner !== undefined && owner !== stat.uid))
      return '';
    const buf = Buffer.alloc(4097);
    const size = readSync(fd, buf);
    const text = buf.toString('utf8', 0, size).replace(/\r?\n$/, '');
    return size === stat.size && !/[\x00-\x1f\ufffd]/.test(text) ? text : '';
  } finally {
    closeSync(fd);
  }
}

// A writable .git/worktrees/<id>/gitdir is not a grant. Require an independent
// backlink in the external checkout, owned by the same account as the project.
export function projectWorktrees(project: string, excluded: string[]): string[] {
  const registry = join(project, '.git', 'worktrees');
  const trees: string[] = [];
  try {
    if (realpathSync(registry) !== registry) return [];
    const owner = lstatSync(project).uid;
    const entries = opendirSync(registry);
    try {
      for (let n = 0; n < 64; n++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (!entry.isDirectory()) continue;
        const admin = join(registry, entry.name);
        try {
          if (realpathSync(admin) !== admin || linkText(join(admin, 'commondir')) !== '../..') continue;
          const target = linkText(join(admin, 'gitdir'));
          if (basename(target) !== '.git') continue;
          const root = dirname(resolve(admin, target));
          if (root === '/' || root === '/tmp' || root === '/private' || root === '/private/tmp' ||
              /^\/(?:bin|sbin|lib64?|etc|usr|proc|sys|dev|run|profile|System)(?:\/|$)/.test(root) ||
              [project, ...excluded].some(path => path === root || path.startsWith(root + '/') || root.startsWith(path + '/')))
            continue;
          if (realpathSync(root) !== root) continue;
          const dir = lstatSync(root);
          if (!dir.isDirectory() || dir.uid !== owner) continue;
          const backlink = linkText(join(root, '.git'), owner);
          if (backlink.startsWith('gitdir: ') && resolve(root, backlink.slice(8)) === admin) trees.push(root);
        } catch {
          // Missing, stale, malformed or inaccessible entry. Never prune on behalf of Git.
        }
      }
    } finally {
      entries.closeSync();
    }
  } catch {
    // Not a primary checkout, or no accessible linked worktrees.
  }
  return trees;
}

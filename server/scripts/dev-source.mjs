import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export function createSourceRevision(serverRoot) {
  let hashes = new Map();
  return () => {
    const next = new Map();
    const revision = createHash('sha256');
    function include(relative) {
      const path = resolve(serverRoot, relative);
      const stat = statSync(path, { bigint: true });
      const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      const cached = hashes.get(relative);
      const digest = cached?.stamp === stamp ? cached.digest : createHash('sha256').update(readFileSync(path)).digest('hex');
      next.set(relative, { stamp, digest });
      revision.update(relative + '\0' + digest + '\0');
    }
    function visit(directory) {
      const entries = readdirSync(resolve(serverRoot, directory), { withFileTypes: true })
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        const relative = directory + '/' + entry.name;
        if (relative === 'src/data/agent-skills' || relative.split('/').some(part => part.startsWith('.'))) continue;
        if (entry.isDirectory()) visit(relative);
        else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|json|sh|py)$/.test(entry.name)) include(relative);
      }
    }
    include('package.json');
    visit('src');
    hashes = next;
    return revision.digest('hex');
  };
}

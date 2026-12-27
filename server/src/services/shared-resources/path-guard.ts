import { realpathSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { config } from '../../config.js';
import { getDb } from '../../db/index.js';
import { tabStorageRoot } from '../tab-storage.js';
import { platformSkillsRoot } from '../platform-skills.js';

function canonical(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync(absolute); }
  catch { const parent = dirname(absolute); return parent === absolute ? absolute : join(canonical(parent), absolute.slice(parent.length + (parent === '/' ? 0 : 1))); }
}

/** Deny access to instance data and legacy registered credentials through generic file routes. */
export function privateResourcePath(path: string, includeAncestors = false): boolean {
  return privateResourceLookup()(path, includeAncestors);
}

/** Share root resolution only within a synchronous batch. Resolve each candidate independently. */
export function privateResourceLookup() {
  const legacySkills = join(dirname(resolve(config.dbPath)), 'personal-skills');
  const instanceData = dirname(resolve(config.dbPath));
  const protectedRoots = [
    tabStorageRoot(),
    canonical(join(dirname(resolve(config.dbPath)), 'shared-resource-keys')),
    platformSkillsRoot(), canonical(platformSkillsRoot()), legacySkills, canonical(legacySkills),
    ...['knowledge', 'tab-memory', 'workspaces', 'agent-feedback'].flatMap(name => {
      const path = join(instanceData, name);
      return [path, canonical(path)];
    }),
  ];
  const files = (getDb().prepare("SELECT env_file FROM user_shared_resources WHERE env_file <> ''").all() as Array<{env_file:string}>).map(row=>canonical(row.env_file));
  return (path: string, includeAncestors = false) => [resolve(path), canonical(path)].some(target => target.split(sep).includes('.octoally-shared')
    || protectedRoots.some(root => target === root || target.startsWith(root + sep)
      || includeAncestors && (root.startsWith(target + sep) || target === '/'))
    || files.some(file=>target===file || includeAncestors && file.startsWith(target+sep)));
}

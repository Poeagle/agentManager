import {access, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {getDb} from '../../../db/index.js';
import {readAgentManagement} from '../management-store.js';
import {NATIVE_SESSION_ID_RE} from '../../session-identity.js';

const codexRolloutCache = new Map<string, string>();
const scanRollouts = (root:string) => readdir(root, {recursive:true, withFileTypes:true});
const scans = new Map<string,ReturnType<typeof scanRollouts>>();
// Coalesce only concurrent cold lookups. Never retain an old directory
// listing after completion, including on failed or missing roots.
function rolloutEntries(root:string) {
  const pending=scans.get(root);
  if(pending)return pending;
  const work=scanRollouts(root).finally(()=>scans.delete(root));
  scans.set(root,work);
  return work;
}

function codexSessionRoots(): string[] {
  const roots = new Set<string>([process.env.CODEX_HOME || join(homedir(), '.codex')]);
  for (const provider of readAgentManagement('codex').providers) {
    const configured = provider.fields.codexHome;
    const home = typeof configured === 'string' && configured.trim()
      ? configured.trim()
      : join(homedir(), `.codex-${provider.id}`);
    roots.add(home === '~' ? homedir() : home.startsWith('~/') ? join(homedir(), home.slice(2)) : home);
  }
  return [...roots];
}

export async function findCodexRollout(sessionId: string): Promise<string | null> {
  // Explicit environment bindings must never fall back to another account's files.
  let environmentId:string|undefined;
  try {environmentId=(getDb().prepare("SELECT agent_environment_id AS id FROM sessions WHERE (codex_session_id=? OR native_session_id=?) AND agent_environment_id LIKE 'account:%' LIMIT 1").get(sessionId,sessionId) as {id:string}|undefined)?.id;}catch{/* File-only readers have no application database. */}
  if(environmentId)return (await import('./account-files.js')).environmentRollout({nativeId:sessionId,session:{agent_environment_id:environmentId}});
  if (!NATIVE_SESSION_ID_RE.test(sessionId)) return null;
  const homes = codexSessionRoots();
  const roots = ['sessions','archived_sessions'].flatMap(directory => homes.map(home => join(home,directory)));
  const cacheKey = `${roots.join('|')}:${sessionId}`;
  const cached = codexRolloutCache.get(cacheKey);
  if (cached) {
    try {
      await access(cached);
      return cached;
    } catch {
      codexRolloutCache.delete(cacheKey);
    }
  }
  const suffix = `${sessionId}.jsonl`;
  for (const root of roots) {
    let entries;
    try {
      entries = await rolloutEntries(root);
    } catch {
      continue;
    }
    const match = entries.find((entry) => entry.isFile() && entry.name.endsWith(suffix));
    if (!match) continue;
    const path = join(match.parentPath, match.name);
    codexRolloutCache.set(cacheKey, path);
    if(codexRolloutCache.size>512)codexRolloutCache.delete(codexRolloutCache.keys().next().value!);
    return path;
  }
  return null;
}

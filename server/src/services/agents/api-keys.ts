import { createHash } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { openAgentSecret, readAgentManagement, type StoredProvider } from './management-store.js';

// Engine-local keys retain their original identity, grant, and sealed credential.
// The alias is a routing ID only. It must never be accepted as a stored engine ID.
export const library = 'api-library';
const localSources = new Set<string>();
export function registerApiSource(id: string) {
  localSources.add(id);
}

export function apiAlias(agent: string, id: string) {
  return (
    '_key_' +
    createHash('sha256')
      .update(JSON.stringify([agent, id]))
      .digest('hex')
      .slice(0, 24)
  );
}
export function apiSecretName(agent: string, id: string) {
  return 'agent_management_' + agent + '_provider_secret:' + id;
}
function sealed(agent: string, id: string) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key=?').get(apiSecretName(agent, id)) as
    { value: string } | undefined;
  return row?.value ?? '';
}
export function sealedApiSecret(p: StoredProvider) {
  return sealed(String(p.fields.sourceAgent || library), String(p.fields.sourceId || p.id));
}
export function apiSecret(agent: string, id: string) {
  const value = sealed(agent, id);
  return value ? openAgentSecret(value, agent + '-provider:' + id) : '';
}

export function upstreamRows() {
  return readAgentManagement('api-upstreams').providers;
}
export function libraryKeys(): StoredProvider[] {
  const urls = new Map(upstreamRows().map((p) => [p.id, p]));
  return readAgentManagement(library).providers.flatMap((key) => {
    const upstream = urls.get(String(key.fields.upstreamId));
    if (!upstream) return [];
    const { account, group } = key.fields;
    const name = [upstream.name, account, key.name].filter(Boolean).join(' / ') + (group ? ' · ' + group : '');
    return [{ ...key, name, fields: { ...key.fields, baseUrl: upstream.fields.baseUrl } }];
  });
}

export function forEngine(p: StoredProvider, agent: string): StoredProvider {
  const model = p.fields['default:' + agent];
  if (typeof model !== 'string' || !Array.isArray(p.fields.models) || !p.fields.models.includes(model)) return { ...p };
  return { ...p, fields: { ...p.fields, defaultModel: model } };
}
export function apiSources() {
  const keys: StoredProvider[] = libraryKeys().map((p) => ({ ...p, kind: 'shared' }));
  for (const agent of localSources) {
    for (const p of readAgentManagement(agent).providers) {
      if (p.kind !== 'api' || !p.fields.baseUrl || !Array.isArray(p.fields.models) || !p.fields.models.length) continue;
      const binding = (p.fields.legacyBinding ? 'linked:' : 'api:') + agent + ':' + p.id;
      keys.push({
        ...p,
        id: apiAlias(agent, p.id),
        kind: 'shared',
        fields: { ...p.fields, sourceAgent: agent, sourceId: p.id, sourceBinding: binding },
      });
    }
  }
  return keys;
}
export function sharedSecret(id: string) {
  const source = apiSources().find((p) => p.id === id && p.enabled);
  if (!source) return '';
  const { sourceAgent, sourceId } = source.fields;
  return apiSecret(String(sourceAgent || library), String(sourceId || id));
}
export function assertKeyUnused(id: string) {
  if (
    getDb()
      .prepare(
        "SELECT 1 FROM sessions WHERE agent_environment_id IN (?,?) AND status IN ('pending','launching','running','detached','released') LIMIT 1",
      )
      .get('provider:' + id, 'claude-provider:_codex_' + id)
  )
    throw Object.assign(Error('仍有 agent 使用此 Key，请先关闭'), { statusCode: 409 });
}

import { legacyRouteBindings, legacyBinding, legacySources, legacyOwner } from './legacy-provider-bindings.js';
import { createHash, randomBytes, createHmac } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { libraryKeyName, libraryKeyNames, openAgentSecret, readAgentManagement, storedManagement, storedLibraryKeys, library, type StoredProvider } from './management-store.js';

// Historical engine bindings retain their original identity and grant.
// The alias is a routing ID only. It must never be accepted as a stored engine ID.
export {library,forEngine} from './management-store.js';
const localSources = new Set<string>();
export const apiSourceAgents = () => [...localSources];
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
export function credentialOwner(agent: string, id: string): [string,string] {
  if (agent !== library && (legacyBinding(agent) || localSources.has(agent))) {
    const ref = storedManagement(agent).providers.find(p => p.id === id)?.fields?.sharedKeyId;
    if (typeof ref === 'string') return [library,ref];
  }
  return [agent,id];
}
export function sealed(agent: string, id: string) {
  [agent,id] = credentialOwner(agent,id);
  const row = getDb().prepare('SELECT value FROM settings WHERE key=?').get(apiSecretName(agent, id)) as
    { value: string } | undefined;
  return row?.value ?? '';
}
export function sealedApiSecret(p: StoredProvider) {
  return sealed(String(p.fields.sourceAgent || library), String(p.fields.sourceId || p.id));
}
export function apiSecret(agent: string, id: string) {
  [agent,id] = credentialOwner(agent,id);
  const value = sealed(agent, id);
  return value ? openAgentSecret(value, agent + '-provider:' + id) : '';
}

export function upstreamRows() {
  return readAgentManagement('api-upstreams').providers;
}

export function accountLabel(source: string, name: string, fields?: StoredProvider['fields']) {
  return [source, fields?.account, name, fields?.group].filter(Boolean).join(' · ');
}

export function libraryKeys(): StoredProvider[] {
  const keys=storedLibraryKeys(),counts=new Map<string,number>();
  for(const key of keys){const id=String(key.fields.upstreamId);counts.set(id,(counts.get(id)??0)+1);}
  return keys.map(({upstreamName,...key}) => ({...key, name:libraryKeyName(upstreamName,key.name,key.fields,counts.get(String(key.fields.upstreamId))??1), upstreamName, keyName:key.name}));
}

export function apiSources() {
  const keys: StoredProvider[] = libraryKeys().filter(p=>p.id.startsWith('_key_')).map((p) => ({ ...p, kind: 'shared' }));
  for (const agent of localSources) {
    for (const p of readAgentManagement(agent).providers) {
      if (p.kind !== 'api' || !p.fields?.baseUrl || !Array.isArray(p.fields.models) || !p.fields.models.length) continue;
      const binding = (p.fields.legacyBinding ? 'linked:' : 'api:') + agent + ':' + p.id;
      if (p.fields.sharedKeyId === apiAlias(agent,p.id)) {
        const canonical = keys.find(key => key.id === p.fields.sharedKeyId);
        if (canonical) canonical.fields = {...canonical.fields, sourceBinding:binding, allowedUsers:p.fields.allowedUsers ?? null};
        continue;
      }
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
// Hold at most one snapshot per database and namespace. Compare the exact
// settings inside the same read transaction as the rebuild, including legacy
// references. Only the metering aliases also depend on encrypted key changes.
export function routingSnapshot<T>(namespace: string, load: () => T) {
  function prepare(db: ReturnType<typeof getDb>) {
    const aliases = namespace === 'aliases';
    const rows = db.prepare<[string], {key: string; value: string}>(
      `SELECT key,value FROM settings WHERE key IN (SELECT value FROM json_each(?))
        ${aliases ? "OR key GLOB 'agent_management_*_provider_secret:*' OR key GLOB 'api_usage_closed:*'" : ''} ORDER BY key`,
    );
    let previous: {key:string; value:string}[] | undefined;
    let cached: T;
    let registered = -1;
    let names: string;
    return db.transaction(() => {
      if (registered !== localSources.size) {
        registered = localSources.size;
        const engines = aliases ? [...legacySources(), ...localSources]
          : namespace === 'keys' ? [...localSources] : [namespace];
        names = JSON.stringify([library, 'api-upstreams', ...engines].map(agent => 'agent_management_' + agent));
        previous = undefined;
      }
      const current = rows.all(names);
      if (previous && previous.length === current.length &&
          current.every((row, i) => row.key === previous![i].key && row.value === previous![i].value)) return cached;
      const updated = load();
      if (current.reduce((size, row) => size + row.value.length, 0) <= 2_000_000) {
        cached = updated;
        previous = current;
      }
      return updated;
    }).deferred;
  }
  const snapshots = new WeakMap<ReturnType<typeof getDb>, ReturnType<typeof prepare>>();
  return () => {
    const db = getDb();
    let read = snapshots.get(db);
    if (!read) snapshots.set(db, read = prepare(db));
    return read();
  };
}

const readKeys = routingSnapshot('keys', apiSources);
const sources = new Map(Array.from(legacySources(), engine =>
  [engine, routingSnapshot(engine, () => readAgentManagement(engine).providers)] as const));
export function apiSourceById(id: string, engine?: string) {
  const providers = engine === undefined ? readKeys() : sources.get(engine)?.();
  const source = providers?.find(entry => entry.id === id);
  return source && structuredClone(source);
}

function routeOwner(id: string, fields: StoredProvider['fields']): [string, string] {
  if (id.startsWith('_key_')) return [String(fields.sourceAgent || library), String(fields.sourceId || id)];
  return legacyOwner(id);
}
export function routeConfigured(id: string, fields: StoredProvider['fields']) {
  return !!sealed(...routeOwner(id, fields));
}
export function routeSecret(id: string) {
  const source = id.startsWith('_key_') ? apiSourceById(id) : undefined;
  if (id.startsWith('_key_') && !source?.enabled) return '';
  return apiSecret(...routeOwner(id, source?.fields ?? {}));
}
export function assertKeyUnused(id: string) {
  if (
    getDb()
      .prepare(
        "SELECT 1 FROM sessions WHERE agent_environment_id IN (SELECT value FROM json_each(?)) AND status IN ('pending','launching','running','detached','released') LIMIT 1",
      )
      .get(JSON.stringify(legacyRouteBindings(id)))
  )
    throw Object.assign(Error('仍有 agent 使用此 Key，请先关闭'), { statusCode: 409 });
}

export type KeyRef = { agent: string; record: StoredProvider; route: string; url: string; local?: string };

// Never put secrets or credential fingerprints into a DTO or database. Remember only
// process-local equality tokens for unchanged encrypted values between list requests.
const comparisonKey = randomBytes(32);
const comparisons = new Map<string, string>();
function fingerprint(value: string) {
  return createHmac('sha256', comparisonKey).update(value).digest('hex');
}
export function walletIdentity(baseUrl: string, credential: string) {
  // Both wallet protocols use root-relative paths on the configured origin.
  return new URL(baseUrl).origin + ' ' + fingerprint(credential);
}
export function storedWalletIdentity(baseUrl: string, agent: string, id: string, fallback?: string) {
  const token = identity(agent, id) ?? (fallback && fingerprint(fallback));
  return token && URL.canParse(baseUrl) ? new URL(baseUrl).origin + ' ' + token : undefined;
}
function identity(agent: string, id: string) {
  const value = sealed(agent, id);
  if (!value) return;
  const encrypted = JSON.stringify([agent, id, value]);
  let token = comparisons.get(encrypted);
  if (!token) {
    try {
      token = fingerprint(apiSecret(agent, id));
    } catch {
      return;
    }
    if (comparisons.size >= 512) comparisons.clear();
    comparisons.set(encrypted, token);
  }
  return token;
}

// Native API bindings participate in authorized selection and metering. The
// upstream editor may only mutate ordinary keys, never a native connection.
export function keyInventory(scope: 'runtime' | 'editable' | 'migration' = 'runtime') {
  const upstreams = upstreamRows();
  const sharedNames = libraryKeyNames();
  const urls = new Map(upstreams.map((p) => [p.id, String(p.fields.baseUrl)]));
  const names = new Map(upstreams.map((p) => [String(p.fields.baseUrl), p.name]));
  const labels = new Map<string, string>();
  const groups = new Map<string, KeyRef[]>();
  const engines = scope === 'editable' ? [] : [...legacySources(), ...localSources];
  if (scope !== 'migration') engines.unshift(library);
  for (const agent of engines) {
    const binding=legacyBinding(agent);
    for (const p of readAgentManagement(agent).providers) {
      if (
        !p.fields ||
        (scope === 'migration' && (p.fields.sharedKeyId || p.id === binding?.native)) ||
        (p.fields.authMode && p.fields.authMode !== 'api') ||
        p.id === binding?.reserved ||
        (localSources.has(agent) && p.kind !== 'api')
      )
        continue;
      const raw = agent === library ? urls.get(String(p.fields.upstreamId)) : p.fields.baseUrl;
      if (typeof raw !== 'string' || !URL.canParse(raw) || !Array.isArray(p.fields.models) || !p.fields.models.length)
        continue;
      const parsed = new URL(raw);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      )
        continue;
      const url = parsed.href.replace(/\/+$/, '');
      const token = identity(agent, p.id);
      if (!token) continue;
      const route = binding?.routePrefix ? binding.routePrefix + p.id : localSources.has(agent) ? apiAlias(agent, p.id) : p.id;

      const local = localSources.has(agent)
        ? (p.fields.legacyBinding ? 'linked:' : 'api:') + agent + ':' + p.id
        : binding?.bindingPrefix
          ? binding.bindingPrefix + p.id
          : undefined;
      const sharedId = typeof p.fields.sharedKeyId === 'string' ? p.fields.sharedKeyId : agent === library ? p.id : undefined;
      const label = (sharedId && sharedNames.get(sharedId)) || accountLabel(names.get(url) || parsed.host, p.name, p.fields);
      if (route !== 'native') labels.set('provider:' + route, label);
      if (local) labels.set(local, label);
      // Keep local metering labels, but never count a migrated route twice.
      if (route === p.fields.sharedKeyId) continue;
      const key = url + ' ' + token;
      const entries = groups.get(key) ?? [];
      entries.push({ agent, record: p, route, url, local });
      groups.set(key, entries);
    }
  }
  const all = [...groups.values()];
  // Keep existing gateway addresses canonical when a native alias is added.
  for (const entries of all) {
    const native = entries.findIndex(entry => entry.route === 'native');
    if (native >= 0 && entries.length > 1) entries.push(...entries.splice(native, 1));
  }
  return { all, labels, bySecret: (url: string, value: string) => groups.get(url + ' ' + fingerprint(value.trim())) };
}

// Filter after authorization. Historical bindings keep their own route and ACL.
export function uniqueKeyChoices<T extends { id?: string; api_key_id?: string; enabled?: boolean }>(
  choices: T[],
  inventory = keyInventory(),
  current?: string | null,
  includeBindings = false,
) {
  const allowed = new Map(choices.filter((c) => c.api_key_id).map((c) => [c.api_key_id, c]));
  const byRoute = new Map<string, KeyRef>();
  for (const members of inventory.all) {
    const authorized = members.filter((m) => allowed.has(m.route));
    const canonical = authorized.find((m) => allowed.get(m.route)?.enabled !== false) ?? authorized[0];
    if (canonical) for (const member of authorized) byRoute.set(member.route, canonical);
  }
  // The adapter presents the local binding first. If two credentials share a
  // label, preserve that preference without ever equating their routing IDs.
  const selected = new Map<string, T>();
  for (const choice of choices) {
    const canonical = byRoute.get(choice.api_key_id ?? '');
    if (!canonical) continue;
    const binding = allowed.get(canonical.route)!;
    // Keep the same credential collapsed, without hiding another account's identically named key.
    // Wallet reports must expose every distinct credential, even with identical display names.
    const name = 'balance_group' in binding ? canonical.route : JSON.stringify([canonical.url, canonical.record.name.trim()]);
    const prior = selected.get(name);
    if (prior && current && prior.id === current) continue;
    // Prefer the ordinary Key for new sessions. A historical session keeps
    // its original binding, and a restricted user can only select visible rows.
    const migrated = canonical.agent === library && Array.isArray(canonical.record.fields.apiBindings);
    if (!prior || (current && choice.id === current) ||
        (choice.enabled !== false && (prior.enabled === false || (migrated && choice === binding && byRoute.get(prior.api_key_id ?? '') === canonical)))) {
      selected.set(name, choice);
    }
  }
  // A display-name collision can hide a different credential. Only expose
  // enabled bindings that resolved to the same authorized credential.
  const bindings = new Map<KeyRef, string[]>();
  if (includeBindings) for (const choice of choices) {
    const canonical = byRoute.get(choice.api_key_id ?? '');
    if (!canonical || !choice.id || choice.enabled === false) continue;
    const group = bindings.get(canonical) ?? [];
    group.push(choice.id);
    bindings.set(canonical, group);
  }
  const visible = new Set(selected.values());
  return choices.flatMap((choice) => {
    const canonical = byRoute.get(choice.api_key_id ?? '');
    if (!canonical) return [choice];
    if (!visible.has(choice)) return [];
    const route = current && current === choice.id ? choice.api_key_id : canonical.route;
    if (!('name' in choice)) return [{ ...choice, api_key_id: route }];
    const name = inventory.labels.get('provider:' + route) ?? choice.name;
    const aliases = bindings.get(canonical)?.filter(id => id !== choice.id);
    return [{ ...choice, api_key_id: route, name, ...(aliases?.length && { binding_aliases: aliases }) }];
  });
}

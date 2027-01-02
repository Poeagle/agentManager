import { legacyBinding } from './legacy-provider-bindings.js';
import { getDb } from '../../db/index.js';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { config } from '../../config.js';

export interface StoredProvider {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  /** Display-only origin labels; never persisted with provider fields. */
  upstreamName?: string;
  keyName?: string;
  fields: Record<string, string | boolean | string[] | null>;
}

export interface StoredAgentManagement {
  defaults: Record<string, string | boolean | string[] | null>;
  providers: StoredProvider[];
}

const empty = (): StoredAgentManagement => ({ defaults: {}, providers: [] });
const key = (agentId: string) => `agent_management_${agentId}`;

function secretKeyPath(): string { return join(dirname(config.dbPath), '.agent-management.key'); }
function secretKey(): Buffer {
  try { const value = readFileSync(secretKeyPath()); if (value.length === 32) return value; }
  catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
  const generated = randomBytes(32);
  mkdirSync(dirname(secretKeyPath()), { recursive: true, mode: 0o700 });
  try { writeFileSync(secretKeyPath(), generated, { flag: 'wx', mode: 0o600 }); return generated; }
  catch (error: any) {
    if (error?.code !== 'EEXIST') throw error;
    const existing = readFileSync(secretKeyPath());
    if (existing.length !== 32) throw Error('Agent management encryption key is invalid');
    return existing;
  }
}

export function sealAgentSecret(value: string, purpose: string): string {
  if (!value) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  cipher.setAAD(Buffer.from(purpose));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function openAgentSecret(value: string, purpose: string): string {
  if (!value) return '';
  const data = Buffer.from(value, 'base64');
  if (data.length < 29) throw Error('Invalid encrypted Agent secret');
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

/** Derive a stable opaque capability from the management secret without exposing the key. */
export function deriveAgentSecret(scope: string): string {
  return createHmac('sha256', secretKey()).update(scope).digest('base64url');
}

export function storedProviderRemoved(agentId: string, providerId: string): boolean {
  if (!providerId || providerId === 'native') return false;
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key(agentId)) as {value:string} | undefined;
  if (!row) return true;
  try {
    const {providers} = JSON.parse(row.value);
    return Array.isArray(providers) && providers.every(item => typeof item?.id === 'string' && item.id !== providerId);
  } catch { return false; }
}

export function storedManagement(agentId: string): StoredAgentManagement {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key(agentId)) as { value: string } | undefined;
    if (!row) return empty();
    const value = JSON.parse(row.value) as Partial<StoredAgentManagement>;
    return {
      defaults: value.defaults && typeof value.defaults === 'object' && !Array.isArray(value.defaults) ? value.defaults : {},
      providers: Array.isArray(value.providers) ? value.providers.filter(provider => provider && typeof provider.id === 'string') : [],
    };
  } catch {
    return empty();
  }
}

export const library = 'api-library';

/** One naming rule for every display that lists a shared upstream Key. */
export function libraryKeyName(upstreamName:string, keyName:string, fields:StoredProvider['fields'], keyCount:number) {
 const upstream=upstreamName.trim();
 if(!upstream)return keyName;
 if(keyCount<=1)return upstream;
 return [upstream,fields.account,keyName,fields.group].map(value=>typeof value==='string'?value.trim():'').filter(Boolean).join(' · ');
}

export function libraryKeyNames(): Map<string,string> {
 const keys=storedLibraryKeys(),counts=new Map<string,number>();
 for(const key of keys){const id=String(key.fields.upstreamId);counts.set(id,(counts.get(id)??0)+1);}
 return new Map(keys.map(key=>[key.id,libraryKeyName(key.upstreamName,key.name,key.fields,counts.get(String(key.fields.upstreamId))??1)]));
}

export function storedLibraryKeys(): Array<StoredProvider & {upstreamName:string}> {
  const parents = new Map(storedManagement('api-upstreams').providers.map(p => [p.id, p]));
  return storedManagement(library).providers.flatMap(key => {
    const upstream = parents.get(String(key.fields.upstreamId));
    if (!upstream) return [];
    return [{...key, upstreamName:upstream.name, fields:{...key.fields,baseUrl:upstream.fields.baseUrl}}];
  });
}

export function forEngine(p: StoredProvider, agent: string): StoredProvider {
  const model = p.fields['default:' + agent];
  if (typeof model !== 'string' || !Array.isArray(p.fields.models) || !p.fields.models.includes(model)) return { ...p };
  return { ...p, fields: { ...p.fields, defaultModel: model } };
}
// Resolve compatibility bindings at read time. Persist only the binding and
// its local access/launch settings, even when another provider is updated.
const referenceFields = new Set(['sharedKeyId','priorRateVersions','sharedSince','legacyBinding','allowedUsers','envKey','codexHome','command','launchArgs']);
export function keyFields(fields:StoredProvider['fields']) {
  return Object.fromEntries(Object.entries(fields).filter(([key])=>key!=='baseUrl'&&!referenceFields.has(key)));
}
function reference(provider: StoredProvider): StoredProvider {
  if (!provider.fields?.sharedKeyId) return provider;
  const fields = Object.fromEntries(Object.entries(provider.fields).filter(([key]) => referenceFields.has(key)));
  return {...provider, name:'', fields};
}

export function readAgentManagement(agentId: string): StoredAgentManagement {
  const current = storedManagement(agentId);
  if (agentId === library || agentId === 'api-upstreams' || !current.providers.some(p => p.fields?.sharedKeyId)) return current;
  const keys = new Map(storedLibraryKeys().map(key => [key.id, key]));
  const names = libraryKeyNames();
  current.providers = current.providers.map(provider => {
    const id = provider.fields?.sharedKeyId;
    if (typeof id !== 'string') return provider;
    const key = keys.get(id);
    if (!key) return {...provider, enabled:false};
    const name = names.get(key.id) ?? key.name;
    const labels = {upstreamName:key.upstreamName, keyName:key.name};
    const {priorRateVersions, sharedSince} = provider.fields;
    const fields = {...forEngine(key,agentId).fields,...provider.fields};
    if (typeof priorRateVersions === 'string' && typeof sharedSince === 'string') {
      const since = Number(sharedSince);
      const rates = JSON.parse(String(key.fields.modelRateVersions || '[]')) as {at:number}[];
      fields.modelRateVersions = JSON.stringify([...rates.filter(rate => rate.at >= since),...JSON.parse(priorRateVersions)]);
    }
    if (provider.id === legacyBinding(agentId)?.native) current.defaults.nativeDisplayName = name;
    return {...provider, name, ...labels, enabled:provider.enabled && key.enabled, fields};
  });
  return current;
}

export function writeAgentManagement(agentId: string, value: StoredAgentManagement): void {
  if (value.providers.some(p => p.fields?.sharedKeyId)) {
    const defaults = {...value.defaults};
    if (value.providers.some(p => p.id === legacyBinding(agentId)?.native && p.fields.sharedKeyId)) delete defaults.nativeDisplayName;
    value = {defaults, providers:value.providers.map(reference)};
  }
  getDb().prepare(
    'INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(key(agentId), JSON.stringify(value));
}

export function updateAgentManagement(
  agentId: string,
  mutate: (current: StoredAgentManagement) => StoredAgentManagement,
): StoredAgentManagement {
  const db = getDb();
  return db.transaction(() => {
    const next = mutate(readAgentManagement(agentId));
    writeAgentManagement(agentId, next);
    return next;
  })();
}

export function configuredAgentCommand(agentId: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key=?').get(`session_${agentId}_command`) as { value: string } | undefined;
  return row?.value ?? null;
}

export function sessionExecutable(agentId: string, defaultCommand: () => string) {
  return {
    command: () => configuredAgentCommand(agentId)?.trim() || defaultCommand(),
    executable: { defaultCommand, hint: '填写程序名或绝对路径，协议参数由平台添加。' },
  };
}

/** Keep existing launch-command settings as the source of truth when present. */
export function managedLaunchCommand(agentId: string, fallback: string): string {
  const configured = configuredAgentCommand(agentId);
  if (configured?.trim()) return configured.trim();
  const stored = readAgentManagement(agentId).defaults.command;
  return typeof stored === 'string' && stored.trim() ? stored.trim() : fallback;
}

export function managedModelPreference(agentId: string): { model: string; effort: string } | null {
  const defaults = readAgentManagement(agentId).defaults;
  const model = typeof defaults.model === 'string' ? defaults.model.trim() : '';
  if (!model) return null;
  return {
    model,
    effort: typeof defaults.effort === 'string' ? defaults.effort.trim() : '',
  };
}

import {environmentRecord,environmentUserOverride,isRetiredEnvironment} from './environment-access.js';
import {apiSources, apiSourceById, forEngine} from './api-keys.js';
import {getDb} from '../../db/index.js';
import {readAgentManagement, storedProviderRemoved, type StoredProvider} from './management-store.js';

// Explicit bridge between the two legacy provider namespaces. New agents bind
// through ModelSource and do not need to interpret these stored aliases.
// Stored IDs start with a letter. Runtime aliases cannot shadow a saved provider.
export function runtimeProviders(target: 'claude' | 'codex'): StoredProvider[] {
  if (target === 'codex') return apiProviders().map(provider => forEngine(provider, target));
  return [...readAgentManagement(target).providers, ...sharedProviders('codex'),
    ...apiSources().map(key => ({...key, id:'_codex_' + key.id}))].map(provider => forEngine(provider, target));
}

// Preserve historical route IDs and sealed storage namespaces without using
// a consuming engine's defaults, runtime files or initialization state.
export function apiProviders(): StoredProvider[] {
  return [...readAgentManagement('codex').providers, ...sharedProviders('claude'), ...apiSources()];
}

// A bound request needs one source. Only list views should walk other engines' catalogs.
export function boundApiProvider(id: string): StoredProvider | undefined {
  if (id.startsWith('_key_')) return apiSourceById(id);
  if (id.startsWith('_claude_')) return sharedProviders('claude', id.slice(8))[0];
  return apiSourceById(id, 'codex');
}

export function sharedCodexProvider(id: string) {
  const provider = sharedProviders('codex', id)[0];
  return provider && forEngine(provider, 'claude');
}

function sharedProviders(source: 'codex' | 'claude', only?: string): StoredProvider[] {
  const providers = only === undefined ? readAgentManagement(source).providers : [apiSourceById(only, source)];
  return providers.flatMap(provider => {
    if (!provider?.fields) return [];
    const { baseUrl, models, defaultModel, modelCapabilities, modelContextOverrides, modelRateVersions, modelImageOverrides } = provider.fields;
    if (!baseUrl || !Array.isArray(models) || !models.length) return [];
    if (source === 'codex' && provider.id === 'native' && provider.fields.authMode === 'account') return [];
    return [{ id: `_${source}_${provider.id}`, name: provider.name, enabled: provider.enabled, kind: 'shared',
      fields: { baseUrl, models, defaultModel, modelCapabilities, modelContextOverrides, modelRateVersions, modelImageOverrides,
        ...Object.fromEntries(Object.entries(provider.fields).filter(([key]) => key.startsWith('default:'))),
        ...(provider.fields.account ? {account:provider.fields.account} : {}),
        providerRateMultiplier: provider.fields.providerRateMultiplier,
        ...(source === 'claude' ? { contextWindow: provider.fields.contextWindow } : {}),
        protocol: source === 'claude' ? 'anthropic_messages' : provider.fields.protocol } }];
  });
}

export function providerRemoved(agentId: string, providerId: string): boolean {
  if (agentId === 'claude' && providerId.startsWith('_codex_')) return providerRemoved('codex', providerId.slice(7));
  if (agentId === 'codex' && providerId.startsWith('_claude_')) return providerRemoved('claude', providerId.slice(8));
  if (agentId==='codex' && providerId.startsWith('_sub_')) {
    if (providerId==='_sub_native') return false;
    return !getDb().prepare("SELECT 1 FROM agent_environments WHERE agent_id='codex' AND id=?")
      .get(providerId.slice(5).replace('account_', 'account:'));
  }
  if (agentId==='codex' && providerId.startsWith('_key_')) return !apiSources().some(key=>key.id===providerId);
  return storedProviderRemoved(agentId,providerId);
}

// Historical API grants retain their original storage namespace independently of the consuming engine.
export const apiGrantOwner='codex';
export function canUseApiKey(route: string, userId: string, operation: 'use'|'control' = 'use'): boolean {
  const id = route === 'native' ? route : 'provider:' + route;
  if (isRetiredEnvironment(id)) return false;
  if (route === 'native') {
    const native = apiSourceById(route, 'codex');
    if (!native?.enabled || native.fields.authMode === 'account') return false;
  }
  const user = getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined;
  if (!user) return false;
  if (route.startsWith('_claude_')) {
    const source = route.slice(8);
    const provider = apiSourceById(source, 'claude');
    const binding = 'claude-provider:' + source;
    return !!provider?.enabled && (user.role === 'admin' || (environmentUserOverride(binding,userId,operation) ?? operation === 'use'));
  }
  if (route.startsWith('_key_')) {
    const provider = apiSourceById(route);
    if (!provider?.enabled) return false;
    const {sourceBinding,allowedUsers} = provider.fields;
    if (typeof sourceBinding === 'string' && (environmentUserOverride(sourceBinding,userId) === false ||
      Array.isArray(allowedUsers) && !allowedUsers.includes(userId))) return false;
  }
  return storedAccountAccess(id,userId,operation);
}

export function storedAccountAccess(id:string,userId:string,operation:'use'|'control') {
  const row=environmentRecord(id);
  if(row && row.agent_id!==apiGrantOwner)return false;
  const admin=(getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined)?.role==='admin';
  if(!row && id!=='native' && !id.startsWith('provider:'))return false;
  if(id.startsWith('provider:')&&!id.startsWith('provider:_key_')) {
    const provider=apiSourceById(id.slice(9), apiGrantOwner);
    if(!provider||!provider.enabled&&!admin)return false;
  }
  if(admin)return true;
  if(row&&!row.enabled)return false;
  const override=environmentUserOverride(id,userId,operation);
  if(override!==null)return override;
  if(row?.allowed_user_ids!==null&&row?.allowed_user_ids!==undefined) {
    try {const users:unknown=JSON.parse(row.allowed_user_ids);return Array.isArray(users)&&users.includes(userId);}catch{return false;}
  }
  return row?.kind!=='account';
}

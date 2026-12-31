import {environmentRecord,environmentUserOverride,isRetiredEnvironment} from './environment-access.js';
import {apiSources, apiSourceById, forEngine} from './api-keys.js';
import {apiGrantOwner,legacyOwner,legacyBinding,legacySources} from './legacy-provider-bindings.js';
import {getDb} from '../../db/index.js';
import {readAgentManagement, storedProviderRemoved, type StoredProvider} from './management-store.js';

// Explicit bridge between the two legacy provider namespaces. New agents bind
// through ModelSource and do not need to interpret these stored aliases.
// Stored IDs start with a letter. Runtime aliases cannot shadow a saved provider.
export function runtimeProviders(target:string): StoredProvider[] {
  const binding=legacyBinding(target);
  if(!binding)throw Error('引擎未声明历史 Provider 命名空间');
  const prefix=binding.imports??'';
  return [...readAgentManagement(target).providers,
    ...Array.from(legacySources()).filter(source=>source!==target).flatMap(sharedProviders),
    ...apiSources().map(key=>({...key,id:prefix+key.id}))]
    .map(provider=>forEngine(provider,target));
}

export function apiProviders(): StoredProvider[] {
  return [...readAgentManagement(apiGrantOwner).providers,
    ...Array.from(legacySources()).filter(source=>source!==apiGrantOwner).flatMap(sharedProviders),
    ...apiSources()];
}

function sharedProviders(source: string): StoredProvider[] {
  const binding=legacyBinding(source)!;
  return readAgentManagement(source).providers.flatMap(provider => {
    const { baseUrl, models, defaultModel, modelCapabilities, modelContextOverrides, modelRateVersions, modelImageOverrides } = provider.fields;
    if (!baseUrl || !Array.isArray(models) || !models.length) return [];
    if (provider.id === binding.native && provider.fields.authMode === 'account') return [];
    return [{ id: `_${source}_${provider.id}`, name: provider.name, enabled: provider.enabled, kind: 'shared',
      fields: { baseUrl, models, defaultModel, modelCapabilities, modelContextOverrides, modelRateVersions, modelImageOverrides,
        ...Object.fromEntries(Object.entries(provider.fields).filter(([key]) => key.startsWith('default:'))),
        ...(provider.fields.account ? {account:provider.fields.account} : {}),
        providerRateMultiplier: provider.fields.providerRateMultiplier,
        ...(binding.protocol ? { contextWindow: provider.fields.contextWindow } : {}),
        protocol: binding.protocol ?? provider.fields.protocol } }];
  });
}

export function providerRemoved(agentId: string, providerId: string): boolean {
  const prefix=legacyBinding(agentId)?.imports;
  if(prefix&&providerId.startsWith(prefix))return providerRemoved(apiGrantOwner,providerId.slice(prefix.length));
  if(agentId!==apiGrantOwner)return storedProviderRemoved(agentId,providerId);
  const [source,id]=legacyOwner(providerId);
  if(source!==agentId)return storedProviderRemoved(source,id);
  if (providerId.startsWith('_sub_')) {
    if (providerId==='_sub_native') return false;
    return !getDb().prepare("SELECT 1 FROM agent_environments WHERE agent_id=? AND id=?")
      .get(apiGrantOwner,providerId.slice(5).replace('account_', 'account:'));
  }
  if (providerId.startsWith('_key_')) return !apiSources().some(key=>key.id===providerId);
  return storedProviderRemoved(agentId,providerId);
}

// Historical API grants retain their original storage namespace independently of the consuming engine.
export function canUseApiKey(route: string, userId: string, operation: 'use'|'control' = 'use'): boolean {
  const id = route === 'native' ? route : 'provider:' + route;
  if (isRetiredEnvironment(id)) return false;
  if (route === 'native' && !readAgentManagement(apiGrantOwner).providers.some(p => p.id === route && p.enabled && p.fields.authMode !== 'account')) return false;
  const user = getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined;
  if (!user) return false;
  const [owner,source]=legacyOwner(route);
  const bindingPrefix=legacyBinding(owner)?.bindingPrefix;
  if (bindingPrefix) {
    const provider = readAgentManagement(owner).providers.find(p => p.id === source);
    const binding = bindingPrefix + source;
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
    const provider=readAgentManagement(apiGrantOwner).providers.find(p=>p.id===id.slice(9));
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

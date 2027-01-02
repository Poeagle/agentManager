import {changeApiBindings} from './api-usage-history.js';
import { protocolRoots, wireProtocols } from './model-routing.js';
import { legacyBinding } from './legacy-provider-bindings.js';
import { apiKeyProbe, reconcileProbes } from './provider-probe.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getDb, mainWrite } from '../../db/index.js';
import {
  apiAlias, apiSourceAgents,
  keyInventory,
  type KeyRef,
  apiSecret,
  apiSecretName,
  assertKeyUnused,
  library,
  upstreamRows,
} from './api-keys.js';
import { getAgent, agentDescriptors } from './registry.js';
import {environmentAccessChanged} from './environment-access.js';
import {hasNativeBinding} from './legacy-provider-bindings.js';
import {canUseApiKey} from './provider-interop.js';
import { credential, endpoint, fail, modelList } from './api-validation.js';
import {
  readAgentManagement,
  storedManagement, keyFields, writeAgentManagement,
  sealAgentSecret,
  updateAgentManagement,
  type StoredProvider,
} from './management-store.js';
import { saveApiWindows, saveModelCapabilities, saveModelImageOverrides } from './model-capabilities.js';
import { providerModelMetadata, providerRateFields, saveModelRates } from './provider-pricing.js';
import type { AgentProviderState } from './types.js';

const label = z
  .string()
  .trim()
  .max(80)
  .regex(/^[^\x00-\x1f]*$/);
const name = label.min(1);
const id = z.string().min(1).max(160);
const engines = z
  .array(id)
  .max(32)
  .refine(
    (values) =>
      new Set(values).size === values.length &&
      values.every((v) => agentDescriptors().some((d) => d.id === v) && !!getAgent(v).management.initializeApiKey),
  );
const keyProtocol = z.enum(wireProtocols);
const protocolRules = z.record(z.string(), z.array(keyProtocol).min(1).max(wireProtocols.length)
  .refine(list => new Set(list).size === list.length));
const input = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save_upstream'),
    id: id.optional(),
    name,
    baseUrl: z.string(),
    initialize: engines.optional(),
  }),
  z.strictObject({ action: z.literal('delete_upstream'), id }),
  z.strictObject({ action: z.literal('initialize'), id, initialize: engines }),
  z.strictObject({ action: z.literal('delete_key'), id }),
  z.strictObject({
    action: z.literal('save_key'),
    id: id.optional(),
    upstreamId: id.optional(),
    baseUrl: z.string().optional(),
    name,
    group: label.optional(),
    account: label.optional(),
    initialize: engines.optional(),
    defaults: z.record(id, z.string()).optional(),
    enabled: z.boolean().optional(),
    apiKey: z.string().optional(),
    fields: z.strictObject({
      protocol: keyProtocol,
      models: z.array(z.string()),
      availableModels: z.array(z.string()).optional(),
      defaultModel: z.string().optional(),
      providerRateMultiplier: z.string().optional(),
      modelCapabilities: z.string().optional(),
      modelProtocols: z.string().max(64000).optional(),
      modelContextOverrides: z.string().max(64000).optional(),
      modelImageOverrides: z.string().optional(),
    }),
  }),
]);
function describe(p: StoredProvider, baseUrl: string, fixed: boolean): AgentProviderState {
  const { id, name, enabled, fields } = p;
  const defaults = Object.fromEntries(
    Object.entries(fields)
      .filter(([k]) => k.startsWith('default:'))
      .map(([k, v]) => [k.slice(8), v]),
  );
  return {
    id,
    name,
    kind: 'api',
    managed: true,
    enabled,
    models: Array.isArray(fields.models) ? fields.models : [],
    defaultModel: String(fields.defaultModel),
    status: enabled ? 'ready' : 'unavailable',
    statusText: enabled ? '已启用' : '已停用',
    authentication: { mode: 'api', method: 'API Key', status: 'authenticated' },
    fields: [
      { key: 'baseUrl', type: 'text', label: 'API 地址', value: baseUrl, readOnly: true },
      { key: 'envKey', type: 'password', label: 'API Key', configured: true, value: '' },
      { key: 'initialize', label: '提前初始化', type: 'string-list', value: fields.initialize },
      { key: 'defaults', label: '引擎默认模型', type: 'text', value: JSON.stringify(defaults) },
      ...providerRateFields(baseUrl, fields),
      ...['group', 'account', 'protocol', 'modelProtocols', 'availableModels', 'modelCapabilities', 'modelContextOverrides', 'modelImageOverrides'].map((key) => ({
        key,
        label: key,
        type: 'text' as const,
        value: fields[key],
        ...(key === 'protocol' && fixed && { readOnly: true }),
      })),
    ],
  };
}

function fixedProtocol(members: KeyRef[]) {
  if (members.some(m => hasNativeBinding(m.record.fields.apiBindings))) return 'responses';
  return members.flatMap(m => Array.isArray(m.record.fields.apiBindings) ? m.record.fields.apiBindings : [])
    .map(binding => legacyBinding(binding.split(':')[0])?.protocol).find(Boolean);
}

function describeKey(members: KeyRef[]) {
  const first = members.find((m) => m.record.enabled) ?? members[0];
  const { route, record, url } = first;
  const fields = { ...record.fields };
  const models = new Set<string>(),
    available = new Set<string>();
  for (const { record: p } of members) {
    if (Array.isArray(p.fields.models)) for (const model of p.fields.models) models.add(model);
    if (Array.isArray(p.fields.availableModels)) for (const model of p.fields.availableModels) available.add(model);
  }
  fields.models = [...models];
  fields.availableModels = [...new Set([...models, ...available])];
  fields.defaultModel = fields.defaultModel || fields.models[0];
  const fixed = fixedProtocol(members);
  fields.protocol = fixed || fields.protocol || 'responses';
  return {
    ...describe({ ...record, id: route, fields }, url, !!fixed),
    // Resolve prices against the parent URL, not the engine proxy or a global model alias.
    modelPricing: [...models].flatMap((model) => {
      const { provider_pricing, api_pricing } = providerModelMetadata(model, url, fields);
      const pricing = provider_pricing ?? api_pricing;
      return pricing ? [{ model, pricing }] : [];
    }),
    sources: members.flatMap(m => Array.isArray(m.record.fields.apiBindings) ? m.record.fields.apiBindings : []),
    aliases: [...new Set(members.map((m) => m.record.name))],
  };
}

export function listUpstreams() {
  const rows = upstreamRows().map(({ id, name, fields }) => ({
    id,
    name,
    baseUrl: String(fields.baseUrl),
    initialize: Array.isArray(fields.initialize) ? fields.initialize : [],
    keys: [] as Array<ReturnType<typeof describeKey> & { variants?: ReturnType<typeof describeKey>[] }>,
  }));
  for (const members of keyInventory('editable').all) {
    const url = members[0].url;
    const row = rows.find(x => x.baseUrl === url);
    if (!row) continue;
    const key = describeKey(members);
    const existing = row.keys.find((k) => k.name.trim() === key.name.trim());
    if (!existing) row.keys.push(key);
    else (existing.variants ??= []).push(key);
  }
  return rows;
}
function probeCredentials(body: unknown) {
  const parsed = z
    .strictObject({
      upstreamId: id.optional(),
      baseUrl: z.string().optional(),
      providerId: id.optional(),
      apiKey: z.string().optional(),
      protocol: keyProtocol.optional(),
      probeModel: id.optional(),
    })
    .safeParse(body);
  if (!parsed.success) fail('探测参数不正确');
  const { upstreamId, providerId, apiKey, probeModel } = parsed.data;
  if (!upstreamId && !providerId)
    return { protocol: parsed.data.protocol, probeModel, url: endpoint(parsed.data.baseUrl), key: credential(apiKey) };
  const upstream = upstreamRows().find((p) => p.id === upstreamId);
  const url = endpoint(upstream?.fields.baseUrl ?? (!upstreamId && parsed.data.baseUrl));
  if (upstreamId && parsed.data.baseUrl !== undefined) fail('已有上游请使用上游 ID');
  const saved = providerId
    ? keyInventory('editable')
        .all.flat()
        .find((m) => m.route === providerId && m.url === url)
    : undefined;
  if (providerId && !saved) fail('Key 不属于该上游');
  return {
    protocol: parsed.data.protocol, probeModel,
    url,
    key: credential(apiKey || (saved && apiSecret(saved.agent, saved.record.id))),
  };
}
export async function detectUpstream(body: unknown) {
  const { url, key, protocol, probeModel } = probeCredentials(body);
  let result;
  if (protocol === 'anthropic_messages') {
    if (probeModel) fail('指定验证模型仅支持 Responses 和 Chat Completions');
    const probe = agentDescriptors()
      .map((a) => getAgent(a.id).management.apiKeyProbe)
      .find((p) => p?.mode === protocol);
    if (!probe) fail('不支持此协议');
    result = await probe.detect(url, key);
  } else {
    result = await apiKeyProbe.detect(url, key, protocol, probeModel);
  }
  if (JSON.stringify(result).includes(key)) fail('探测失败');
  return result;
}

// The first new Key under a legacy URL creates its parent in the same transaction.
function parentFor(data: { upstreamId?: string; baseUrl?: string; id?: string }) {
  const rows = upstreamRows();
  if (data.upstreamId) {
    if (data.baseUrl !== undefined) fail('已有上游请使用上游 ID');
    return rows.find((p) => p.id === data.upstreamId);
  }

  const baseUrl = endpoint(data.baseUrl);
  const found = rows.find((p) => p.fields.baseUrl === baseUrl);
  if (found) return found;
  const host = new URL(baseUrl).host.slice(0, 70);
  let name = host,
    i = 1;
  while (rows.some((item) => item.name === name)) name = host + ' ' + ++i;
  const parent = { id: randomUUID(), name, kind: 'api', enabled: true, fields: { baseUrl, initialize: [] } };
  updateAgentManagement('api-upstreams', (value) => ({ ...value, providers: [...value.providers, parent] }));
  return parent;
}

// Upgrade the storage owner, not the route: grants, active sessions and metering
// refer to the old IDs. The engine record becomes a launch/access reference only.
export function migrateEngineKeys() {
  const db=getDb();
  return mainWrite(db,()=>{
    const candidates=keyInventory('migration').all.flat();
    const local=apiSourceAgents();
    const stores=new Map<string,ReturnType<typeof storedManagement>>();
    for(const agent of new Set([library,'api-upstreams',...local,...candidates.map(m=>m.agent)])) {
      const row=db.prepare('SELECT value FROM settings WHERE key=?').get('agent_management_'+agent) as {value:string}|undefined;
      const data=storedManagement(agent);
      if(row){
        const raw=JSON.parse(row.value);
        if(!Array.isArray(raw.providers)||raw.providers.length!==data.providers.length||
          new Set(data.providers.map(p=>p.id)).size!==data.providers.length)fail('配置格式异常，迁移已取消',409);
      }
      stores.set(agent,data);
    }
    const keys=stores.get(library)!;
    const changed=new Set<string>();
    for(const {agent,record,route,url} of candidates){
      const parent=parentFor({baseUrl:url})!;
      if(keys.providers.some(p=>p.id===route)||db.prepare('SELECT 1 FROM settings WHERE key=?').get(apiSecretName(library,route)))
        fail('上游 Key 标识冲突，迁移已取消',409);
      const fields=keyFields(record.fields);
      fields.upstreamId=parent.id;
      fields.apiBindings=[agent+':'+record.id];
      fields.protocol=legacyBinding(agent)?.protocol||fields.protocol||'responses';
      keys.providers.push({id:route,name:record.name,kind:'api',enabled:record.enabled,fields});
      const secret=apiSecret(agent,record.id);
      if(!secret)fail('无法迁移旧凭据',409);
      db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(apiSecretName(library,route),sealAgentSecret(secret,library+'-provider:'+route));
      if(db.prepare('DELETE FROM settings WHERE key=?').run(apiSecretName(agent,record.id)).changes!==1)fail('旧凭据迁移失败',409);
      const ref=stores.get(agent)!.providers.find(p=>p.id===record.id)!;
      ref.fields.sharedKeyId=route;
      ref.enabled=true;
      changed.add(agent);
    }
    if(candidates.length)writeAgentManagement(library,keys);
    // Remove only empty drafts. Historical links and partial configurations are not drafts.
    for(const agent of local){
      const store=stores.get(agent)!;
      store.providers=store.providers.filter(p=>{
        const f=p.fields;
        if(p.kind!=='api'||!f||f.sharedKeyId||f.legacyBinding||f.baseUrl||f.defaultModel||f.models?.toString()||f.availableModels?.toString()||
          db.prepare('SELECT 1 FROM settings WHERE key=?').get(apiSecretName(agent,p.id))||
          db.prepare('SELECT 1 FROM sessions WHERE agent_environment_id IN (?,?,?) LIMIT 1').get('api:'+agent+':'+p.id,'linked:'+agent+':'+p.id,'provider:'+apiAlias(agent,p.id)))return true;
        changed.add(agent);
        return false;
      });
    }
    for(const agent of changed)writeAgentManagement(agent,stores.get(agent)!);
    return candidates.length;
  });
}

function keyReferences(member:KeyRef){
  const bindings=member.record.fields.apiBindings;
  if(member.agent!==library||!Array.isArray(bindings))return [];
  return bindings.flatMap(binding=>{
    const [agent,id]=binding.split(':');
    const ref=storedManagement(agent).providers.find(p=>p.id===id&&p.fields.sharedKeyId===member.route);
    if(!ref)return [];
    const prefix=legacyBinding(agent)?.bindingPrefix;
    return [{agent,id,local:prefix?prefix+id:(ref.fields.legacyBinding?'linked:':'api:')+binding}];
  });
}

// Explicit local maintenance only. Reuse the openCode route so its existing
// grants, signed addresses, usage records and session bindings stay valid.
export function migrateNativeApiKey(target: {baseUrl:string; name:string; opencode:string; deepseek:string}) {
  const db = getDb();
  return mainWrite(db, () => {
    const id = apiAlias('opencode',target.opencode);
    const since = Date.now();
    const bindings = [['codex','native'],['opencode',target.opencode],['deepseek',target.deepseek]];
    const sources = bindings.map(([agent,local]) => agent + ':' + local);
    for (const agent of [library,'api-upstreams',...bindings.map(([agent]) => agent)]) {
      const row = db.prepare('SELECT value FROM settings WHERE key=?').get('agent_management_'+agent) as {value:string}|undefined;
      if (row) {
        const data = JSON.parse(row.value);
        if (!Array.isArray(data.providers) || data.providers.length !== storedManagement(agent).providers.length)
          fail('配置格式异常，迁移已取消',409);
      }
    }
    const records = bindings.map(([agent,local]) => {
      const row = storedManagement(agent).providers.find(p => p.id === local);
      if (!row?.enabled) fail('迁移来源不存在或已停用',409);
      return row;
    });
    const existing = storedManagement(library).providers.find(p => p.id === id);
    if (existing && records.every(p => p.fields.sharedKeyId === id) &&
        JSON.stringify(existing.fields.apiBindings) === JSON.stringify(sources)) return id;
    const [native,primary,secondary] = records;
    if (existing || native.name !== target.name || native.kind !== 'native' ||
        primary.kind !== 'api' || secondary.kind !== 'api' || records.some(p =>
          p.fields.sharedKeyId || p.fields.baseUrl !== target.baseUrl ||
          (p.fields.authMode && p.fields.authMode !== 'api') || (p.fields.protocol ?? 'responses') !== 'responses' ||
          p.fields.providerRateMultiplier !== native.fields.providerRateMultiplier ||
          !Array.isArray(p.fields.models) || !p.fields.models.includes(String(p.fields.defaultModel))))
      fail('迁移来源或模型配置已变化',409);
    const secrets = bindings.map(([agent,local]) => apiSecret(agent,local));
    if (!secrets[0] || !secrets.every(value => value === secrets[0])) fail('迁移来源的凭据不一致',409);
    if (keyInventory().all.some(group => group.some(m => m.url === target.baseUrl &&
        !sources.includes(m.agent+':'+m.record.id) && (m.record.name === target.name || group.some(entry => entry.route === id)))))
      fail('请核对同地址下的其他绑定',409);
    const parent = parentFor({baseUrl:target.baseUrl});
    if (!parent) fail('上游不存在',404);
    const models = [...new Set(records.flatMap(p => modelList(p.fields.models)))];
    const available = records.flatMap(p => Array.isArray(p.fields.availableModels) ? p.fields.availableModels : []);
    const fields: StoredProvider['fields'] = {
      upstreamId:parent.id, apiBindings:sources, protocol:'responses', models,
      availableModels:[...new Set([...models,...available])], defaultModel:native.fields.defaultModel,
      initialize:bindings.map(([agent]) => agent),
    };
    for (const field of ['providerRateMultiplier','modelRateMultipliers','providerRateSource','providerBillingSnapshot',
      'modelContextOverrides','modelImageOverrides','modelCapabilities','account','group']) {
      if (native.fields[field] != null) fields[field] = native.fields[field];
    }
    // The canonical route was the primary local binding before the cutover.
    if (primary.fields.modelRateVersions) fields.modelRateVersions = primary.fields.modelRateVersions;
    bindings.forEach(([agent],index) => { fields['default:'+agent] = records[index].fields.defaultModel; });
    updateAgentManagement(library,current => {
      current.providers.push({id,name:target.name,kind:'api',enabled:true,fields});
      return current;
    });
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(apiSecretName(library,id),sealAgentSecret(secrets[0],library+'-provider:'+id));
    for (const [agent,local] of bindings) {
      updateAgentManagement(agent,current => {
        const old = current.providers.find(p => p.id === local)!.fields;
        if (apiAlias(agent,local) !== id && typeof old.modelRateVersions === 'string') {
          const rates = JSON.parse(old.modelRateVersions) as {at:number}[];
          old.priorRateVersions = JSON.stringify(rates.filter(rate => rate.at < since));
          old.sharedSince = String(since);
        }
        old.sharedKeyId = id;
        return current;
      });
      const removed = db.prepare('DELETE FROM settings WHERE key=?').run(apiSecretName(agent,local));
      if (removed.changes !== 1) fail('旧凭据未完整清除，迁移已回滚', 409);
    }
    return id;
  });
}

export async function changeUpstreams(body: unknown, user: string) {
  const parsed = input.safeParse(body);
  if (!parsed.success) fail('请检查上游、Key 名称和模型配置');
  const data = parsed.data;
  let keyId = '',
    initialize: string[] = [];
  const release: string[] = [];
  let savedUrl: string | undefined;
  changeApiBindings(() => {
    const inventory = keyInventory('editable');
    if (data.action === 'save_upstream' || data.action === 'delete_upstream') {
      updateAgentManagement('api-upstreams', (current) => {
        const prior = current.providers.find((p) => p.id === data.id);
        if (data.id && !prior) fail('上游不存在', 404);
        const used = prior && inventory.all.some((group) => group[0].url === prior.fields.baseUrl);
        if (data.action === 'delete_upstream') {
          if (used) fail('请先移除该上游的 Key', 409);
          current.providers = current.providers.filter((p) => p.id !== data.id);
        } else {
          const baseUrl = endpoint(data.baseUrl);
          if (used && prior.fields.baseUrl !== baseUrl)
            fail('已有 Key，不能将凭据转发到其他地址。请新建上游并重新录入 Key', 409);
          if (current.providers.some((p) => p !== prior && (p.name === data.name || p.fields.baseUrl === baseUrl)))
            fail('上游名称或地址已存在，请在原上游添加 Key', 409);
          const item = {
            id: data.id ?? randomUUID(),
            name: data.name,
            kind: 'api',
            enabled: true,
            fields: { baseUrl, initialize: data.initialize ?? prior?.fields.initialize ?? [] },
          };
          if (prior) Object.assign(prior, item);
          else current.providers.push(item);
        }
        return current;
      });
      return;
    }
    const members = data.id ? inventory.all.find((group) => group.some((m) => m.route === data.id)) : undefined;
    if (data.id && !members) fail('Key 不存在', 404);
    if (data.action === 'initialize') {
      if (!members?.some((m) => m.record.enabled)) fail('Key 已停用', 409);
      keyId = data.id;
      initialize = data.initialize;
      return;
    }
    const fixed = members && fixedProtocol(members);
    if (data.action === 'save_key' && fixed && data.fields.protocol !== fixed)
      fail(fixed === 'responses' ? '本机原生连接需要 Responses 协议' : '原生绑定不支持切换协议',409);
    if (data.action === 'delete_key' || data.enabled === false) {
      for (const m of members ?? []) {
        if (hasNativeBinding(m.record.fields.apiBindings))
          fail('本机原生连接仍引用此 Key',409);
        assertKeyUnused(m.route);
        for(const ref of keyReferences(m)){
          if(getDb().prepare("SELECT 1 FROM sessions WHERE agent_environment_id=? AND status IN ('pending','launching','running','detached','released') LIMIT 1").get(ref.local))
            fail('仍有 agent 使用此 Key，请先关闭',409);
        }
        release.push(m.route);
      }
    }
    if (data.action === 'delete_key') {
      for (const m of members ?? []) {
        for(const {agent,id} of keyReferences(m)){
          updateAgentManagement(agent,current=>({...current,providers:current.providers.filter(p=>p.id!==id)}));
        }
        updateAgentManagement(library, (current) => ({
          ...current,
          providers: current.providers.filter((p) => p.id !== m.record.id),
        }));
        getDb().prepare('DELETE FROM settings WHERE key=?').run(apiSecretName(library, m.record.id));
      }
      return;
    }
    const upstream = parentFor(data);
    if (!upstream) fail('上游不存在', 404);
    const url = String(upstream.fields.baseUrl);
    savedUrl = url;
    if (members && members[0].url !== url) fail('Key 不能转移到其他上游');
    if (
      !members?.some(m=>m.route===data.id && m.record.name.trim()===data.name) && inventory.all.some(
        (group) => group !== members && group.some((m) => m.url === url && m.record.name.trim() === data.name),
      )
    )
      fail('该上游已存在同名 Key，请编辑原 Key 或使用其他名称', 409);
    if (data.apiKey) {
      for (const root of protocolRoots(url)) {
        const duplicate = inventory.bySecret(root, data.apiKey);
        if (duplicate && duplicate !== members) fail('该上游已经保存此 Key，请在原条目按模型设置协议', 409);
      }
    }
    keyId = data.id ?? '_key_' + randomUUID().replaceAll('-', '').slice(0, 24);
    const selected = members?.find((m) => m.route === keyId);
    const previous = selected?.record.fields.initialize;
    const existing = Array.isArray(previous) ? previous : [];
    const targets = data.initialize ?? (selected ? existing : upstream.fields.initialize);
    if (data.enabled ?? selected?.record.enabled ?? true)
      initialize = Array.isArray(targets)
        ? targets.filter((agent) => !selected?.record.enabled || !existing.includes(agent))
        : [];
    for (const member of members ?? [undefined]) {
      const id = member?.record.id ?? keyId;
      updateAgentManagement(library, (current) => {
        const prior = current.providers.find((p) => p.id === id);
        const account = data.account ?? prior?.fields.account ?? '',
          group = data.group ?? prior?.fields.group ?? '';
        const f = data.fields,
          models = modelList(f.models),
          available = modelList(f.availableModels ?? models);
        const defaultModel = f.defaultModel ?? models[0];
        if (!models.includes(defaultModel) || models.some((m) => !available.includes(m)))
          fail('请检查已启用的模型与默认模型');
        const baseUrl = upstream.fields.baseUrl;
        const fields: StoredProvider['fields'] = {
          ...prior?.fields,
          upstreamId: upstream.id,
          account,
          group,
          baseUrl,
          protocol: f.protocol,
          models,
          availableModels: available,
          defaultModel,
          ...(f.providerRateMultiplier !== undefined
            ? { providerRateMultiplier: f.providerRateMultiplier }
            : prior?.fields.providerRateMultiplier !== undefined
              ? { providerRateMultiplier: prior.fields.providerRateMultiplier }
              : {}),
        };
        const rules = f.modelProtocols ?? (!data.apiKey ? prior?.fields.modelProtocols : undefined);
        delete fields.modelProtocols;
        if (typeof rules === 'string') {
          let value: unknown;
          try { value = JSON.parse(rules); } catch { fail('模型协议配置格式无效'); }
          const parsed = protocolRules.safeParse(value);
          if (!parsed.success) fail('模型协议必须是非空且无重复的协议列表');
          const entries = Object.entries(parsed.data);
          const kept = entries.filter(([model]) => available.includes(model));
          if (f.modelProtocols !== undefined && entries.length !== kept.length) fail('协议配置包含目录外的模型');
          if (fixed && kept.length) fail('原生绑定不支持按模型切换协议',409);
          if (kept.length) fields.modelProtocols = JSON.stringify(Object.fromEntries(kept));
        }
        for (const k of Object.keys(fields)) if (k.startsWith('default:')) delete fields[k];
        fields.initialize = Array.isArray(targets) ? targets : [];

        const defaults = data.defaults ?? {};
        if (!data.defaults && prior) {
          for (const agent of fields.initialize) {
            const model = prior.fields['default:' + agent];
            if (typeof model === 'string' && models.includes(model)) defaults[agent] = model;
          }
        }
        for (const [agent, model] of Object.entries(defaults)) {
          if (!fields.initialize.includes(agent) || !models.includes(model)) fail('请检查引擎默认模型');
          fields['default:' + agent] = model;
        }
        saveModelRates(fields, prior && { ...prior.fields, baseUrl });
        const previousFields = prior && { ...prior.fields, baseUrl };
        saveApiWindows(fields, previousFields, f.modelContextOverrides, available);
        saveModelCapabilities(fields, previousFields, f.modelCapabilities, available);
        saveModelImageOverrides(fields, previousFields, f.modelImageOverrides, available);
        delete fields.baseUrl;
        if (!prior || data.apiKey) {
          const key = credential(data.apiKey);
          getDb()
            .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
            .run(apiSecretName(library, id), sealAgentSecret(key, library + '-provider:' + id));
        }
        const item = {
          id,
          name: data.name,
          kind: prior?.kind ?? 'api',
          enabled:
            prior && data.enabled === selected?.record.enabled
              ? prior.enabled
              : (data.enabled ?? prior?.enabled ?? true),
          fields,
        };
        if (prior) Object.assign(prior, item);
        else current.providers.push(item);
        return current;
      });
    }
  });
  if (savedUrl && data.action === 'save_key' && data.apiKey)
    reconcileProbes(savedUrl, credential(data.apiKey));
  environmentAccessChanged();
  const ports = agentDescriptors().map((a) => getAgent(a.id).management);
  for (const removed of release) await Promise.all(ports.map((p) => p.releaseApiKey?.(removed)));
  const initialization = await Promise.all(
    initialize.map(async (agent) => {
      try {
        if (!canUseApiKey(keyId, user)) throw Error();
        const status = await getAgent(agent).management.initializeApiKey!(keyId, user);
        return { agent, status };
      } catch {
        return { agent, status: 'failed' as const };
      }
    }),
  );
  return { upstreams: listUpstreams(), initialization, keyId };
}

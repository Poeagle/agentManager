import { apiKeyProbe } from './provider-probe.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getDb } from '../../db/index.js';
import {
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
import {canUseApiKey} from './provider-interop.js';
import { credential, endpoint, fail, modelList } from './api-validation.js';
import {
  readAgentManagement,
  sealAgentSecret,
  updateAgentManagement,
  type StoredProvider,
} from './management-store.js';
import { saveApiWindows, saveModelCapabilities, saveModelImageOverrides } from './model-capabilities.js';
import { providerRateFields, saveModelRates } from './provider-pricing.js';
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
      protocol: z.enum(['responses', 'chat_completions', 'gemini', 'anthropic_messages']),
      models: z.array(z.string()),
      availableModels: z.array(z.string()).optional(),
      defaultModel: z.string().optional(),
      providerRateMultiplier: z.string().optional(),
      modelCapabilities: z.string().optional(),
      modelContextOverrides: z.string().max(64000).optional(),
      modelImageOverrides: z.string().optional(),
    }),
  }),
]);
function describe(p: StoredProvider, baseUrl: string): AgentProviderState {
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
      ...['group', 'account', 'protocol', 'availableModels', 'modelCapabilities', 'modelContextOverrides', 'modelImageOverrides'].map((key) => ({
        key,
        label: key,
        type: 'text' as const,
        value: fields[key],
      })),
    ],
  };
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
  fields.protocol = first.agent === 'claude' ? 'anthropic_messages' : fields.protocol || 'responses';
  return {
    ...describe({ ...record, id: route, fields }, url),
    sources: members.filter((m) => m.agent !== library).map((m) => m.agent + ':' + m.record.id),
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
    let row = rows.find((x) => x.baseUrl === url);
    if (!row) {
      row = { id: '', name: new URL(url).host, baseUrl: url, initialize: [], keys: [] };
      rows.push(row);
    }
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
      protocol: z.literal('anthropic_messages').optional(),
    })
    .safeParse(body);
  if (!parsed.success) fail('探测参数不正确');
  const { upstreamId, providerId, apiKey } = parsed.data;
  if (!upstreamId && !providerId)
    return { protocol: parsed.data.protocol, url: endpoint(parsed.data.baseUrl), key: credential(apiKey) };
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
    protocol: parsed.data.protocol,
    url,
    key: credential(apiKey || (saved && apiSecret(saved.agent, saved.record.id))),
  };
}
export async function detectUpstream(body: unknown) {
  const { url, key, protocol } = probeCredentials(body);
  const probe = protocol ? agentDescriptors()
    .map((a) => getAgent(a.id).management.apiKeyProbe)
    .find((p) => p?.mode === protocol) : apiKeyProbe;
  if (!probe) fail('不支持此协议');
  const result = await probe.detect(url, key);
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

export async function changeUpstreams(body: unknown, user: string) {
  const parsed = input.safeParse(body);
  if (!parsed.success) fail('请检查上游、Key 名称和模型配置');
  const data = parsed.data;
  let keyId = '',
    initialize: string[] = [];
  const release: string[] = [];
  getDb().transaction(() => {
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
    if (data.action === 'delete_key' || data.enabled === false) {
      for (const m of members ?? []) {
        assertKeyUnused(m.route);
        if (
          m.local &&
          getDb()
            .prepare(
              "SELECT 1 FROM sessions WHERE agent_environment_id=? AND status IN ('pending','launching','running','detached','released') LIMIT 1",
            )
            .get(m.local)
        )
          fail('仍有 agent 使用此 Key，请先关闭', 409);
        release.push(m.route);
      }
    }
    if (data.action === 'delete_key') {
      for (const m of members ?? []) {
        updateAgentManagement(m.agent, (current) => ({
          ...current,
          providers: current.providers.filter((p) => p.id !== m.record.id),
        }));
        getDb().prepare('DELETE FROM settings WHERE key=?').run(apiSecretName(m.agent, m.record.id));
      }
      return;
    }
    const upstream = parentFor(data);
    if (!upstream) fail('上游不存在', 404);
    const url = String(upstream.fields.baseUrl);
    if (members && members[0].url !== url) fail('Key 不能转移到其他上游');
    if (
      inventory.all.some(
        (group) => group !== members && group.some((m) => m.url === url && m.record.name.trim() === data.name),
      )
    )
      fail('该上游已存在同名 Key，请编辑原 Key 或使用其他名称', 409);
    const duplicate = data.apiKey && inventory.bySecret(url, data.apiKey);
    if (duplicate && duplicate !== members) fail('该上游已经保存此 Key，请直接使用原条目', 409);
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
      const agent = member?.agent ?? library;
      const id = member?.record.id ?? keyId;
      updateAgentManagement(agent, (current) => {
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
          protocol:
            agent === 'claude'
              ? 'anthropic_messages'
              : member && member !== selected
                ? (prior?.fields.protocol ?? f.protocol)
                : f.protocol,
          models,
          availableModels: available,
          defaultModel,
          ...(f.providerRateMultiplier !== undefined
            ? { providerRateMultiplier: f.providerRateMultiplier }
            : prior?.fields.providerRateMultiplier !== undefined
              ? { providerRateMultiplier: prior.fields.providerRateMultiplier }
              : {}),
        };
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
        if (agent === library) delete fields.baseUrl;
        if (agent === 'codex' && f.modelContextOverrides !== undefined) fields.apiWindowsImported = true;
        if (!prior || data.apiKey) {
          const key = credential(data.apiKey);
          getDb()
            .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
            .run(apiSecretName(agent, id), sealAgentSecret(key, agent + '-provider:' + id));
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
  })();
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

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getDb } from '../../db/index.js';
import { apiSecret, apiSecretName, assertKeyUnused, library, upstreamRows } from './api-keys.js';
import { getAgent, agentDescriptors } from './registry.js';
import { canUseEnvironment, environmentAccessChanged } from './environment-access.js';
import { credential, endpoint, fail, modelList } from './api-validation.js';
import {
  readAgentManagement,
  sealAgentSecret,
  updateAgentManagement,
  type StoredProvider,
} from './management-store.js';
import { saveModelCapabilities, saveModelImageOverrides } from './model-capabilities.js';
import { providerRateFields, saveModelRates } from './provider-pricing.js';
import type { AgentProviderState } from './types.js';

const label = z
  .string()
  .trim()
  .max(80)
  .regex(/^[^\x00-\x1f]*$/);
const name = label.min(1);
const id = z.string().min(1).max(64);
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
      ...['group', 'account', 'protocol', 'availableModels', 'modelCapabilities', 'modelImageOverrides'].map((key) => ({
        key,
        label: key,
        type: 'text' as const,
        value: fields[key],
      })),
    ],
  };
}
export function listUpstreams() {
  const keys = readAgentManagement(library).providers;
  return upstreamRows().map(({ id, name, fields }) => {
    const baseUrl = String(fields.baseUrl);
    return {
      id,
      name,
      baseUrl,
      initialize: fields.initialize ?? [],
      keys: keys.filter((p) => p.fields.upstreamId === id).map((p) => describe(p, baseUrl)),
    };
  });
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
  if (parsed.data.baseUrl !== undefined) fail('已有上游请使用上游 ID');
  const upstream = upstreamRows().find((p) => p.id === upstreamId);
  if (!upstream) fail('上游不存在', 404);
  const saved =
    providerId &&
    readAgentManagement(library).providers.find((p) => p.id === providerId && p.fields.upstreamId === upstreamId);
  if (providerId && !saved) fail('Key 不属于该上游', 400);
  return {
    protocol: parsed.data.protocol,
    url: endpoint(upstream.fields.baseUrl),
    key: credential(apiKey || (saved && apiSecret(library, saved.id))),
  };
}
export async function detectUpstream(body: unknown) {
  const { url, key, protocol } = probeCredentials(body);
  const probe = agentDescriptors()
    .map((a) => getAgent(a.id).management.apiKeyProbe)
    .find((p) => p?.mode === (protocol ?? 'auto'));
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
  if (data.id) fail('修改 Key 需要上游 ID');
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
  getDb().transaction(() => {
    if (data.action === 'save_upstream' || data.action === 'delete_upstream') {
      updateAgentManagement('api-upstreams', (current) => {
        const prior = current.providers.find((p) => p.id === data.id);
        if (data.id && !prior) fail('上游不存在', 404);
        const used = prior && readAgentManagement(library).providers.some((p) => p.fields.upstreamId === prior.id);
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
    updateAgentManagement(library, (current) => {
      const prior = current.providers.find((p) => p.id === data.id);
      if (data.id && !prior) fail('Key 不存在', 404);
      if (data.action === 'initialize') {
        if (!prior?.enabled) fail('Key 已停用', 409);
        keyId = prior.id;
        initialize = data.initialize;
        return current;
      }
      if (data.action === 'delete_key') {
        assertKeyUnused(data.id);
        getDb().prepare('DELETE FROM settings WHERE key=?').run(apiSecretName(library, data.id));
        current.providers = current.providers.filter((p) => p.id !== data.id);
        return current;
      }
      const upstream = parentFor(data);
      if (!upstream) fail('上游不存在', 404);
      if (prior?.enabled && data.enabled === false) assertKeyUnused(prior.id);
      if (prior && prior.fields.upstreamId !== upstream.id) fail('Key 不能转移到其他上游');
      const account = data.account ?? prior?.fields.account ?? '',
        group = data.group ?? prior?.fields.group ?? '';
      if (
        current.providers.some(
          (p) =>
            p !== prior && p.fields.upstreamId === upstream.id && p.fields.account === account && p.name === data.name,
        )
      )
        fail('该账号下的 Key 名称已存在', 409);
      const id = data.id ?? '_key_' + randomUUID().replaceAll('-', '').slice(0, 24);
      const f = data.fields,
        models = modelList(f.models),
        available = modelList(f.availableModels ?? models);
      const defaultModel = f.defaultModel ?? models[0];
      if (!models.includes(defaultModel) || models.some((m) => !available.includes(m)))
        fail('请检查已启用的模型与默认模型');
      const baseUrl = upstream.fields.baseUrl;
      const fields: StoredProvider['fields'] = {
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
      keyId = id;
      const targets = data.initialize ?? prior?.fields.initialize ?? upstream.fields.initialize;
      fields.initialize = Array.isArray(targets) ? targets : [];
      if (data.enabled ?? prior?.enabled ?? true) initialize = fields.initialize;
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
      saveModelCapabilities(fields, prior?.fields, f.modelCapabilities, available);
      saveModelImageOverrides(fields, prior?.fields, f.modelImageOverrides, available);
      delete fields.baseUrl;
      if (!prior || data.apiKey) {
        const key = credential(data.apiKey);
        getDb()
          .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
          .run(apiSecretName(library, id), sealAgentSecret(key, library + '-provider:' + id));
      }
      const item = { id, name: data.name, kind: 'api', enabled: data.enabled ?? prior?.enabled ?? true, fields };
      if (prior) Object.assign(prior, item);
      else current.providers.push(item);
      return current;
    });
  })();
  environmentAccessChanged();
  const ports = agentDescriptors().map((a) => getAgent(a.id).management);
  if (data.action === 'delete_key' || (data.action === 'save_key' && data.enabled === false)) {
    const removed = data.id ?? keyId;
    await Promise.all(ports.map((p) => p.releaseApiKey?.(removed)));
  }
  const initialization = await Promise.all(
    initialize.map(async (agent) => {
      try {
        if (!canUseEnvironment('codex', 'provider:' + keyId, user)) throw Error();
        const status = await getAgent(agent).management.initializeApiKey!(keyId, user);
        return { agent, status };
      } catch {
        return { agent, status: 'failed' as const };
      }
    }),
  );
  return { upstreams: listUpstreams(), initialization, keyId };
}

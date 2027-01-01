import { modelEffortChoices, modelAccount, useChatCompletions, type ModelSource } from '../model-source.js';
import { refreshStoredProviderBilling } from '../provider-billing.js';
import { providerModelMetadata, providerRateFields, saveModelRates } from '../provider-pricing.js';
import { getDb } from '../../../db/index.js';
import { environmentAccessChanged, environmentUserOverride } from '../environment-access.js';
import {
  readAgentManagement,
  updateAgentManagement,
  sealAgentSecret,
  type StoredProvider,
} from '../management-store.js';
import { applyImageOverride, modelImageOverride, saveApiWindows, saveModelCapabilities, saveModelImageOverrides } from '../model-capabilities.js';
import type {
  AgentManagementPort,
  AgentManagementState,
  AgentProviderState,
  AgentProviderInput,
} from '../types.js';
import type { Driver } from './protocol.js';

import {apiAlias,assertKeyUnused,apiSources,forEngine,apiSecret,apiSecretName,sealed as sealedCredential} from '../api-keys.js';
import { fail, endpoint, modelList, credential } from '../api-validation.js';
export function managedProviders(agent: string, owner: ModelSource, limits?: Driver['modelLimits']) {
  const all = () => readAgentManagement(agent).providers;
  const binding = (p: StoredProvider) =>
    (p.kind === 'shared_api' || p.fields.legacyBinding ? 'linked:' : 'api:') + agent + ':' + p.id;
  const secretName = (id: string) => apiSecretName(agent, id);
  const purpose = (id: string) => agent + '-provider:' + id;
  function sealed(id: string) {
    return sealedCredential(agent, id);
  }
  function key(id: string) {
    return credential(apiSecret(agent, id));
  }
  function describe(p: StoredProvider): AgentProviderState {
    const { id, name, enabled, kind, fields } = p;
    const models = Array.isArray(fields.models) ? fields.models : [];
    const detailedChat = kind === 'api' && typeof fields.baseUrl === 'string' && URL.canParse(fields.baseUrl)
      && models.length > 0 && models.every(model => useChatCompletions({baseUrl:String(fields.baseUrl), chat:false}, model));
    const configured = !!sealed(id) && kind === 'api';
    return {
      id,
      name,
      kind,
      enabled,
      managed: true,
      models,
      defaultModel: typeof fields.defaultModel === 'string' ? fields.defaultModel : null,
      status: configured && enabled ? 'ready' : 'warning',
      statusText:
        kind === 'shared_api'
          ? '待转为独立配置'
          : !enabled
            ? '已停用'
            : configured
              ? '已配置'
              : '缺少 API Key',
      authentication: { status: configured ? 'authenticated' : 'missing', mode: 'api', method: 'API Key' },
      fields: [
        { key: 'baseUrl', label: 'OpenAI 兼容 API 地址', type: 'text', value: fields.baseUrl },
        { key: 'envKey', label: 'API Key', type: 'password', configured, value: '' },
        ...(kind === 'api' ? providerRateFields(fields.baseUrl, fields) : []),
        { key: 'availableModels', label: '可选模型', type: 'string-list', value: fields.availableModels },
        ...['protocol', 'modelCapabilities', 'modelContextOverrides', 'modelImageOverrides'].map((key) => ({
          key,
          label: key,
          type: 'text' as const,
          value: key === 'protocol' && detailedChat ? 'chat_completions' : fields[key],
        })),
      ],
    };
  }
  // Both the picker and the gateway's per-request authorization must keep
  // the original route. Display aliases cannot identify a billable key.
  const sharedKey = (id: string) => id.slice(owner.bindingFor('').length);
  function providers(user: string, selected?: string | null) {
    const local = all().flatMap((p) => {
      const id = binding(p);
      // A bound request needs only its own authorization, credentials and model choices.
      if (selected && selected !== id) return [];
      if (!p.enabled || environmentUserOverride(id, user) === false) return [];
      if (p.kind === 'shared_api') {
        const item = owner.choices(user).find((o) => o.id === owner.bindingFor(p.id));
        return item ? [{ ...item, id, name: p.name, api_key_id:p.id }] : [];
      }
      const { allowedUsers, models, defaultModel, protocol } = forEngine(p,agent).fields;
      if (
        p.kind !== 'api' ||
        (Array.isArray(allowedUsers) && !allowedUsers.includes(user)) ||
        !Array.isArray(models) ||
        !models.length ||
        !sealed(p.id)
      )
        return [];
      return [
        { id, name: p.name, api_key_id:apiAlias(agent,p.id), models, ...modelEffortChoices(models,protocol), defaultModel: models.find((m) => m === defaultModel) ?? models[0] },
      ];
    });
    if (selected) return local;
    const sources=new Map(apiSources().map(p=>[owner.bindingFor(p.id),p]));
    const shared=owner.choices(user,undefined,agent).flatMap(choice=>{
      const p=sources.get(choice.id);
      if(p?.fields.sourceAgent===agent||local.some(item=>item.id===choice.id))return [];
      return [{...choice,api_key_id:sharedKey(choice.id),
        defaultModel:p?String(forEngine(p,agent).fields.defaultModel||choice.defaultModel):choice.defaultModel}];
    });
    return [...local,...shared];
  }
  // Preserve the original binding when restoring a session from an older client.
  const source: ModelSource = {
    ...owner,
    account(user,id) {
      if (id.startsWith(owner.bindingFor(''))) return owner.account(user,id);
      const p=all().find(item=>binding(item)===id);
      if (!p?.enabled) fail('Provider 不可用');
      if(p.kind==='shared_api') return owner.account(user,owner.bindingFor(p.id));
      return modelAccount(agent, owner.bindingFor(apiAlias(agent,p.id)), id, 'API', undefined,
        p.fields.baseUrl,p.fields.protocol);
    },
    choices: (user, id) => {
      if (id?.startsWith(owner.bindingFor(''))) {
        const choice = owner.choices(user,id,agent).find(item=>item.id===id);
        if(!choice)return [];
        const key=id.startsWith(owner.bindingFor('_key_')) ? apiSources().find(p=>owner.bindingFor(p.id)===id) : undefined;
        if(key?.fields.sourceAgent===agent)return [];
        return [{...choice,api_key_id:sharedKey(id),defaultModel:key?String(forEngine(key,agent).fields.defaultModel||choice.defaultModel):choice.defaultModel}];
      }
      return providers(user, id);
    },
    removed(id) {
      const p = all().find((item) => binding(item) === id);
      if (p) return p.kind === 'shared_api' && owner.removed(owner.bindingFor(p.id));
      return !id.startsWith(owner.bindingFor('')) || owner.removed(id);
    },
    route(id, options) {
      if (id.startsWith(owner.bindingFor(''))) return owner.route(id, options);
      const p = all().find((item) => binding(item) === id);
      if (!p) fail('Provider 不存在', 404);
      if (!p.enabled) fail('Provider 已停用');
      if (p.kind === 'shared_api') return owner.route(owner.bindingFor(p.id), options);
      return owner.route(owner.bindingFor(apiAlias(agent,p.id)), options);
    },
  };
  function convert(p: StoredProvider, user?: string) {
    if (!user || !getDb().prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND disabled=0").get(user))
      fail('仅管理员可转换旧配置', 403);
    const original = owner.bindingFor(p.id);
    const item = owner.choices(user).find((o) => o.id === original);
    if (!item) fail('原 Provider 不可用或没有使用权限', 403);
    const users = getDb().prepare('SELECT id FROM users WHERE disabled=0 LIMIT 1001').all() as {
      id: string;
    }[];
    if (users.length > 1000) fail('无法安全迁移使用权限', 409);
    const allowedUsers = users
      .filter((u) => owner.choices(u.id).some((o) => o.id === original))
      .map((u) => u.id);
    const route = owner.route(original);
    if (route.send || route.delegated) fail("订阅账号无法转换为 API Key");
    return {
      apiKey: route.key,
      allowedUsers,
      fields: {
        baseUrl: route.baseUrl,
        protocol: route.chat ? 'chat_completions' : 'responses',
        models: item.models,
        defaultModel: item.defaultModel,
      },
    };
  }
  function save(id: string, input: AgentProviderInput, create: boolean, user?: string) {
    if (
      typeof id !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) ||
      (input.id !== undefined && input.id !== id)
    )
      fail('Provider ID 无效');
    if (input.kind !== undefined && input.kind !== 'api') fail('只支持 API Key');
    updateAgentManagement(agent, (current) => {
      const prior = current.providers.find((p) => p.id === id);
      if (create && prior) fail('Provider ID 已存在', 409);
      if (!create && !prior) fail('Provider 不存在', 404);
      const old = prior?.fields;
      if (old?.sharedKeyId) fail('请在上游中编辑共享 Key',409);
      const name = typeof input.name === 'string' ? input.name.trim() : (prior?.name ?? id);
      if (!name || name.length > 80 || /[\u0000-\u001f]/.test(name)) fail('显示名称无效');
      if (current.providers.some((p) => p.id !== id && p.name === name)) fail('显示名称已存在', 409);
      if (prior?.kind === 'shared_api' && (input.kind !== 'api' || Object.keys(input).length !== 1))
        fail('请先转换旧配置');
      const migration = prior?.kind === 'shared_api' ? convert(prior, user) : undefined;
      const data: StoredProvider['fields'] = migration?.fields ?? input.fields ?? {};
      const baseUrl = endpoint(data.baseUrl ?? old?.baseUrl);
      const apiKey = migration?.apiKey ?? input.apiKey;
      if (apiKey !== undefined && typeof apiKey !== 'string') fail('API Key 无效');
      if (!apiKey && (create || baseUrl !== old?.baseUrl || !sealed(id)))
        fail('新增或更换地址时请填写 API Key');
      const models = modelList(data.models ?? old?.models);
      const available = modelList(
        data.availableModels ?? [
          ...new Set([...(Array.isArray(old?.availableModels) ? old.availableModels : []), ...models]),
        ],
      );
      if (models.some((m) => !available.includes(m))) fail('启用的模型不在可选列表中');
      const defaultModel = data.defaultModel ?? models.find((m) => m === old?.defaultModel) ?? models[0];
      if (typeof defaultModel !== 'string' || !models.includes(defaultModel)) fail('默认模型必须已启用');
      const protocol = data.protocol ?? old?.protocol ?? 'responses';
      if (protocol !== 'responses' && protocol !== 'chat_completions') fail('只支持 OpenAI 兼容协议');
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') fail('启用状态无效');
      const fields: StoredProvider['fields'] = {
        baseUrl,
        protocol,
        models,
        availableModels: available,
        defaultModel,
      };
      if (migration || old?.legacyBinding) {
        fields.legacyBinding = true;
        fields.allowedUsers = migration?.allowedUsers ?? old?.allowedUsers ?? [];
      }
      if (data.providerRateMultiplier !== undefined) fields.providerRateMultiplier = data.providerRateMultiplier;
      else if (old?.baseUrl === baseUrl && old.providerRateMultiplier !== undefined)
        fields.providerRateMultiplier = old.providerRateMultiplier;
      saveModelRates(fields, old?.baseUrl === baseUrl ? old : undefined);
      saveModelCapabilities(fields, old, data.modelCapabilities, available);
      saveApiWindows(fields, old, data.modelContextOverrides, available);
      saveModelImageOverrides(fields, old, data.modelImageOverrides, available);
      if (apiKey)
        getDb()
          .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
          .run(secretName(id), sealAgentSecret(credential(apiKey), purpose(id)));
      const next = { id, name, kind: 'api', enabled: input.enabled ?? prior?.enabled ?? true, fields };
      if (prior) Object.assign(prior, next);
      else current.providers.push(next);
      return current;
    });
    environmentAccessChanged();
  }
  function management(base: AgentManagementState): Partial<AgentManagementPort> {
    const inspect = async () => ({
      ...base,
      providers: all().map(describe),
      checkedAt: new Date().toISOString(),
    });
    return {
      inspect,
      refreshProviderBilling: (providerId) =>
        refreshStoredProviderBilling(agent, (p) => p.kind === 'api' && sealed(p.id) ? key(p.id) : '', { providerId }),
      catalogProviders: () =>
        all()
          .filter((p) => p.kind === 'api' && p.enabled)
          .map(describe),
      detectProvider: async (input = {}) => {
        const prior = input.providerId
          ? all().find((p) => p.id === input.providerId && p.kind === 'api')
          : undefined;
        if (input.providerId && !prior) fail('Provider 不存在', 404);
        const address = endpoint(input.endpoint ?? prior?.fields.baseUrl);
        if (!input.apiKey && (!prior || address !== prior.fields.baseUrl))
          fail('新增或更换地址时请填写 API Key');
        const secret = input.apiKey ? credential(input.apiKey) : key(prior!.id);
        const result = await owner
          .probe(address, secret)
          .catch(() => fail('探测失败，请检查地址、API Key 和兼容协议'));
        if (JSON.stringify(result).includes(secret)) fail('探测结果包含敏感信息');
        if (result.protocol === 'gemini') fail('只支持 OpenAI 兼容协议');
        return result;
      },
      createProvider: async (input, user) => {
        save(input.id ?? '', input, true, user);
        return inspect();
      },
      updateProvider: async (id, input, _progress, user) => {
        save(id, input, false, user);
        return inspect();
      },
      deleteProvider: async (id) => {
        updateAgentManagement(agent, (current) => {
          const p = current.providers.find((item) => item.id === id);
          if (!p) fail('Provider 不存在', 404);
          if (p.fields.sharedKeyId) fail('请在上游中管理共享 Key',409);
          if (
            getDb()
              .prepare(
                "SELECT 1 FROM sessions WHERE agent_environment_id=? AND status IN ('pending','launching','running','detached','released') LIMIT 1",
              )
              .get(binding(p))
          )
            fail('仍有 agent 使用此 Provider，请先关闭', 409);
          assertKeyUnused(apiAlias(agent,id));
          getDb().prepare('DELETE FROM settings WHERE key=?').run(secretName(id));
          return { ...current, providers: current.providers.filter((item) => item.id !== id) };
        });
        environmentAccessChanged();
        return inspect();
      },
    };
  }
  function metadataFor(id: string) {
    const local = all().find((p) => binding(p) === id);
    const fields = local?.kind === 'shared_api' ? owner.metadata?.(owner.bindingFor(local.id)) : local?.fields ?? owner.metadata?.(id);
    return (model: string) => {
      const data = providerModelMetadata(model, fields?.baseUrl, fields);
      const image = modelImageOverride(fields, model);
      if (image !== undefined) data.input_modalities = applyImageOverride(data.input_modalities, image);
      if (!limits) return data;
      return {
        ...data,
        context_window: Math.min(data.context_window ?? limits.contextWindow, limits.contextWindow),
        max_output_tokens: limits.maxTokens,
      };
    };
  }
  return { source, providers, management, metadataFor };
}

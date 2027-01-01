import { modelEffortChoices, modelAccount, type ModelSource } from '../model-source.js';
import { refreshStoredProviderBilling } from '../provider-billing.js';
import { providerModelMetadata, providerRateFields } from '../provider-pricing.js';
import { environmentUserOverride } from '../environment-access.js';
import {
  readAgentManagement,
  type StoredProvider,
} from '../management-store.js';
import { applyImageOverride, modelImageOverride } from '../model-capabilities.js';
import type {
  AgentManagementPort,
  AgentManagementState,
  AgentProviderState,
} from '../types.js';
import type { Driver } from './protocol.js';

import {apiAlias,apiSourceById,apiSources,forEngine,apiSecret,sealed as sealedCredential} from '../api-keys.js';
import { fail, credential } from '../api-validation.js';
export function managedProviders(agent: string, owner: ModelSource, limits?: Driver['modelLimits']) {
  const all = () => readAgentManagement(agent).providers;
  const binding = (p: StoredProvider) =>
    (p.kind === 'shared_api' || p.fields.legacyBinding ? 'linked:' : 'api:') + agent + ':' + p.id;
  function sealed(id: string) {
    return sealedCredential(agent, id);
  }
  function key(id: string) {
    return credential(apiSecret(agent, id));
  }
  function describe(p: StoredProvider): AgentProviderState {
    const { id, name, enabled, kind, fields } = p;
    const models = Array.isArray(fields.models) ? fields.models : [];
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
          ? '历史绑定'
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
          value: fields[key],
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
        const key=id.startsWith(owner.bindingFor('_key_')) ? apiSourceById(sharedKey(id)) : undefined;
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

import {sealedApiSecret} from '../api-keys.js';
import {config} from '../../../config.js';
import { detectProviderProtocol } from './provider-probe.js';
import { canUseEnvironment } from '../environment-access.js';
import { providerRemoved, runtimeProviders, deriveAgentSecret } from '../management-store.js';
import { providerApiKey, providerApiKeyConfigured } from './management.js';
import type { ModelSource } from '../stdio/provider.js';

function providers(user: string,agent?: string|null) {
  return runtimeProviders('codex').flatMap(({ id, name, fields, enabled }) => {
    const binding = 'provider:' + id;
    if (
      !enabled ||
      (fields.authMode && fields.authMode !== 'api') ||
      typeof fields.baseUrl !== 'string' ||
      !fields.baseUrl ||
      !['responses', 'chat_completions','anthropic_messages','gemini'].includes(String(fields.protocol ?? 'responses')) ||
      !Array.isArray(fields.models) ||
      !fields.models.length ||
      !canUseEnvironment('codex', id === 'native' ? 'native' : binding, user) ||
      (id.startsWith('_key_')?!sealedApiSecret({id,name,fields,enabled,kind:'shared'}):!id.startsWith('_claude_')&&!providerApiKeyConfigured(id))
    )
      return [];
    const models = fields.models.filter((model) => /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(model));
    if (!models.length) return [];
    return [
      { id: binding, name, models, defaultModel: models.find((m) => m === (agent&&fields['default:'+agent]||fields.defaultModel)) ?? models[0] },
    ];
  });
}

// Read-only sharing never grants control over a source engine or subscription.
export const sharedApi: ModelSource = {
  probe: detectProviderProtocol,
  bindingFor: (id) => 'provider:' + id,
  choices: providers,
  removed: (binding) => providerRemoved('codex', binding.slice(9)),
  metadata:binding=>runtimeProviders('codex').find(p=>'provider:'+p.id===binding)?.fields,
  route(binding) {
    const id = binding.slice(9);
    const provider = runtimeProviders('codex').find((p) => p.id === id && p.enabled);
    if (!provider || typeof provider.fields.baseUrl !== 'string') throw Error('Provider 不可用');
    const bridge=['gemini','anthropic_messages'].includes(String(provider.fields.protocol));
    const key = bridge?deriveAgentSecret('codex-responses-bridge:'+id):providerApiKey(id);
    if (!key) throw Error('Provider 未配置 API Key');
    return {billing:provider.fields, baseUrl: bridge?'http://127.0.0.1:'+config.port+'/api/codex-providers/'+encodeURIComponent(id)+'/v1':provider.fields.baseUrl, chat: provider.fields.protocol === 'chat_completions', key };
  },
};

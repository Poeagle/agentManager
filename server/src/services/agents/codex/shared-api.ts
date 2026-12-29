import { sealedApiSecret } from '../api-keys.js';
import { config } from '../../../config.js';
import { detectProviderProtocol } from './provider-probe.js';
import { canUseEnvironment } from '../environment-access.js';
import { providerRemoved, runtimeProviders, deriveAgentSecret } from '../management-store.js';
import { providerApiKey, providerApiKeyConfigured } from './management.js';
import type { ModelSource } from '../stdio/provider.js';

import { subscriptionAccounts, sendSubscription } from './subscription.js';
import { grokCredentialConfigured } from './grok-subscription.js';
import { geminiCredentialConfigured } from './gemini-subscription.js';

function signedIn(id: string) {
  return grokCredentialConfigured(id) || geminiCredentialConfigured(id);
}

function providers(user: string, only?: string | null, agent?: string) {
  return runtimeProviders('codex').flatMap(({ id, name, fields, enabled }) => {
    const binding = 'provider:' + id;
    if (only && only !== binding) return [];
    if (
      !enabled ||
      (fields.authMode && fields.authMode !== 'api' && !signedIn(id)) ||
      typeof fields.baseUrl !== 'string' ||
      !fields.baseUrl ||
      !['responses', 'chat_completions', 'anthropic_messages', 'gemini'].includes(
        String(fields.protocol ?? 'responses'),
      ) ||
      !Array.isArray(fields.models) ||
      !fields.models.length ||
      !canUseEnvironment('codex', id === 'native' ? 'native' : binding, user) ||
      (id.startsWith('_key_')
        ? !sealedApiSecret({ id, name, fields, enabled, kind: 'shared' })
        : !id.startsWith('_claude_') && !providerApiKeyConfigured(id) && !signedIn(id))
    )
      return [];
    const models = fields.models.filter((model) => /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(model));
    if (!models.length) return [];
    const brand =
      fields.authMode === 'grok_subscription' ? 'Grok' : fields.authMode === 'gemini_subscription' ? 'Gemini' : '';
    return [
      {
        id: binding,
        name: brand && !name.toLowerCase().includes(brand.toLowerCase()) ? brand + ' · ' + name : name,
        models,
        defaultModel:
          models.find((m) => m === ((agent && fields['default:' + agent]) || fields.defaultModel)) ?? models[0],
      },
    ];
  });
}

// An account alias grants inference only. Never copy a subscription into API settings.
export const sharedApi: ModelSource = {
  probe: detectProviderProtocol,
  bindingFor: (id) => 'provider:' + id,
  choices: (user, only, agent) => [
    ...(only?.startsWith('provider:_sub_') ? [] : providers(user, only, agent)),
    ...(!only || only.startsWith('provider:_sub_') ? subscriptionAccounts(user, only?.slice(9)) : []).map(
      ({ alias, name, accountName, catalog }) => ({
        id: 'provider:' + alias,
        name,
        ...(only ? { accountName } : {}),
        models: catalog.models,
        defaultModel: catalog.defaultModel,
        reasoning_efforts: catalog.efforts,
      }),
    ),
  ],
  removed: (binding) => providerRemoved('codex', binding.slice(9)),
  metadata: (binding) => runtimeProviders('codex').find((p) => 'provider:' + p.id === binding)?.fields,
  route(binding) {
    const id = binding.slice(9);
    if (id.startsWith('_sub_'))
      return {
        baseUrl: 'https://chatgpt.com',
        chat: false,
        key: '',
        send: (user, conversation, payload, signal, usage) => sendSubscription(id, user, conversation, payload, signal, usage),
      };
    const provider = runtimeProviders('codex').find((p) => p.id === id && p.enabled);
    if (!provider || typeof provider.fields.baseUrl !== 'string') throw Error('Provider 不可用');
    const bridge = signedIn(id) || ['gemini', 'anthropic_messages'].includes(String(provider.fields.protocol));
    const key = bridge ? deriveAgentSecret('codex-responses-bridge:' + id) : providerApiKey(id);
    if (!key) throw Error('Provider 未配置 API Key');
    return {
      delegated: bridge,
      promptCacheKey: provider.fields.authMode === 'grok_subscription',
      billing: provider.fields,
      baseUrl: bridge
        ? 'http://127.0.0.1:' + config.port + '/api/codex-providers/' + encodeURIComponent(id) + '/v1'
        : provider.fields.baseUrl,
      chat: provider.fields.protocol === 'chat_completions',
      key,
    };
  },
};

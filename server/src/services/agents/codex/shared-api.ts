import { canUseEnvironment } from '../environment-access.js';
import { providerRemoved, readAgentManagement } from '../management-store.js';
import { providerApiKey, providerApiKeyConfigured } from './management.js';
import type { ModelSource } from '../stdio/provider.js';

function providers(user: string) {
  return readAgentManagement('codex').providers.flatMap(({ id, name, fields, enabled }) => {
    const binding = 'provider:' + id;
    if (
      !enabled ||
      (fields.authMode && fields.authMode !== 'api') ||
      typeof fields.baseUrl !== 'string' ||
      !fields.baseUrl ||
      !['responses', 'chat_completions'].includes(String(fields.protocol ?? 'responses')) ||
      !Array.isArray(fields.models) ||
      !fields.models.length ||
      !canUseEnvironment('codex', id === 'native' ? 'native' : binding, user) ||
      !providerApiKeyConfigured(id)
    )
      return [];
    const models = fields.models.filter((model) => /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(model));
    if (!models.length) return [];
    return [
      { id: binding, name, models, defaultModel: models.find((m) => m === fields.defaultModel) ?? models[0] },
    ];
  });
}

// Read-only sharing never grants control over a source engine or subscription.
export const sharedApi: ModelSource = {
  sharedApi: (user) => ({
    agent_id: 'codex',
    provider_ids: providers(user).map(({ id }) => id.slice('provider:'.length)),
  }),
  bindingFor: (id) => 'provider:' + id,
  choices: providers,
  removed: (binding) => providerRemoved('codex', binding.slice(9)),
  route(binding) {
    const id = binding.slice(9);
    const provider = readAgentManagement('codex').providers.find((p) => p.id === id && p.enabled);
    if (!provider || typeof provider.fields.baseUrl !== 'string') throw Error('Provider 不可用');
    const key = providerApiKey(id);
    if (!key) throw Error('Provider 未配置 API Key');
    return { baseUrl: provider.fields.baseUrl, chat: provider.fields.protocol === 'chat_completions', key };
  },
};

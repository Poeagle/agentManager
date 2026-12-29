import { accountLabel, keyInventory, sealedApiSecret } from '../api-keys.js';
import { config } from '../../../config.js';
import { detectProviderProtocol } from './provider-probe.js';
import { canUseEnvironment } from '../environment-access.js';
import {
  type StoredProvider,
  providerRemoved,
  runtimeProviders,
  deriveAgentSecret,
} from '../management-store.js';
import { providerApiKey, providerApiKeyConfigured } from './management.js';
import { modelAccount, type AccountSource } from '../model-source.js';

import { isGrokCliProxy, grokCredentialConfigured, readGrokCredential } from './grok-subscription.js';
import {
  isGeminiCodeAssist,
  geminiCredentialConfigured,
  readGeminiCredential,
} from './gemini-subscription.js';

// Login adapters own their OAuth state and refresh. An API key must never
// inherit an unrelated subscription just because their stored IDs coincide.
const logins = new Map([
  [
    'grok_subscription',
    {
      kind: 'Grok',
      matches: isGrokCliProxy,
      configured: grokCredentialConfigured,
      promptCacheKey: true,
      identity: (id: string) => readGrokCredential(id)?.email,
    },
  ],
  [
    'gemini_subscription',
    {
      kind: 'Gemini',
      matches: isGeminiCodeAssist,
      configured: geminiCredentialConfigured,
      promptCacheKey: false,
      identity: (id: string) => {
        const c = readGeminiCredential(id);
        return c?.email && JSON.stringify([c.email, c.projectId]);
      },
    },
  ],
]);

function loginFor(id: string, fields: StoredProvider['fields']) {
  const endpoint = String(fields.baseUrl);
  if (fields.authMode) {
    const login = logins.get(String(fields.authMode));
    return login?.matches(endpoint) ? login : undefined;
  }
  // Older configurations can predate authMode. Match both endpoint and credential.
  return [...logins.values()].find((login) => login.matches(endpoint) && login.configured(id));
}

function providers(user: string, only?: string | null, agent?: string) {
  return runtimeProviders('codex').flatMap(({ id, name, fields, enabled }) => {
    const binding = 'provider:' + id;
    if (only && only !== binding) return [];
    const login = loginFor(id, fields);
    if (
      !enabled ||
      (fields.authMode && fields.authMode !== 'api' && !login?.configured(id)) ||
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
        : !id.startsWith('_claude_') && !providerApiKeyConfigured(id) && !login?.configured(id))
    )
      return [];
    const models = fields.models.filter((model) => /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(model));
    if (!models.length) return [];
    const brand = login?.kind;
    return [
      {
        id: binding,
        name: brand && !name.toLowerCase().includes(brand.toLowerCase()) ? accountLabel(brand, name) : name,
        models,
        defaultModel:
          models.find((m) => m === ((agent && fields['default:' + agent]) || fields.defaultModel)) ??
          models[0],
      },
    ];
  });
}

// The identity map is for internal addresses and metering only. Resolve it on
// connection setup, never in the request path or to select credentials or grants.
export function gatewayAliases() {
  const aliases = new Map<string, string>();
  const groups = keyInventory().all.filter((group) => group.length > 1);
  if (!groups.length) return aliases;
  const providers = new Map(runtimeProviders('codex').map((p) => [p.id, p]));
  for (const group of groups) {
    let primary: string | undefined;
    for (const { route } of group) {
      const provider = providers.get(route);
      if (!provider?.enabled) continue;
      const { fields } = provider;
      if ((fields.authMode && fields.authMode !== 'api') || loginFor(route, fields)) continue;
      const binding = 'provider:' + route;
      const account = modelAccount(binding, binding, 'API', undefined, fields.baseUrl, fields.protocol);
      if (primary) aliases.set(account.id, primary);
      else primary = account.id;
    }
  }
  return aliases;
}

// The settings namespace and bridge URL remain compatible with existing logins.
export const configuredAccounts: AccountSource & { probe: typeof detectProviderProtocol } = {
  accepts: (binding) => binding.startsWith('provider:') && !binding.startsWith('provider:_sub_'),
  probe: detectProviderProtocol,
  choices: providers,
  account(user, binding) {
    const id = binding.slice(9);
    const provider = runtimeProviders('codex').find((p) => p.id === id && p.enabled);
    if (!provider) throw Error('账号不可用');
    const { fields } = provider;
    const login = loginFor(id, fields);
    if (fields.authMode && fields.authMode !== 'api' && !login?.configured(id)) throw Error('订阅未登录');
    return modelAccount(
      binding,
      id === 'native' ? 'native' : binding,
      login?.kind ?? 'API',
      login?.identity(id),
      fields.baseUrl,
      fields.protocol,
    );
  },
  removed: (binding) => providerRemoved('codex', binding.slice(9)),
  metadata: (binding) => runtimeProviders('codex').find((p) => 'provider:' + p.id === binding)?.fields,
  route(binding) {
    const id = binding.slice(9);
    const provider = runtimeProviders('codex').find((p) => p.id === id && p.enabled);
    if (!provider || typeof provider.fields.baseUrl !== 'string') throw Error('Provider 不可用');
    const login = loginFor(id, provider.fields);
    if (provider.fields.authMode && provider.fields.authMode !== 'api' && !login?.configured(id))
      throw Error('订阅未登录');
    const bridge = !!login || ['gemini', 'anthropic_messages'].includes(String(provider.fields.protocol));
    const key = bridge ? deriveAgentSecret('codex-responses-bridge:' + id) : providerApiKey(id);
    if (!key) throw Error('Provider 未配置 API Key');
    return {
      delegated: bridge,
      promptCacheKey: login?.promptCacheKey,
      billing: provider.fields,
      baseUrl: bridge
        ? 'http://127.0.0.1:' + config.port + '/api/codex-providers/' + encodeURIComponent(id) + '/v1'
        : provider.fields.baseUrl,
      chat: provider.fields.protocol === 'chat_completions',
      key,
    };
  },
};

import { openAiBaseUrl, protocolSelector } from './model-routing.js';
import { accountLabel, apiSourceById, keyInventory, routingSnapshot, routeConfigured, routeSecret } from './api-keys.js';
import { config } from '../../config.js';
import { detectProviderProtocol } from './provider-probe.js';
import {apiGrantOwner} from './legacy-provider-bindings.js';
import {canUseApiKey,providerRemoved,apiProviders,boundApiProvider} from './provider-interop.js';
import {responsesBridgeUrl,responsesBridgeKey} from './responses-endpoint.js';
import {type StoredProvider} from './management-store.js';
import {modelEffortChoices,modelAccount,type AccountSource} from './model-source.js';

type Login = {
  kind: string;
  configured(id: string): boolean;
  identity(id: string): string | undefined;
  promptCacheKey: boolean;
};
let loginFor: (id: string, fields: StoredProvider['fields']) => Login | undefined = () => undefined;
export function registerApiLogin(resolve: typeof loginFor) {
  loginFor = resolve;
  readAliases = routingSnapshot('aliases', buildAliases);
}

function providers(user: string, only?: string | null, agent?: string, sources = apiProviders()) {
  return sources.flatMap(({ id, name, fields, enabled }) => {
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
      !canUseApiKey(id, user) ||
      (!login?.configured(id) && !routeConfigured(id, fields))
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
        ...modelEffortChoices(models,fields.protocol),
        defaultModel:
          models.find((m) => m === ((agent && fields['default:' + agent]) || fields.defaultModel)) ??
          models[0],
      },
    ];
  });
}

function enabledSource(binding: string) {
  const id = binding.slice(9);
  const source = boundApiProvider(id);
  return source?.enabled ? source : undefined;
}

function providerAccount(provider: StoredProvider) {
  const id = provider.id;
  const binding = 'provider:' + id;
  const { fields } = provider;
  const login = loginFor(id, fields);
  if (fields.authMode && fields.authMode !== 'api' && !login?.configured(id)) throw Error('订阅未登录');
  return modelAccount(
    apiGrantOwner, binding,
    id === 'native' ? 'native' : binding,
    login?.kind ?? 'API',
    login?.identity(id),
    fields.baseUrl,
    fields.protocol,
  );
}

// Resolve a fresh snapshot on every request. Check the grant, model and account
// against that same snapshot before using its route.
export function authorizedApiProvider(user: string, binding: string, model: string, account: string) {
  const source = enabledSource(binding);
  if (!source || !providers(user, binding, undefined, [source])[0]?.models.includes(model)) return;
  if (providerAccount(source).id === account) return source;
}

// The identity map is for internal addresses and metering only. Resolve it on
// connection setup, never in the request path or to select credentials or grants.
let readAliases = routingSnapshot('aliases', buildAliases);
export function gatewayAliases() {
  return new Map(readAliases());
}

function buildAliases() {
  const aliases = new Map<string, string>();
  const groups = keyInventory().all.filter((group) => group.length > 1);
  if (!groups.length) return aliases;
  const providers = new Map(apiProviders().map((p) => [p.id, p]));
  for (const group of groups) {
    let primary: string | undefined;
    for (const { route } of group) {
      const provider = providers.get(route);
      if (!provider?.enabled) continue;
      const { fields } = provider;
      if ((fields.authMode && fields.authMode !== 'api') || loginFor(route, fields)) continue;
      const binding = 'provider:' + route;
      const account = modelAccount(apiGrantOwner, binding, binding, 'API', undefined, fields.baseUrl, fields.protocol);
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
  choices(user,binding,agent) {
    if (!binding) return providers(user,binding,agent);
    const bound = enabledSource(binding);
    return bound ? providers(user,binding,agent,[bound]) : [];
  },
  account(user, binding) {
    const provider = enabledSource(binding);
    if (!provider) throw Error('账号不可用');
    return providerAccount(provider);
  },
  removed: (binding) => providerRemoved(apiGrantOwner, binding.slice(9)),
  metadata: (binding) => apiSourceById(binding.slice('provider:'.length))?.fields ?? apiProviders().find((p) => 'provider:' + p.id === binding)?.fields,
  route(binding, options) {
    const id = binding.slice(9);
    const provider = enabledSource(binding);
    if (!provider || typeof provider.fields.baseUrl !== 'string') throw Error('Provider 不可用');
    const login = loginFor(id, provider.fields);
    if (provider.fields.authMode && provider.fields.authMode !== 'api' && !login?.configured(id))
      throw Error('订阅未登录');
    const selected = protocolSelector(provider.fields, options?.nativeMessages ? 'managed' :
      options?.customer ? 'customer' : 'responses', options?.nativeGemini)(options?.model, '');
    const protocol = selected || provider.fields.protocol;
    const messages = !!options?.nativeMessages && !login && protocol === 'anthropic_messages';
    const gemini = !!options?.nativeGemini && !login && protocol === 'gemini';
    const bridge = !!login || (!gemini && protocol === 'gemini') ||
      (!messages && protocol === 'anthropic_messages');
    const key = bridge ? responsesBridgeKey(id) : routeSecret(id);
    if (!key) throw Error('Provider 未配置 API Key');
    return {
      delegated: bridge,
      ...(gemini && {gemini}),
      ...(messages && { messages }),
      promptCacheKey: login?.promptCacheKey,
      billing: {...provider.fields, protocol},
      baseUrl: bridge
        ? responsesBridgeUrl(id,config.port)
        : messages || gemini ? provider.fields.baseUrl : openAiBaseUrl(provider.fields.baseUrl),
      chat: protocol === 'chat_completions',
      key,
    };
  },
};

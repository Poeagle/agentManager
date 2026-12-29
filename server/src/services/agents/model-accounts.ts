import { configuredAccounts, gatewayAliases } from './codex/shared-api.js';
import { codexAccounts } from './codex/subscription.js';
import type { ModelSource } from './model-source.js';

// Persisted bindings predate the shared gateway. Route by account source,
// independently of which agent, if any, is executing the request.
const sources = () => [configuredAccounts, codexAccounts];
function resolve(binding: string) {
  const source = sources().find((entry) => entry.accepts(binding));
  if (!source) throw Error('未知模型账号');
  return source;
}

export const modelAccounts: ModelSource = {
  gatewayAliases: () => gatewayAliases(),
  bindingFor: (id) => 'provider:' + id,
  probe: (...args) => configuredAccounts.probe(...args),
  choices: (user, binding, engine) =>
    binding
      ? resolve(binding).choices(user, binding, engine)
      : sources().flatMap((source) => source.choices(user, undefined, engine)),
  account: (user, binding) => resolve(binding).account(user, binding),
  route: (binding) => resolve(binding).route(binding),
  metadata: (binding) => resolve(binding).metadata?.(binding),
  removed: (binding) => resolve(binding).removed(binding),
};

import { configuredAccounts, gatewayAliases } from './shared-api.js';
import type { AccountSource, ModelSource } from './model-source.js';

// Persisted bindings predate the shared gateway. Route by account source,
// independently of which agent, if any, is executing the request.
const extensions: Array<() => AccountSource> = [];
const sources = () => [configuredAccounts, ...extensions.map(read => read())];
export function registerModelAccounts(source: () => AccountSource) {
  extensions.push(source);
}
function resolve(binding: string) {
  const source = sources().find((entry) => entry.accepts(binding));
  if (!source) throw Error('未知模型账号');
  return source;
}

export const sharedLoginProviders=()=>sources().flatMap(s=>s.sharedProviders?.()??[]);
export const loginUsageProviders=(user:string)=>sources().flatMap(s=>s.usageProviders?.(user)??[]);
export const loginAccountName=(binding:string)=>resolve(binding).accountName?.(binding);

export const modelAccounts: ModelSource = {
  gatewayAliases: () => gatewayAliases(),
  bindingFor: (id) => 'provider:' + id,
  probe: (...args) => configuredAccounts.probe(...args),
  authorizedChoice: (user, binding) => sources().find(s=>s.accepts(binding))?.authorizedChoice?.(user,binding),
  choices: (user, binding, engine) =>
    binding
      ? resolve(binding).choices(user, binding, engine)
      : sources().flatMap((source) => source.choices(user, undefined, engine)),
  account: (user, binding) => resolve(binding).account(user, binding),
  route: (binding, options) => resolve(binding).route(binding, options),
  metadata: (binding) => resolve(binding).metadata?.(binding),
  removed: (binding) => resolve(binding).removed(binding),
};

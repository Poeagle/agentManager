import type { AgentEnvironmentPort } from './types.js';
import { deriveAgentSecret, type StoredProvider } from './management-store.js';

export interface ModelAccount {
  agent: string;
  id: string;
  kind: string;
  environment: string;
  customerEligible: boolean;
}

// Retain previously issued customer addresses and grants. No engine, process,
// model or session ID participates in the account's public path.
export function modelAccount(
  agent: string,
  binding: string,
  environment: string,
  kind: string,
  login: string | undefined,
  endpoint: unknown,
  protocol: unknown,
): ModelAccount {
  const id = deriveAgentSecret(
    'customer-source:' + JSON.stringify([binding, kind, login, endpoint, protocol]),
  ).slice(0, 24);
  return { agent, id, kind, environment, customerEligible: kind === 'API' || !!login };
}

export type ModelChoice = ReturnType<NonNullable<AgentEnvironmentPort['choices']>>[number] & {
  accountName?: string;
};

// Only adapters that know the upstream has not received a model request may
// signal this. Ordinary fetch failures leave delivery and usage unknown.
export class ModelSetupError extends Error {
  constructor(
    readonly stage: 'authorization' | 'dns' | 'connect' | 'connect_timeout' | 'connect_reset' | 'certificate' | 'tls',
    readonly attempts: number,
    message = 'Upstream setup failed',
  ) {
    super(message);
  }
}

// Observe each HTTP attempt at the transport boundary, after any account setup.
export interface ModelRequestTiming {
  sending(request?: {
    method: 'POST' | 'WebSocket' | 'SDK';
    url: string | null;
    headers: Record<string, string>;
    payload: string;
  }): void;
  poolWait?(ms: number): void;
  /** Transport-added headers, when exposed by the client. */
  sentHeaders?(pairs: string[]): void;
  headers(upgrade?: 101): void;
}

export type SdkLimits = { concurrency: number; instances: number; idle_seconds: number };
export interface SdkPool {
  state(account: string): 'idle' | 'warming' | 'ready';
  prepare(user: string, account: string, limits: SdkLimits, current: () => boolean): Promise<void>;
  retain(account: string, keep: boolean): void;
  retire(account: string): void;
}
export type SdkRoute = { account: string; key: string; resume: boolean; limits: SdkLimits };
export type ModelRequestOptions = {
  sdk?: SdkRoute;
  timing?: ModelRequestTiming;
  turnState?: string | string[];
  clientPreferences?: {
    language?: string;
    betaFeatures?: string;
    requestId?: string;
    // A separate prompt cache key is scoped inside the resolved conversation.
    cacheVariant?: string;
    turn?: Record<string, string | number | boolean>;
  };
};

// Forward only a well-formed delay, never arbitrary upstream header text.
export function retryAfter(response: Response) {
  const value = response.headers.get('retry-after');
  if (response.status !== 429 || !value) return;
  if (/^\d{1,9}$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return value;
}

export interface ModelSource {
  gatewayAliases(): Map<string, string>;
  account(user: string, binding: string): ModelAccount;
  bindingFor(id: string): string;
  probe(endpoint: string, key: string): Promise<import('./types.js').AgentProviderDetection>;
  /** Persisted grant for existing sessions, independent of model discovery. */
  authorizedChoice?(user: string, binding: string): Pick<ModelChoice, 'id' | 'name' | 'accountName'> | undefined;
  choices(user: string, binding?: string | null, engine?: string): ModelChoice[];
  metadata?(binding: string): StoredProvider['fields'] | undefined;
  removed(binding: string): boolean;
  route(binding: string, options?: { model: string; nativeMessages?: boolean; nativeGemini?: boolean; customer?: boolean }): {
    messages?: boolean;
    gemini?: boolean;
    delegated?: boolean;
    // SDK requests must be representable without losing client controls.
    sdkPool?: SdkPool;
    acceptsSdk?: (payload: Record<string, unknown>) => boolean;
    promptCacheKey?: boolean;
    // Direct Responses only. Return the upstream tier or undefined for an invalid value.
    normalizeServiceTier?: (value: unknown) => string | undefined;
    // Translate supported aliases before the gateway validates inline tools and groups the request.
    normalizeResponses?: (payload: Record<string, unknown>, originalChat?: Readonly<Record<string, unknown>>) => void;
    // Only adapters that issue scoped, opaque continuation values opt in.
    turnStateHeader?: string;
    clientPreferences?: (
      headers: NodeJS.Dict<string | string[]>,
      cacheVariant?: string,
    ) => ModelRequestOptions['clientPreferences'];
    send?: (
      user: string,
      conversation: string,
      payload: Record<string, unknown>,
      signal: AbortSignal,
      usage?: { cwd: string; actor?: string; customerKeyId?: string },
      options?: ModelRequestOptions,
    ) => Promise<Response>;
    baseUrl: string;
    chat: boolean;
    key: string;
    billing?: StoredProvider['fields'];
  };
}
export interface AccountSource extends Pick<
  ModelSource,
  'choices' | 'authorizedChoice' | 'account' | 'route' | 'removed' | 'metadata'
> {
  accepts(binding: string): boolean;
  /** Grant-aware login sources expose catalogs without exporting credentials. */
  sharedProviders?(): StoredProvider[];
  usageProviders?(user:string): Array<{id:string;name:string}>;
  accountName?(binding:string):string|undefined;
}

// Only advertise the Responses models verified to accept all three efforts.
// A provider alias or a chat-completions route alone is insufficient evidence.
export function reasoningEfforts(model: string, chat: boolean): string[] {
  return !chat && (model === 'gpt-6.2-sol' || model === 'gpt-6.3-astra')
    ? ['default', 'low', 'medium', 'high']
    : [];
}

// Derive display metadata without opening a route or loading its API key.
export function modelEffortChoices(models: string[], protocol: unknown) {
  const entries = models.map(model => [model, reasoningEfforts(model, protocol==='chat_completions')] as const)
    .filter(([,levels]) => levels.length);
  return entries.length ? {reasoning_efforts: Object.fromEntries(entries)} : {};
}

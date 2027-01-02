import { openSdk, prewarmSdk, retainSdk, retireSdk, sdkState } from './sdk-runtime.js';
import { sdkWorkspace } from '../../tab-storage.js';
import { sdkInput, sdkSubscription } from './subscription-sdk.js';
import { accessCredentials } from './background-model.js';
import { accountLabel } from '../api-keys.js';
import { sendModelPost } from '../model-post.js';
import { subscriptionWebSocket } from './subscription-websocket.js';
import { observePool, subscriptionEndpoint } from './subscription-transport.js';
import { modelAccount, ModelSetupError, retryAfter, type AccountSource, type ModelRequestOptions } from '../model-source.js';
import {
  normalizeSubscriptionResponses,
  rejectsReasoning,
  subscriptionBody,
  subscriptionClient,
  subscriptionPreferences,
  routingHint,
  upstreamFingerprint,
  upstreamServiceTier,
  upstreamClientMetadata,
  isolatedSessionId,
  subscriptionInput,
  turnStateHeader,
  turnStateScope,
} from './subscription-request.js';
import { observeSubscription } from './subscription-usage.js';
import { createHash, randomUUID } from 'node:crypto';
import { cachedAccountStatus, officialSubscription } from './account-status.js';
import { allCodexEnvironments, engineForEnvironment, getCodexEnvironment, subscriptionAlias } from './environments.js';
import { runInCodexEngine } from './engine-context.js';
import { withCodexConnection } from './stream.js';
import {type StoredProvider} from '../management-store.js';
import {providerRemoved} from '../provider-interop.js';

import { cachedEngineModelCatalog } from './engine-balance.js';
import { getDb } from '../../../db/index.js';
import { canUseEnvironment } from '../environment-access.js';

// Reuse the existing periodic quota and model snapshots. A project listing
// must not open a transport, contact an upstream or start an agent.
function subscriptionSources(user?: string, only?: string) {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_account_status'").get())
    return [];
  if (user !== undefined && !db.prepare('SELECT 1 FROM users WHERE id=? AND disabled=0').get(user)) return [];
  return allCodexEnvironments(true).flatMap((e) => {
    if (only && subscriptionAlias(e.id) !== only) return [];
    if (!e.enabled || e.kind === 'provider' || (user !== undefined && !canUseEnvironment('codex', e.id, user)))
      return [];
    const status = cachedAccountStatus(e.id, e);
    if (!status.official_subscription || !status.account?.email) return [];
    return [{ environment: e, alias: subscriptionAlias(e.id), name: accountLabel('Codex', e.name), email: String(status.account.email) }];
  });
}

// Usage readers have no launch model cache. Resolve historical bindings from
// the same persisted account identity and grants on every connection.
function subscriptionUsageProviders(user: string) {
  return subscriptionSources(user).map(({ alias, name }) => ({ id: alias, name }));
}

export function subscriptionAccounts(user?: string, only?: string) {
  return subscriptionSources(user, only).flatMap(({ environment: e, alias, name, email }) => {
    const snapshot = cachedEngineModelCatalog(e.id, e);
    const allowed = snapshot.models.filter((m) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(m.model));
    const models = allowed.map((m) => m.model);
    if (!models.length) return [];
    const efforts = Object.fromEntries(allowed.map((m) => [m.model, m.efforts.map((e) => e.value)]));
    const catalog = {
      models,
      efforts,
      defaultModel: models.find((id) => id === snapshot.default_model) ?? models[0],
    };
    return [{ alias, account: e.id, accountName: e.name, name, email, catalog }];
  });
}

type Json = Record<string, any>;

function subscriptionProviders(): StoredProvider[] {
  return subscriptionAccounts().map(({ alias, name, catalog }) => ({
    id: alias,
    name,
    kind: 'shared',
    enabled: true,
    fields: {
      models: catalog.models,
      defaultModel: catalog.defaultModel,
      protocol: 'responses',
      baseUrl: subscriptionEndpoint,
    },
  }));
}

function check(alias: string, user: string, model: string) {
  const account = subscriptionAccounts(user, alias)[0];
  if (!account || !account.catalog.models.includes(model)) throw Error('账号或模型不可用');
  return account;
}

// The existing account engine owns login and refresh. Neither client receives
// its bearer token. The destination cannot be set by an agent or a Provider.
async function authorization(account: string, email: string, refresh: boolean) {
  const engine = await engineForEnvironment(account);
  return runInCodexEngine(engine, () =>
    withCodexConnection(async (request, server) => {
      const [auth, runtime] = await Promise.all([request('account/read', {}), request('config/read', {})]);
      if (auth.account?.email !== email || !officialSubscription(auth.account.type, runtime?.config))
        throw Error('订阅登录已变化');
      const result = await request('getAuthStatus', { includeToken: true, refreshToken: refresh });
      const token = result.authToken;
      if (!['chatgpt', 'chatgptAuthTokens'].includes(result.authMethod) || typeof token !== 'string' || !token)
        throw Error('订阅登录不可用');
      // A workspace hint is optional. Only the upstream validates this token.
      let workspace: unknown;
      try {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        workspace = claims['https://api.openai.com/auth']?.chatgpt_account_id;
      } catch {
        /* opaque token */
      }
      return {
        ...subscriptionClient(server.userAgent),
        authorization: 'Bearer ' + token,
        ...(typeof workspace === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(workspace)
          ? { 'ChatGPT-Account-Id': workspace }
          : {}),
      };
    }),
  );
}

async function sdkLogin(account: string, email: string, user: string, checkAccess: () => void) {
  const auth = await authorization(account, email, false).catch(() => {
    throw new ModelSetupError('authorization', 0, '订阅授权失败');
  });
  return {
    fingerprint: createHash('sha256').update(auth.authorization).digest('hex'),
    credentials: async () => {
      checkAccess();
      const credentials = await accessCredentials(getCodexEnvironment(account), user, 10000);
      const tokens = credentials.tokens as { access_token: string };
      if ('Bearer ' + tokens.access_token !== auth.authorization) throw Error('账号已变化');
      checkAccess();
      return { ...credentials, last_refresh: new Date().toISOString() };
    },
  };
}

async function completed(response: Response) {
  if (!response.body) throw Error('订阅未返回响应');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += done ? '\n' : value;
      const lines = pending.split('\n');
      pending = lines.pop()!;
      if (pending.length > 16 * 1024 * 1024) throw Error('订阅响应过大');
      for (const line of lines) {
        if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue;
        const event = JSON.parse(line.slice(5));
        if (['response.completed', 'response.incomplete'].includes(event.type) && event.response)
          return Response.json(event.response);
      }
      if (done) throw Error('订阅响应不完整');
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// The subscription endpoint always speaks Responses SSE. Some proxies omit
// or duplicate Content-Type. Verify the first data frame before re-labelling
// an unknown body, retaining only a bounded prefix and no upstream error text.
function subscriptionStream(response: Response): Response {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.body && type === 'text/event-stream') return response;
  const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
  const kind = !response.body ? 'empty' : !type ? 'missing-type' : type === 'text/html' ? 'html' : 'unexpected-type';
  const failure = () => {
    console.warn('Invalid Codex subscription stream', { kind, status: response.status });
    const error = { code: 'invalid_response', message: '订阅已接受请求，但未返回可识别的 Responses 事件流，请先核对调用记录。' };
    const event = { type: 'response.failed', response: { object: 'response', status: 'failed', error } };
    return new TextEncoder().encode(`event: response.failed\ndata: ${JSON.stringify(event)}\n\n`);
  };
  if (!response.body) return new Response(failure(), { headers });
  const prefix = new Uint8Array(8192);
  let length = 0;
  let confirmed = false;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (confirmed) return controller.enqueue(chunk);
      const part = chunk.subarray(0, prefix.length - length);
      prefix.set(part, length);
      const previous = length;
      length += part.length;
      const text = new TextDecoder().decode(prefix.subarray(0, length)).trimStart();
      const event = /^event:[ \t]*(?:response\.[\w.]+|error)[ \t]*\r?\ndata:[ \t]*\{/m;
      const data = /^data:[ \t]*\{[ \t]*"type"[ \t]*:[ \t]*"(?:response\.|error")/m;
      if (/^(?:event:|data:|:|id:|retry:)/.test(text) && (event.test(text) || data.test(text))) {
        confirmed = true;
        if (previous) controller.enqueue(prefix.subarray(0, previous));
        controller.enqueue(chunk);
      } else if (length === prefix.length || text.startsWith('<')) {
        controller.enqueue(failure());
        controller.terminate();
      }
    },
    flush(controller) {
      if (!confirmed) controller.enqueue(failure());
    },
  }));
  return new Response(body, { headers });
}

export async function sendSubscription(
  alias: string,
  user: string,
  conversation: string,
  payload: Json,
  signal: AbortSignal,
  usage?: {cwd: string; actor?: string; customerKeyId?: string},
  options?: ModelRequestOptions,
) {
  const { account, email } = check(alias, user, payload.model);
  if (
    !conversation ||
    payload.previous_response_id ||
    payload.conversation ||
    (Array.isArray(payload.input) && payload.input.some((item: Json) => item?.type === 'item_reference'))
  )
    return new Response(null, { status: 400 });
  const key = createHash('sha256')
    .update(JSON.stringify([user, account, conversation, payload.model]))
    .digest('hex');
  const input = typeof payload.input === 'string'
    ? (payload.input.trim() ? [{ type: 'message', role: 'user', content: payload.input }] : [])
    : payload.input;
  if (!Array.isArray(input)) return new Response(null, { status: 400 });
  // This endpoint requires SSE, store=false and full history. Preserve order,
  // tool call IDs and encrypted reasoning, including when the SDK reconnects.
  const first = input[0];
  // Never promote an inline developer message to request-only instructions.
  // Astra/Sol render instructions after the final cache breakpoint. Keep system
  // messages in place there too (mapped to developer below). Older clients
  // still rely on the legacy system-to-instructions conversion.
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(payload.model);
  const trailingInstructions = version && (+version[1] > 6 || (+version[1] === 6 && +version[2] >= 2));
  const system =
    !trailingInstructions && !payload.instructions && first?.role === 'system' ? first.content : undefined;
  const instructions =
    typeof system === 'string'
      ? system
      : Array.isArray(system) &&
          system.every((part: Json) => part?.type === 'input_text' && typeof part.text === 'string')
        ? system.map((part: Json) => part.text).join('\n')
        : undefined;
  const include = payload.include ?? ['reasoning.encrypted_content'];
  const needsReplay = payload.reasoning && Array.isArray(include) && !include.includes('reasoning.encrypted_content');
  const fingerprint = upstreamFingerprint(account, email, key, options?.clientPreferences);
  // The body carries an account-scoped cache key in UUID form, while the
  // session headers carry the short isolated id. Both stay stable per
  // conversation, and neither is shared across credentials.
  const sessionId = isolatedSessionId(account, email, key);
  const request = {
    model: payload.model,
    instructions: instructions ?? payload.instructions ?? '',
    store: false,
    input: (instructions !== undefined ? input.slice(1) : input).map(subscriptionInput),
    max_output_tokens: payload.max_output_tokens ?? undefined,
    tools: payload.tools,
    tool_choice: payload.tool_choice,
    parallel_tool_calls: payload.parallel_tool_calls,
    reasoning: payload.reasoning,
    text: payload.text,
    service_tier: upstreamServiceTier(payload.service_tier),
    include: needsReplay ? [...include, 'reasoning.encrypted_content'] : include,
    prompt_cache_key: fingerprint.cache,
    client_metadata: upstreamClientMetadata(fingerprint),
  };
  const { timing } = options ?? {};
  const scope = turnStateScope(key, email);
  const state = scope.read(options?.turnState);
  let websocket = process.env.AGENTMANAGER_CODEX_SUBSCRIPTION_TRANSPORT === 'websocket';
  let encoded: Awaited<ReturnType<typeof subscriptionBody>> | undefined;
  const checkAccess = () => {
    signal.throwIfAborted();
    // Token rotation can change auth.json and invalidate the model snapshot.
    // Recheck the live grant after the RPC without requiring another catalog fetch.
    const current = allCodexEnvironments(true).find((e) => e.id === account);
    if (
      !current?.enabled ||
      !canUseEnvironment('codex', account, user) ||
      !getDb().prepare('SELECT 1 FROM users WHERE id=? AND disabled=0').get(user) ||
      cachedAccountStatus(account, current).account?.email !== email
    )
      throw new ModelSetupError('authorization', 0, '账号已变化');
  };
  if (options?.sdk) {
    const input = sdkInput(payload);
    if (!input) return new Response(null, { status: 400 });
    const at = Date.now();
    // Revalidate the exact login even on a hot lease. Only the account's
    // managed engine may rotate its refresh token.
    const login = await sdkLogin(account, email, user, checkAccess);
    let response = await sdkSubscription(input, options.sdk, key, email, login.credentials, checkAccess, signal, timing, login.fingerprint);
    if (!response.ok) return response;
    if (usage) response = observeSubscription(response, account, payload.model, at, usage);
    return payload.stream ? response : completed(response);
  }
  const send = async (refresh: boolean) => {
    signal.throwIfAborted();
    const headers = await authorization(account, email, refresh).catch((err) => {
      const message = ['订阅登录已变化', '订阅登录不可用'].includes(err?.message) ? err.message : '订阅授权失败';
      throw new ModelSetupError('authorization', 0, message);
    });
    const hint = routingHint(request);
    const prefs = options?.clientPreferences;
    const common = {
      ...headers,
      ...(hint ? { 'x-codex-routing-hint': hint } : {}),
      'x-codex-turn-metadata': fingerprint.metadata,
      ...(prefs?.language ? { 'accept-language': prefs.language } : {}),
      'x-codex-beta-features': prefs?.betaFeatures ?? 'remote_compaction_v2',
      ...(state ? { [turnStateHeader]: state } : {}),
      'x-codex-installation-id': fingerprint.installation,
      'x-codex-window-id': fingerprint.window,
      session_id: sessionId,
      conversation_id: sessionId,
    };
    if (websocket) {
      checkAccess();
      // Keep the handshake aliases and embedded metadata out of HTTP fallback.
      const handshake = {
        ...common,
        'session-id': fingerprint.session,
        'thread-id': fingerprint.thread,
        'x-client-request-id': fingerprint.requestId ?? randomUUID(),
      };
      const frame = {
        ...request,
        stream: true,
        client_metadata: { ...request.client_metadata, 'x-codex-turn-metadata': fingerprint.metadata },
      };
      const result = await subscriptionWebSocket(handshake, frame, signal, checkAccess, timing);
      if (result) return result;
      websocket = false;
    }
    const payloadText = JSON.stringify({ ...request, stream: true });
    encoded ??= await subscriptionBody(payloadText);
    checkAccess();
    const init = {
      dispatcher: observePool(timing?.poolWait),
      method: 'POST',
      redirect: 'error' as const,
      signal,
      body: encoded,
      headers: {
        ...common,
        ...(typeof encoded === 'string' ? {} : { 'content-encoding': 'zstd' }),
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
    };
    return sendModelPost(subscriptionEndpoint, init, payloadText, timing);
  };
  const requestedAt = Date.now();
  let response = await send(false);
  // Each repair requires an explicit rejection. Never replay an accepted turn.
  if (response.status === 401) {
    await response.body?.cancel();
    response = await send(true);
  }
  if (!websocket && response.status === 400) {
    const history = request.input.filter((item) => !(item?.type === 'reasoning' && item.encrypted_content));
    if (history.length && history.length < request.input.length && (await rejectsReasoning(response))) {
      request.input = history;
      encoded = undefined;
      response = await send(false);
    }
  }
  if (!response.ok) {
    await response.body?.cancel();
    const delay = retryAfter(response);
    return new Response(null, { status: response.status, headers: delay ? { 'retry-after': delay } : {} });
  }
  const ticket = scope.issue(response.headers.get(turnStateHeader));
  if (payload.stream) response = subscriptionStream(response);
  if (usage) response = observeSubscription(response, account, payload.model, requestedAt, usage);
  const result = payload.stream ? response : await completed(response);
  const headers = new Headers({ 'content-type': result.headers.get('content-type')! });
  if (ticket) headers.set(turnStateHeader, ticket);
  return new Response(result.body, { status: result.status, headers });
}

// Only cross-engine inference goes through this adapter. A native Codex
// session stays on its own account engine, with its original login lifecycle.
export const codexAccounts: AccountSource = {
  sharedProviders:subscriptionProviders,
  usageProviders:subscriptionUsageProviders,
  accountName:binding=>subscriptionAccounts(undefined,binding.slice(9))[0]?.accountName,
  accepts: binding=>binding.startsWith('provider:_sub_'),
  authorizedChoice(user,binding) {
    const source=subscriptionSources(user,binding.slice(9))[0];
    return source && {id:binding,name:source.name,accountName:source.environment.name};
  },
  choices: (user,only) => subscriptionAccounts(user,only?.slice(9)).map(
    ({alias,name,accountName,catalog})=>({
      id:'provider:'+alias, name, ...(only?{accountName}:{}),
      models:catalog.models,defaultModel:catalog.defaultModel,reasoning_efforts:catalog.efforts,
    })),
  account(user,binding){
    const sub=subscriptionAccounts(user,binding.slice(9))[0];
    if(!sub)throw Error('账号不可用');
    return modelAccount('codex',binding,sub.account,'Codex',sub.email,'https://chatgpt.com',undefined);
  },
  removed: binding => providerRemoved('codex',binding.slice(9)),
  route(binding) {
    return {
      baseUrl:'https://chatgpt.com', chat:false, key:'',
      normalizeResponses: normalizeSubscriptionResponses,
      normalizeServiceTier: upstreamServiceTier,
      sdkPool: {
        state: sdkState,
        retain: retainSdk,
        retire: retireSdk,
        async prepare(user, id, limits, current) {
          const alias = binding.slice(9);
          const source = subscriptionAccounts(user, alias)[0];
          if (!source) throw Error('预热账号已变化');
          const {account, email} = source;
          const checkAccess = () => {
            if (!current()) throw Error('预热配置已变化');
          };
          checkAccess();
          const login = await sdkLogin(account, email, user, checkAccess);
          checkAccess();
          await prewarmSdk(id, limits, login.fingerprint, async () =>
            openSdk(sdkWorkspace(id, 'internal-' + id), await login.credentials(), email));
        },
      },
      acceptsSdk: payload => !!sdkInput(payload),
      turnStateHeader,
      clientPreferences: subscriptionPreferences,
      send: (...args) => sendSubscription(binding.slice(9), ...args),
    };
  },
};

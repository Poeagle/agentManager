import { isGeminiHost, geminiGenerateUrl, geminiHeaders, geminiModelId } from '../gemini-bridge.js';
import { directChannel } from './direct.js';
import type { PrivateChannel } from './rpc.js';
import {requestTimer,upstreamRequestId,type ReceiptCost} from '../gateway-receipts.js';
import { directEndpoint, ensureMessagesCache, messagesUrl } from '../model-routing.js';
import { traceRoute } from '../model-trace.js';
import { readErrorJson, type CacheWrites } from '../response-usage.js';
import { countRequest } from './context-breakdown.js';
import { providerStream, type ProviderEvents } from './stream.js';
import { bindModelGateway, keyDigest, upstreamSessionHeaders, sdkSettings, internalRequest, recordModelUsage, modelBodyLimit, modelPayloadError } from '../model-gateway.js';
import { reasoningEfforts, ModelSetupError, retryAfter, type ModelSource } from '../model-source.js';
import type {TurnUsage} from './usage.js';
import {estimateProviderApiCost} from '../provider-pricing.js';
import {monitorModelUsage} from '../model-usage.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AgentContext } from '../types.js';

export function failureMessage(result: Response, delegated: boolean, chat: boolean, kind: string, direct: boolean, messages: boolean) {
  const status = result.status;
  const stage = delegated ? result.headers.get('x-octo-provider-stage') : null;
  const prefix = 'Provider 请求失败（HTTP ' + status + '）';
  if (stage === 'expired_grant') return prefix + ' · '+kind+' 订阅授权失效，请重新登录该账号';
  if (stage === 'refresh_after_401') return prefix + ' · 上游返回 HTTP 401 后订阅凭证刷新失败，未重发请求';
  if (stage === 'authorization') return prefix + ' · 订阅授权或刷新失败，请检查账号和认证服务';
  if (stage === 'connection') return prefix + ' · 上游连接中断，提交结果未知，请先核对执行记录';
  if (stage === 'bridge') return prefix + ' · 本机协议转换失败，请检查服务日志';
  if (stage === 'empty') return prefix + ' · 上游没有返回响应正文';
  if (stage === 'timeout') return prefix + ' · 等待上游超时，请先核对执行记录';
  if (status === 404) return prefix + ' · 请检查 ' + (messages ? 'Messages' : chat ? 'Chat Completions' : 'Responses') + ' 接口地址和当前模型是否可用';
  if (status === 413) return prefix + ' · 请求过大，请压缩历史或减少附件';
  if (status === 429) return prefix + ' · 请求受限，请核对额度和并发限制';
  if (status >= 500 && (stage === 'upstream' || direct))
    return prefix + ' · 上游服务返回 HTTP ' + status + '，请先核对已执行的步骤';
  return prefix;
}

// The transport error may include the URL and credentials. Only classify
// known codes. Even a reset before headers does not prove non-delivery.
function transportFailure(error: unknown, phase: 'setup' | 'request' | 'stream') {
  const prefix = '本机网关（HTTP 502）· ';
  if (error instanceof ModelSetupError && error.stage === 'authorization')
    return prefix + '订阅授权失败，请检查登录状态';
  if (phase === 'setup') return prefix + '准备 Provider 请求失败，请检查模型和账号配置';
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const reason = error instanceof Error && error.name === 'TimeoutError' ? '请求超时'
    : code === 'ECONNRESET' ? '连接重置'
    : code === 'ECONNREFUSED' ? '连接被拒绝'
    : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? '域名解析失败'
    : code === 'UND_ERR_CONNECT_TIMEOUT' ? '连接超时'
    : code === 'UND_ERR_HEADERS_TIMEOUT' ? '等待响应头超时'
    : code === 'UND_ERR_SOCKET' ? '连接中断'
    : '转发中断';
  return (phase === 'stream' ? 'Provider 响应传输中断 · ' : prefix + '未取得 Provider 响应 · ') +
    reason + '，执行结果未知，请先核对本轮记录';
}

export function provider(source: ModelSource, context: AgentContext) {
  const { created_by_user_id, agent_environment_id } = context.session;
  const selected =
    created_by_user_id &&
    source.choices(created_by_user_id, agent_environment_id).find((item) => item.id === agent_environment_id);
  if (!selected || (context.environmentAccess && !context.environmentAccess(selected.id)))
    throw Error('请先选择有权使用的账号或 API Key');
  return selected;
}

// Only the instruction fields before the first user input are eligible. Never
// retain request bodies, tool definitions, previous messages or binary parts.
export function startupInstructions(payload: any, chat: boolean) {
  const sections: string[] = [];
  if (typeof payload.system === 'string') sections.push(payload.system);
  else if (Array.isArray(payload.system)) {
    for (const part of payload.system) if (part?.type === 'text' && typeof part.text === 'string') sections.push(part.text);
  }
  if (!chat && typeof payload.instructions === 'string') sections.push(payload.instructions);
  const inputs = chat ? payload.messages : payload.input;
  if (Array.isArray(inputs)) {
    for (const row of inputs.slice(0, 32)) {
      if (row?.role !== 'system' && row?.role !== 'developer') break;
      if (typeof row.content === 'string') sections.push(row.content);
      else if (Array.isArray(row.content)) {
        for (const part of row.content.slice(0, 64)) {
          if (['text', 'input_text'].includes(part?.type) && typeof part.text === 'string') sections.push(part.text);
        }
      }
    }
  }
  const text = sections.join('\n\n');
  return text.length <= 256 * 1024 ? text : '';
}

// Scope the runtime handle to one process, model and route. The account key is shared.
// Direct clients bind once at launch. Proxy clients reauthorize each request.
export async function openGateway(
  source: ModelSource,
  context: AgentContext,
  model: string,
  usage?: () => TurnUsage | undefined,
  observe?: () => ProviderEvents | undefined,
  turnEffort?: () => string,
  actor?: () => string | undefined,
  nativeMessages = false,
  { directClient, active, proxyReason, nativeGemini }: {
    directClient?: () => boolean; active?: () => boolean; proxyReason?: string; nativeGemini?: boolean;
  } = {},
) {
  const engine = context.session.agent_id || context.session.cli_type;
  if (!engine) throw Error('缺少 Agent 身份');
  const choice = provider(source, context);
  if (!choice.models.includes(model)) throw Error('模型不可用');
  const binding = choice.id;
  const resolve = () => source.route(binding, {model, nativeMessages, nativeGemini});
  const initial = resolve();
  const messages = !!initial.messages;
  const gemini = !!initial.gemini;
  const chat = !messages && initial.chat;
  const compatible = (route: typeof initial) =>
    gemini === !!route.gemini && messages === !!route.messages && (messages || chat === route.chat);
  const sessionKey = context.nativeId ? keyDigest(JSON.stringify([
    context.session.created_by_user_id,binding,context.session.agent_id,context.session.id,context.nativeId,model,
  ])) : undefined;
  const owner = context.session.created_by_user_id!;
  const {id:tab,project_id:project} = context.session;
  const native = context.nativeId;
  const sameSession = () => (context.session.agent_id || context.session.cli_type) === engine && context.session.id === tab && context.session.project_id === project &&
    context.session.created_by_user_id === owner && context.session.agent_environment_id === binding &&
    context.nativeId === native;
  const account = source.account(owner, binding);

  const protocol = gemini ? 'models/'+geminiModelId(model)+':streamGenerateContent' : messages ? 'messages' : chat ? 'chat/completions' : 'responses';
  const suffix = '/' + protocol;
  const input = gemini ? 'gemini' : messages ? 'anthropic_messages' : chat ? 'chat_completions' : 'responses';
  function target(route: typeof initial) {
    if (gemini) return new URL(geminiGenerateUrl(route.baseUrl,model,true));
    const url = messages ? messagesUrl(route.baseUrl) : new URL(route.baseUrl);
    if (!messages) url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(responses|chat\/completions|models|messages)$/i, '') + suffix;
    return url;
  }
  const endpoint = target(initial);
  const canConnect = (route: typeof initial) => !!directClient?.() && !!sessionKey && account.kind === 'API' &&
    !route.delegated && !route.send && !route.normalizeResponses && !!route.key &&
    (gemini ? nativeGemini && directEndpoint(new URL(route.baseUrl)) &&
      (isGeminiHost(route.baseUrl) || endpoint.hostname === '127.0.0.1') &&
      /^[a-zA-Z0-9._+-]+$/.test(model) : directEndpoint(endpoint)) &&
    (!messages || endpoint.pathname.endsWith('/v1/messages'));
  const direct = canConnect(initial);
  const launchEffort = turnEffort?.();
  const currentRoute = () => {
    if (!sameSession()) return;
    const current = provider(source,context);
    if (current.id !== binding || !current.models.includes(model) ||
        source.account(owner,binding).id !== account.id) return;
    const route = resolve();
    return compatible(route) && direct === canConnect(route) && target(route).href === endpoint.href &&
      (!direct || (route.key === initial.key && launchEffort === turnEffort?.() &&
        JSON.stringify(route.billing) === JSON.stringify(initial.billing))) ? route : undefined;
  };
  const matchesProtocol = () => !!currentRoute();
  if (direct) {
    const receiptAccount = choice.api_key_id ? source.bindingFor(choice.api_key_id) : undefined;
    const channel = directChannel({
      url:endpoint.href,protocol:input,agent:engine,binding,
      model,session:context.session.id,native:()=>context.nativeId,project:context.session.project_id??undefined,affinity:sessionKey,cwd:context.projectPath ?? '',
      key:initial.key,
      collaboration:context.platformToolEnvironment?.AGENT_MANAGER_COLLABORATION_SESSION,
      effort:()=> {
        const effort = launchEffort;
        if (!messages && !chat && effort && effort !== 'default' &&
            (choice.reasoning_efforts?.[model] ?? reasoningEfforts(model,chat)).includes(effort)) return effort;
      },
      receipt() {
        const turn = usage?.(), sender = actor?.();
        if (!turn || sender !== owner || (active && !active())) throw Error('无活动轮次');
        return {route:initial,turn,events:observe?.(),actor:sender,account:receiptAccount};
      },
    });
    return {chat,gemini,messages,matchesProtocol,model,...channel,token:'',headers:upstreamSessionHeaders(sessionKey!),
      url:gemini ? endpoint.href.split('/models/')[0] : endpoint.href.slice(0,-suffix.length)};
  }
  const accountId = account.kind === 'API' ? source.gatewayAliases().get(account.id) ?? account.id : account.id;
  const grant = bindModelGateway(accountId, protocol, context.session,model, async (req, res, cancelled) => {
    const accounting = usage?.();
    const sender = actor?.();
    let events: ProviderEvents | undefined;
    let upstreamId:string|undefined;
    let timer:ReturnType<typeof requestTimer>|undefined,http:number|undefined,complete=false;
    let phase: 'setup' | 'request' | 'stream' = 'setup';
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        if ((bytes += chunk.length) > modelBodyLimit) {
          res.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify(modelPayloadError));
          return;
        }
        chunks.push(chunk);
      }
      let body = Buffer.concat(chunks);
      const payload = JSON.parse(body.toString());
      cancelled.throwIfAborted();
      // Revalidate the binding once, after the last byte arrives and before reading credentials.
      const selected = source.choices(context.session.created_by_user_id!, binding).find(p=>p.id===binding);
      if (!sameSession() || (gemini ? 'model' in payload : payload.model !== model) || !selected?.models.includes(model) ||
          source.account(owner,binding).id !== account.id ||
          (context.environmentAccess && !context.environmentAccess(binding))) {
        res.writeHead(403).end();
        return;
      }
      const route = resolve();
      const url = target(route);
      if (!compatible(route) || url.href !== endpoint.href) {
        res.writeHead(409).end();
        return;
      }
      if (!gemini && !messages && !chat) route.normalizeResponses?.(payload);
      // Title and other auxiliary requests must never enter the public reply.
      if (Array.isArray(payload.tools) && payload.tools.length && accounting && usage?.() === accounting)
        events = observe?.();
      let changed = messages && ensureMessagesCache(url, payload);
      const efforts = selected.reasoning_efforts?.[model] ?? reasoningEfforts(model, chat);
      // A reconnect can rotate or omit the SDK key. Bind both routing signals
      // to the same native session only for direct APIs known to accept it.
      const scoped = messages ? sessionKey : !chat && !route.send && !route.delegated && account.kind === 'API' &&
        url.href === 'https://xindu.xyz/v1/responses' ? sessionKey : undefined;
      const cacheKey = payload.prompt_cache_key;
      const sdkKey = !messages && !chat && typeof cacheKey === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(cacheKey)
        ? cacheKey : undefined;
      const affinity = scoped ?? sdkKey ?? sessionKey;
      if (!messages && (scoped || (route.promptCacheKey && !cacheKey && affinity))) {
        payload.prompt_cache_key = affinity;
        changed = true;
      }
      const effort = turnEffort?.();
      if (!gemini && !messages && (events || route.send) && effort && effort !== 'default' && efforts.includes(effort)) {
        payload.reasoning = { ...payload.reasoning, effort };
        changed = true;
      }
      // Some Responses backends reject Draft 7 dependencies. Omit only the
      // model-facing action rules. MCP still validates the full action contract.
      const toolNames = new Set<string>();
      if (Array.isArray(payload.tools)) {
        for (const tool of payload.tools) {
          const spec = chat ? tool?.function : tool;
          if (typeof spec?.name === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(spec.name))
            toolNames.add(spec.name);
          if (messages || gemini) continue;
          const schema = spec?.parameters;
          if (
            tool?.type === 'function' &&
            /^(?:mcp__agent_manager__|agent_manager_)/.test(spec?.name) &&
            Array.isArray(schema?.dependencies?.action?.oneOf)
          ) {
            delete schema.dependencies.action;
            if (!Object.keys(schema.dependencies).length) delete schema.dependencies;
            changed = true;
          }
        }
      }
      if (chat && (accounting || account.kind==='API') && payload.stream === true) {
        payload.stream_options = { ...payload.stream_options, include_usage: true };
        changed = true;
      }
      if (changed) body = Buffer.from(JSON.stringify(payload));
      const key = route.key;
      if (events?.startup) {
        let text = gemini ? startupInstructions({system:Array.isArray(payload.systemInstruction?.parts) && payload.systemInstruction.parts.map((part:any) =>
          ({type:'text',text:part?.text}))},false) : startupInstructions(payload, chat);
        for (const secret of [grant.token, grant.headers['x-octo-runtime'], key, context.platformToolEnvironment?.AGENT_MANAGER_COLLABORATION_SESSION]) {
          if (secret) text = text.replaceAll(secret, '[隐藏]');
        }
        events.startup(text);
      }
      const requestedAt = new Date().toISOString();
      const signal = AbortSignal.any([cancelled, AbortSignal.timeout(600000)]);
      const limits = route.acceptsSdk && sdkSettings(accountId);
      const sdk = limits && limits.forwarding === 'sdk'
        ? { account: accountId, key: 'internal-' + accountId, resume: !!context.nativeId, limits } : undefined;
      if (sdk && !route.acceptsSdk?.(payload)) {
        events?.failed('SDK 通道仅支持文本消息，无法转发工具或输出上限');
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
          error: { code: 'unsupported_sdk_input', message: 'SDK requires inline text without tools or output limits' },
        }));
        return;
      }
      internalRequest(accountId);

      const trace = traceRoute(res, {
        reason: account.kind !== 'API' ? 'subscription-custody' : gemini && !isGeminiHost(route.baseUrl) ? 'gemini-relay-auth' : proxyReason ?? 'runtime-authorization',
        input, output:route.delegated ? route.billing?.protocol : input,
        provider:binding,agent:engine,session:context.session.id,
        affinity,model,payload,
      });
      const stateHeader = route.turnStateHeader;
      const receiptAccount = !route.send && selected.api_key_id ? source.bindingFor(selected.api_key_id) : undefined;
      const attribution={engine,tab,native,project:project??undefined,requestId:trace?.modelRequestId,
        turn:accounting?.turnId,effort:effort??undefined};
      timer=requestTimer(receiptAccount,Date.parse(requestedAt),context.projectPath??'',sender,model,
        attribution,gemini||!!payload.stream);
      phase = 'request';
      const result = route.send ? await route.send(context.session.created_by_user_id!,
        JSON.stringify([context.session.agent_id,context.session.id,context.nativeId]),payload,signal,{cwd:context.projectPath ?? '',actor:sender,attribution},
        { sdk, turnState: stateHeader ? req.headers[stateHeader] : undefined, clientPreferences: route.clientPreferences?.(req.headers) }) : await fetch(url, {
        method: 'POST',
        headers: {
          ...(trace && route.delegated ? {'x-octo-model-request':trace.modelRequestId} : {}),
          ...(gemini ? geminiHeaders(route.baseUrl,key,'text/event-stream') : messages ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: 'Bearer ' + key }),
          ...(messages && typeof req.headers['anthropic-beta'] === 'string' &&
            /^[a-zA-Z0-9.,_ -]{1,2048}$/.test(req.headers['anthropic-beta']) &&
            {'anthropic-beta':req.headers['anthropic-beta']}),
          'content-type': 'application/json',
          accept: gemini || payload.stream ? 'text/event-stream' : 'application/json',
          'accept-encoding': 'identity',
          ...(scoped ? upstreamSessionHeaders(scoped) : affinity ? { 'session-id': affinity, session_id: affinity } : {}),
        },
        redirect: 'error',
        body,
        signal,
      });
      http=result.status;
      upstreamId=upstreamRequestId(result.headers.get('request-id') ?? result.headers.get('x-request-id'));
      trace?.response(result);
      const record=(tokens:Record<string,number|null>,id?:string,estimate?:ReceiptCost,writes?:CacheWrites|null)=>{
        trace?.usage(tokens,writes,estimate);
        recordModelUsage('internal',accountId,tokens);
        timer?.record(tokens,id,estimate,writes);
      };
      const billingUrl = route.delegated && typeof route.billing?.baseUrl === 'string' ? route.billing.baseUrl : route.baseUrl;
      const observeUsage = timer.observe;
      const createMeter = (stream: boolean) => accounting?.request(billingUrl,model,stream,route.billing,requestedAt,record,
        events && !gemini ? countRequest(payload, messages || chat, bytes) : undefined,observeUsage)
        ?? monitorModelUsage(stream, (tokens, id, writes) => {
          const estimate = receiptAccount && writes !== null
            ? estimateProviderApiCost(billingUrl, route.billing, model, requestedAt, tokens, writes) : null;
          record(tokens, id, estimate ?? undefined, writes);
        }, observeUsage, billingUrl);
      if (!result.ok || !result.body) {
        events?.failed(failureMessage(result, !!route.delegated, chat, account.kind, !route.delegated && !route.send, messages));
        const delay = retryAfter(result);
        if (delay) res.setHeader('retry-after', delay);
        // An SSE request can be rejected with ordinary JSON. Keep only the
        // receipt, never treat a failed response as a successful completion.
        if (http >= 400 && receiptAccount && !route.delegated && !gemini && !messages) {
          const body = await readErrorJson(result);
          const usage = body?.response?.usage ?? body?.usage;
          const meter = createMeter(false);
          meter.resume();
          let receipt: string | undefined;
          try {
            if (usage) receipt = JSON.stringify({ type: 'response.failed', response: { id: body.response?.id ?? body.id, usage } });
          } catch { /* Excessive nesting is not a usable receipt. */ }
          meter.end(receipt);
        } else await result.body?.cancel();
        res
          .writeHead(result.status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'Provider HTTP ' + result.status } }));
        return;
      }
      phase = 'stream';
      const turnState = stateHeader && result.headers.get(stateHeader);
      if (stateHeader && turnState) res.setHeader(stateHeader, turnState);
      res.writeHead(result.status, {
        'content-type': result.headers.get('content-type') || 'application/json',
      });
      const upstream = Readable.fromWeb(result.body as any);
      const stream =
        result.headers.get('content-type')?.includes('text/event-stream') ?? payload.stream === true;
      // A successful SSE connection can precede the first model event by seconds.
      if (stream) res.flushHeaders();
      // Custom senders journal their own subscription receipts. Bridged logins
      // return the same metered response as other configured providers.

      const meter = createMeter(stream);
      if (stream && accounting) await pipeline(upstream,providerStream(events,toolNames),meter,res);
      else await pipeline(upstream,meter,res);
      complete=true;
    } catch (error) {
      if (!cancelled.aborted) events?.failed(transportFailure(error, phase));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {timer?.finish(http,complete,undefined,{upstreamRequestId:upstreamId});}
  });
  return {chat, gemini, messages, matchesProtocol, model, direct:undefined as PrivateChannel | undefined, ...grant};
}
export type Gateway = Awaited<ReturnType<typeof openGateway>>;

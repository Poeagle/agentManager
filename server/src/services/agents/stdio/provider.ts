import {recordApiReceipt,type ReceiptCost} from '../gateway-receipts.js';
import { ensureMessagesCache, messagesUrl } from '../model-routing.js';
import { traceRoute } from '../model-trace.js';
import type { CacheWrites } from '../response-usage.js';
import { countRequest } from './context-breakdown.js';
import { providerStream, type ProviderEvents } from './stream.js';
import { bindModelGateway, keyDigest, upstreamSessionHeaders, sdkSettings, internalRequest, recordModelUsage, modelBodyLimit, modelPayloadError } from '../model-gateway.js';
import { reasoningEfforts, ModelSetupError, retryAfter, useChatCompletions, type ModelSource } from '../model-source.js';
import type {TurnUsage} from './usage.js';
import {estimateProviderApiCost} from '../provider-pricing.js';
import {monitorModelUsage} from '../model-usage.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AgentContext } from '../types.js';

function failureMessage(result: Response, delegated: boolean, chat: boolean, kind: string, direct: boolean, messages: boolean) {
  const status = result.status;
  const stage = delegated ? result.headers.get('x-octo-provider-stage') : null;
  const prefix = 'Provider 请求失败（HTTP ' + status + '）';
  if (stage === 'expired_grant') return prefix + ' · '+kind+' 订阅授权失效，请重新登录该账号';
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
// Recheck source authorization on every request, including native tool continuations.
export async function openGateway(
  source: ModelSource,
  context: AgentContext,
  model: string,
  usage?: () => TurnUsage | undefined,
  observe?: () => ProviderEvents | undefined,
  turnEffort?: () => string,
  actor?: () => string | undefined,
  nativeMessages = false,
) {
  const binding = provider(source, context).id;
  const resolve = () => source.route(binding, {model, nativeMessages});
  const initial = resolve();
  const messages = !!initial.messages;
  const chat = !messages && useChatCompletions(initial, model);
  const compatible = (route: typeof initial) =>
    messages === !!route.messages && (messages || chat === useChatCompletions(route, model));
  const sessionKey = context.nativeId ? keyDigest(JSON.stringify([
    context.session.created_by_user_id,binding,context.session.agent_id,context.session.id,context.nativeId,model,
  ])) : undefined;
  const owner = context.session.created_by_user_id!;
  const account = source.account(owner, binding);
  const matchesProtocol = () => source.account(owner,binding).id === account.id && compatible(resolve());
  const accountId = account.kind === 'API' ? source.gatewayAliases().get(account.id) ?? account.id : account.id;
  const protocol = messages ? 'messages' : chat ? 'chat/completions' : 'responses';
  const suffix = '/' + protocol;
  const grant = bindModelGateway(accountId, protocol, context.session,model, async (req, res, cancelled) => {
    const accounting = usage?.();
    const sender = actor?.();
    let events: ProviderEvents | undefined;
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
      if (payload.model !== model || !selected?.models.includes(model) ||
          source.account(owner,binding).id !== account.id ||
          (context.environmentAccess && !context.environmentAccess(binding))) {
        res.writeHead(403).end();
        return;
      }
      const route = resolve();
      if (!compatible(route)) {
        res.writeHead(409).end();
        return;
      }
      if (!messages && !chat) route.normalizeResponses?.(payload);
      // Title and other auxiliary requests must never enter the public reply.
      if (Array.isArray(payload.tools) && payload.tools.length && accounting && usage?.() === accounting)
        events = observe?.();
      const url = messages ? messagesUrl(route.baseUrl) : new URL(route.baseUrl);
      if (!messages) url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(responses|chat\/completions|models)$/i, '') + suffix;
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
      if (!messages && (events || route.send) && effort && effort !== 'default' && efforts.includes(effort)) {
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
          if (messages) continue;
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
        let text = startupInstructions(payload, chat);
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
      const input = messages ? 'anthropic_messages' : chat ? 'chat_completions' : 'responses';
      const trace = traceRoute(res, {
        input, output:route.delegated ? route.billing?.protocol : input,
        provider:binding,agent:context.session.agent_id ?? 'managed',session:context.session.id,
        affinity,model,payload,
      });
      const stateHeader = route.turnStateHeader;
      phase = 'request';
      const result = route.send ? await route.send(context.session.created_by_user_id!,
        JSON.stringify([context.session.agent_id,context.session.id,context.nativeId]),payload,signal,{cwd:context.projectPath ?? '',actor:sender},
        { sdk, turnState: stateHeader ? req.headers[stateHeader] : undefined, clientPreferences: route.clientPreferences?.(req.headers) }) : await fetch(url, {
        method: 'POST',
        headers: {
          ...(trace && route.delegated ? {'x-octo-model-request':trace.modelRequestId} : {}),
          ...(messages ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: 'Bearer ' + key }),
          'content-type': 'application/json',
          accept: payload.stream ? 'text/event-stream' : 'application/json',
          'accept-encoding': 'identity',
          ...(scoped ? upstreamSessionHeaders(scoped) : affinity ? { 'session-id': affinity, session_id: affinity } : {}),
        },
        redirect: 'error',
        body,
        signal,
      });
      trace?.response(result);
      if (!result.ok || !result.body) {
        events?.failed(failureMessage(result, !!route.delegated, chat, account.kind, !route.delegated && !route.send, messages));
        const delay = retryAfter(result);
        if (delay) res.setHeader('retry-after', delay);
        await result.body?.cancel();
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
      const record=(tokens:Record<string,number|null>,id?:string,estimate?:ReceiptCost,writes?:CacheWrites|null)=>{
        trace?.usage(tokens,writes,estimate);
        recordModelUsage('internal',accountId,tokens);
        if(account.kind==='API'&&selected.api_key_id){
          recordApiReceipt(source.bindingFor(selected.api_key_id),Date.parse(requestedAt),
            context.projectPath??'',sender,model,tokens,id,estimate);
        }
      };
      const billingUrl = route.delegated && typeof route.billing?.baseUrl === 'string' ? route.billing.baseUrl : route.baseUrl;
      const meter=accounting?.request(billingUrl,model,stream,route.billing,requestedAt,record,
        events ? countRequest(payload, messages || chat, bytes) : undefined)
        ?? monitorModelUsage(stream, (tokens, id, writes) => {
          const estimate = account.kind === 'API' && selected.api_key_id && writes !== null
            ? estimateProviderApiCost(billingUrl, route.billing, model, requestedAt, tokens, writes) : null;
          record(tokens, id, estimate ?? undefined, writes);
        }, undefined, billingUrl);
      if (stream && accounting) await pipeline(upstream,providerStream(events,toolNames),meter,res);
      else await pipeline(upstream,meter,res);
    } catch (error) {
      if (!cancelled.aborted) events?.failed(transportFailure(error, phase));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  return {chat, messages, matchesProtocol, model, ...grant};
}
export type Gateway = Awaited<ReturnType<typeof openGateway>>;

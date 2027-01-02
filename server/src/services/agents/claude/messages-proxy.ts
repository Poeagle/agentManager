import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import {recordApiReceipt,type Attribution} from '../gateway-receipts.js';
import {factId} from '../session-fact-values.js';
import {estimateProviderApiCost} from '../provider-pricing.js';
import { once } from 'node:events';
import {getDb} from '../../../db/index.js';
import {runtimeBinding,sdkSettings,internalRequest,recordModelUsage,modelBodyLimit,modelBodyError,keyDigest,upstreamSessionHeaders} from '../model-gateway.js';
import {modelAccounts,sharedLoginProviders} from '../model-accounts.js';
import {retryAfter} from '../model-source.js';
import {cacheWrites, modelReceipt, responseUsage, type UsageRecorder} from '../response-usage.js';
import {traceRoute} from '../model-trace.js';
import type { FastifyPluginAsync } from 'fastify';
import { config } from '../../../config.js';
import {deriveAgentSecret} from '../management-store.js';
import {apiProviders} from '../provider-interop.js';
import { authorizedApiProvider } from '../shared-api.js';
import {responsesBridgeKey,responsesBridgeUrl,isXaiResponsesHost} from '../responses-endpoint.js';
import { routeSecret } from '../api-keys.js';
import { openAiBaseUrl, protocolSelector, messagesUrl, ensureMessagesCache } from '../model-routing.js';
import { dropRejectedChatOptions, chatToMessages, messagesToChat, messagesToResponse, responseToMessages, toClaudeStream, type StreamTiming } from '../protocol-bridge.js';

type Json = Record<string, any>;
const loopback = (address = '') => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || address.startsWith('::ffff:127.');

function endpoint(value: string, suffix: string) {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/(messages|responses|chat\/completions|models)$/i, '')}${suffix}`;
  return url.toString();
}

function failure(reply: any, statusCode: number, message: string, streaming = false) {
  if (streaming) {
    reply.raw.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'upstream_error', message } })}\n\n`);
    reply.raw.end();
    return reply;
  }
  return reply.code(statusCode).send({ type: 'error', error: { type: 'upstream_error', message } });
}

type TransportTiming = { ready?: number; uploaded?: number; headers?: number };

// Pooled sockets can dispatch callbacks in another request's async context.
// Correlate only the POST created by this fetch, never the proxy CONNECT.
function observeTransport(app: import('fastify').FastifyInstance) {
  const trace = new AsyncLocalStorage<TransportTiming>();
  const requests = new WeakMap<object, TransportTiming>();
  function listen(event: string, observe: (request: {method?: string}) => void) {
    const source = channel('undici:' + event);
    const receive = (message: unknown) => {
      const {request} = message as {request?: {method?: string}};
      if (request) observe(request);
    };
    source.subscribe(receive);
    app.addHook('onClose', async () => { source.unsubscribe(receive); });
  }
  listen('request:create', request => {
    const current = trace.getStore();
    if (current && request.method === 'POST') requests.set(request, current);
  });
  for (const [event, field] of [['client:sendHeaders','ready'], ['request:bodySent','uploaded'], ['request:headers','headers']] as const) {
    listen(event, request => {
      const current = requests.get(request);
      if (current) current[field] = performance.now();
    });
  }
  app.addHook('onClose', async () => { trace.disable(); });
  return trace;
}

type ProxyOptions = { reportTiming?: (record: { message: string; fields: Record<string, unknown> }) => void };
export const protocolProxyPlugin: FastifyPluginAsync<ProxyOptions> = async (app, { reportTiming }) => {
  const transport = observeTransport(app);
  app.post<{ Params: { providerId: string }; Body: Json }>('/claude-providers/:providerId/v1/messages', { bodyLimit: modelBodyLimit, errorHandler: modelBodyError }, async (request, reply) => {
    const started = performance.now() - reply.elapsedTime;
    const log = request.log;
    const reqId = request.id;
    function logTiming(fields: Record<string, unknown>, message: string) {
      if (reportTiming) reportTiming({ message, fields: { reqId, ...fields } });
      else log.info(fields, message);
    }
    const alias = request.params.providerId;
    if (!loopback(request.raw.socket.remoteAddress)) return reply.code(403).send({ error: { type: 'invalid_request_error', message: 'Provider 代理仅允许本机访问' } });
    let ticket: {attribution:Attribution;user:string;conversation:string;cwd:string;actor?:string} | undefined;
    const requestedAt = Date.now();
    let journal: {attribution:Attribution;source:string;cwd:string;actor?:string} | undefined;
    let sessionKey: string | undefined;
    let authorizedSource: ReturnType<typeof authorizedApiProvider>;
    const runtime=runtimeBinding(String(request.headers['x-api-key']??''),request.headers['x-octo-runtime']);
    if (runtime) {
      if (runtime.protocol!=='messages'||!alias.startsWith('_codex_')||request.headers.origin||
          ['x-agentmanager-client-ip','forwarded','x-forwarded-for','x-real-ip','x-forwarded-host','x-forwarded-proto'].some(k=>k in request.headers))
        return failure(reply,403,'仅允许本机运行会话');
      const user=runtime.owner,tab=runtime.agent.session_id;
      const binding='provider:'+alias.slice(7);
      try {
        const row=getDb().prepare(`SELECT project_id,native_session_id,claude_session_id,
          (SELECT path FROM projects WHERE projects.id=sessions.project_id) cwd,
          EXISTS(SELECT 1 FROM session_user_access WHERE session_id=sessions.id) shared
          FROM sessions WHERE id=? AND created_by_user_id=? AND agent_environment_id=?
          AND agent_id='claude' AND status IN ('pending','launching','running')`)
          .get(tab,user,'claude-provider:'+alias) as {project_id:string|null;native_session_id:string|null;claude_session_id:string|null;cwd:string|null;shared:number}|undefined;
        if (!row) return failure(reply,403,'账号不可用');
        const native = row.native_session_id ?? row.claude_session_id;
        const attribution={engine:'claude',tab,native,project:row.project_id??undefined};
        if (alias.startsWith('_codex__sub_')) {
          if (!modelAccounts.choices(user,binding).some(a=>a.id===binding && a.models.includes(request.body?.model)) ||
              modelAccounts.account(user,binding).id!==runtime.originalAccount) return failure(reply,403,'账号不可用');
          ticket = { attribution, user, cwd: row.cwd ?? '', actor: row.shared ? undefined : user, conversation: JSON.stringify(['claude', tab, row.native_session_id]) };
        } else {
          authorizedSource = authorizedApiProvider(user, binding, request.body?.model, runtime.originalAccount);
          if (!authorizedSource) return failure(reply,403,'账号不可用');
          journal = {attribution,source:native ? factId('claude','claude-provider:'+alias,native) : '',
            cwd:row.cwd ?? '',actor:row.shared ? undefined : user};
          // Claude renews its runtime handle on resume. Scope routing to the authorized conversation instead.
          sessionKey = keyDigest(JSON.stringify([
            'claude', runtime.originalAccount, user, tab, row.native_session_id ?? row.claude_session_id, request.body.model,
          ]));
        }
      } catch { return failure(reply,401,'会话凭证无效'); }
    } else if (alias.startsWith('_codex__sub_') || request.headers['x-octo-runtime'] || request.headers['x-api-key'] !== deriveAgentSecret(`claude-messages-bridge:${alias}`)) return reply.code(401).send({ error: { type: 'authentication_error', message: 'Provider 代理凭证无效' } });
    if (!alias.startsWith('_codex_')) return reply.code(404).send({ error: { type: 'invalid_request_error', message: '共享 Provider 不存在' } });
    const id = alias.slice(7);
    const source = authorizedSource ?? (ticket ? sharedLoginProviders() : apiProviders()).find(item => item.id === id && item.enabled);
    if (!source || typeof source.fields.baseUrl !== 'string') return reply.code(404).send({ error: { type: 'invalid_request_error', message: 'Codex Provider 不可用' } });
    if ((ticket || id.startsWith('_key_')) && (!Array.isArray(source.fields.models) || !source.fields.models.includes(request.body?.model)))
      return failure(reply,403,'Key 或模型不可用');
    const protocol = protocolSelector(source.fields,'messages')(request.body?.model);
    const messages = protocol === 'anthropic_messages';
    // Gemini and xAI both enter Codex's local Responses bridge, which owns upstream auth and stream conversion.
    const useResponsesBridge = !messages && (protocol === 'gemini' || (protocol === 'responses' && isXaiResponsesHost(source.fields.baseUrl)));
    const baseUrl = useResponsesBridge ? responsesBridgeUrl(id,config.port) : openAiBaseUrl(source.fields.baseUrl);
    const apiKey = ticket ? undefined : useResponsesBridge ? responsesBridgeKey(id) : routeSecret(id);
    if (!ticket && !apiKey) return reply.code(404).send({ error: { type: 'invalid_request_error', message: 'Codex Provider 不可用' } });
    const convertStart = performance.now();
    let body: Json;
    try {
      if (!request.body || typeof request.body.model !== 'string' || !Array.isArray(request.body.messages)) throw Error('Anthropic Messages 请求无效');
      body = messages ? request.body : protocol === 'chat_completions' ? messagesToChat(request.body) : messagesToResponse(request.body);
    } catch (error) {
      return reply.code(400).send({ type: 'error', error: { type: 'invalid_request_error', message: error instanceof Error ? error.message : 'Anthropic Messages 请求无效' } });
    }
    const model = String(request.body.model);
    const trace = traceRoute(reply.raw, {agent:'claude',provider:'provider:'+id,session:runtime?.agent.session_id,
      reason:ticket ? 'subscription-custody' : 'sdk-runtime-authorization',model,affinity:sessionKey,input:'anthropic_messages',output:protocol,payload:body},logTiming);
    if(ticket)ticket.attribution.requestId=trace?.modelRequestId;
    const record: UsageRecorder = (tokens,messageId,writes) => {
      const writeAt = performance.now();
      try {
        const estimate = writes === null ? undefined : estimateProviderApiCost(source.fields.baseUrl,source.fields,
          model,new Date(requestedAt).toISOString(),tokens,writes) ?? undefined;
        trace?.usage(tokens,writes,estimate);
        if (!runtime) return;
        if (journal && messageId) recordApiReceipt('provider:'+id,requestedAt,journal.cwd,journal.actor,model,
          tokens,messageId,estimate,journal.source,{...journal.attribution,requestId:trace?.modelRequestId});
        recordModelUsage('internal',runtime.account,tokens);
      } catch {
        request.log.warn('Claude bridge usage recording failed');
      } finally {
        timing.usageWriteMs = performance.now()-writeAt;
      }
    };
    let requestConvertMs = performance.now() - convertStart;
    const timing: Record<string, number> = {};
    const reads: StreamTiming = { waitMs: 0, lastChunkAt: 0 };
    const wire: TransportTiming = {};
    const toolGeneration = runtime?.timing?.toolGeneration;
    let generating = false;
    function finishGeneration() {
      if (!generating) return;
      generating = false;
      toolGeneration?.(false);
    }
    let sentAt = 0;
    let headersAt = 0;
    let backpressureMs = 0;
    let attempts = 0;
    let outcome = 'error';
    if (runtime && runtime.active.size>=8) return failure(reply,429,'并发请求已达上限');
    const controller = new AbortController();
    runtime?.active.add(controller);
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort(); });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, useResponsesBridge || ticket ? 600_000 : 120_000);
    timeout.unref();
    try {
      if(runtime)internalRequest(runtime.account);
      if (messages) {
        const url = messagesUrl(source.fields.baseUrl);
        ensureMessagesCache(url, body);
        const response=await fetch(url.href,{
          method:'POST',redirect:'error',signal:controller.signal,body:JSON.stringify(body),
          headers:{...(sessionKey && upstreamSessionHeaders(sessionKey)),'x-api-key':apiKey!,'anthropic-version':'2023-06-01','content-type':'application/json'},
        });
        trace?.response(response);
        if(!response.ok||!response.body){
          await response.body?.cancel();
          return failure(reply,response.ok?502:response.status,'Messages 上游请求失败');
        }
        const stream = response.headers.get('content-type')?.includes('text/event-stream') ?? !!body.stream;
        const meter = responseUsage(stream,record);
        return reply.type(stream?'text/event-stream':'application/json').send(response.body.pipeThrough(new TransformStream({
          transform(chunk,controller){meter.write(chunk);controller.enqueue(chunk);},
          flush(){meter.end();},
        })));
      }
      const run = runtime?.timing;
      if (run?.runAt != null && run.queryAt != null) {
        run.requestCount = (run.requestCount ?? 0) + 1;
        timing.sdkRequestIndex = run.requestCount;
        if (run.input) timing.inputToSdkMs = run.queryAt - run.input.receivedAt;
        timing.sdkPrepareMs = run.queryAt - run.runAt;
        timing.sdkToBridgeMs = started - run.queryAt;
      }
      const affinity = useResponsesBridge ? undefined : sessionKey;
      if (affinity && protocol === 'responses') body.prompt_cache_key = affinity;
      const send = () => {
        const url = endpoint(baseUrl, protocol === 'chat_completions' ? '/chat/completions' : '/responses');
        const encodeStart = performance.now();
        const payload = JSON.stringify(body);
        requestConvertMs += performance.now() - encodeStart;
        attempts++;
        sentAt ||= performance.now();
        return transport.run(wire, () => fetch(url, {
          method: 'POST', headers: {
            authorization: `Bearer ${apiKey}`, 'content-type': 'application/json',
            accept: body.stream ? 'text/event-stream' : 'application/json',
            ...(useResponsesBridge ? {'x-octo-messages-target': protocol} : {}),
            ...(trace && useResponsesBridge ? {'x-octo-model-request':trace.modelRequestId} : {}),
            ...(affinity && upstreamSessionHeaders(affinity)),
          },
          body: payload, redirect: 'error', signal: controller.signal,
        }));
      };
      const limits = ticket && runtime && sdkSettings(runtime.account);
      const sdk = runtime && limits?.forwarding === 'sdk'
        ? { account: runtime.account, key: 'internal-' + runtime.account, resume: true, limits } : undefined;
      if (ticket) {
        attempts++;
        sentAt = performance.now();
      }
      const dispatch=ticket && modelAccounts.route(modelAccounts.bindingFor(id)).send;
      if(ticket&&!dispatch)return failure(reply,403,'账号不支持代理请求');
      let response = ticket ? await dispatch!(ticket.user,ticket.conversation,body,controller.signal,ticket,{sdk}) : await send();
      if (!ticket && body.stream_options && [400, 422].includes(response.status) && await dropRejectedChatOptions(response, body)) {
        response = await send();
      }
      trace?.response(response);
      headersAt = performance.now();
      timing.upstreamHeadersMs = headersAt - sentAt;
      timing.upstreamStatus = response.status;
      const {ready, uploaded, headers} = wire;
      if (attempts === 1 && ready && uploaded && headers && ready <= uploaded && uploaded <= headers) {
        timing.transportReadyMs = ready - sentAt;
        timing.uploadMs = uploaded - ready;
        timing.responseHeadersWaitMs = headers - uploaded;
        timing.headersDispatchMs = headersAt - headers;
      }
      const delay = retryAfter(response);
      if (delay) reply.header('retry-after',delay);
      if (!response.ok) return reply.code(response.status).send({ error: { type: 'upstream_error', message: `Codex 上游请求失败 (${response.status})` } });
      let messageId: string | undefined;
      let recorded = false;
      function recordUsage(usage: Json) {
        if (recorded) return;
        const xindu = protocol === 'responses' && baseUrl.replace(/\/+$/,'') === 'https://xindu.xyz/v1';
        const tokens = modelReceipt(usage,xindu);
        if (!tokens) return;
        recorded = true;
        record(tokens,messageId,xindu ? cacheWrites(usage) : undefined);
      }
      const chat = protocol === 'chat_completions';
      if (body.stream) {
        if (!response.body) return reply.code(502).send({ error: { type: 'upstream_error', message: 'Codex 上游未返回流' } });
        reply.hijack();
        reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
        // A UI hint only. Claude receives no executable block until validation.
        if (toolGeneration) reads.onFirstToolDelta = () => {
          if (timing.firstToolMs !== undefined) return;
          generating = true;
          toolGeneration(true);
        };
        let toolOpen = false;
        for await (const event of toClaudeStream(response, model, chat, recordUsage, reads)) {
          const writable = reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          if (event.type === 'message_start') messageId = event.message.id;
          if (event.type === 'content_block_start') toolOpen = event.content_block.type === 'tool_use';
          if (timing.firstTextMs === undefined && event.delta?.type === 'text_delta') {
            const now = performance.now();
            timing.firstTextMs = now - started;
            timing.firstTextForwardMs = now - reads.lastChunkAt;
            if (run?.input && timing.sdkPrepareMs !== undefined && messageId) {
              const { receivedAt, requestId } = run.input;
              // Freeze the counters at the first text write. More frames can
              // arrive before the SDK reports this message back to the runtime.
              const upstreamWaitMs = timing.upstreamHeadersMs + reads.waitMs;
              const firstTextTiming = {
                inputToSdkMs: timing.inputToSdkMs,
                sdkToBridgeMs: timing.sdkToBridgeMs,
                upstreamWaitMs,
                backpressureMs,
                bridgeProcessMs: timing.firstTextMs - upstreamWaitMs - backpressureMs,
              };
              // The CLI may request an automatic title concurrently. Match the
              // SDK's actual root message, independent of HTTP completion order.
              const pending = run.firstText ??= new Map();
              if (pending.size >= 8) pending.delete(pending.keys().next().value!);
              pending.set(messageId, (sdkAt: number) => {
                const publishedAt = performance.now();
                const phases: Record<string, number> = {
                  ...firstTextTiming,
                  bridgeToSdkMs: sdkAt - now,
                  sdkPublishMs: publishedAt - sdkAt,
                  inputToFirstTextMs: publishedAt - receivedAt,
                };
                for (const key in phases) phases[key] = Math.round(phases[key] * 1000) / 1000;
                logTiming({ inputReqId: requestId, ...phases }, 'Claude first text timing');
              });
            }
          }
          if (timing.firstToolMs === undefined && toolOpen && event.type === 'content_block_stop') {
            const now = performance.now();
            timing.firstToolMs = now - started;
            timing.firstToolForwardMs = now - reads.lastChunkAt;
            finishGeneration();
          }
          if (!writable) {
            const paused = performance.now();
            try {
              await once(reply.raw, 'drain', { signal: controller.signal });
            } finally {
              backpressureMs += performance.now() - paused;
            }
          }
        }
        reply.raw.end();
      } else {
        const start = performance.now();
        let raw;
        try {
          raw = await response.text();
        } finally {
          reads.waitMs = performance.now() - start;
        }
        const payload = JSON.parse(raw);
        const message = chat ? chatToMessages(payload, model) : responseToMessages(payload, model);
        messageId = message.id;
        recordUsage(payload.usage);
        reply.send(message);
      }
      outcome = 'ok';
      return reply;
    } catch {
      if (controller.signal.aborted && !timedOut) return reply;
      request.log.warn({ providerId: id }, 'Claude to Codex protocol bridge failed');
      return failure(reply, timedOut ? 504 : 502, timedOut ? 'Codex 上游请求超时' : 'Codex 上游请求失败', reply.raw.headersSent);
    } finally {
      finishGeneration();
      runtime?.active.delete(controller);
      clearTimeout(timeout);
      if (sentAt) {
        const end = performance.now();
        timing.beforeUpstreamMs = sentAt - started;
        if (request.headers['content-length']) timing.requestBytes = Number(request.headers['content-length']);
        timing.requestConvertMs = requestConvertMs;
        if (headersAt) {
          if (reads.firstChunkAt) timing.firstChunkMs = reads.firstChunkAt - started;
          if (reads.firstToolDeltaAt) timing.firstToolDeltaMs = reads.firstToolDeltaAt - started;
          timing.upstreamBodyWaitMs = reads.waitMs;
          timing.backpressureMs = backpressureMs;
          timing.responseProcessMs = Math.max(0, end - headersAt - reads.waitMs - backpressureMs);
          timing.localProcessMs = timing.beforeUpstreamMs + timing.responseProcessMs;
        }
        timing.totalMs = end - started;
        for (const key in timing) timing[key] = Math.round(timing[key] * 1000) / 1000;
        logTiming({ protocol, stream: !!body.stream, attempts, ...timing,
          inputReqId: runtime?.timing?.input?.requestId,
          ...(timing.sdkPrepareMs !== undefined && { sdkReused: runtime?.timing?.reused ?? false }),
          outcome: timedOut ? 'timeout' : controller.signal.aborted ? 'aborted' : outcome,
        }, 'Claude bridge timing');
      }
    }
  });
};

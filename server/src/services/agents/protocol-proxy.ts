import {sendSubscription,subscriptionProviders} from './codex/subscription.js';
import {getDb} from '../../db/index.js';
import {runtimeBinding,sdkSettings,internalRequest,recordModelUsage,modelBodyLimit,modelBodyError,keyDigest,upstreamSessionHeaders} from './model-gateway.js';
import {modelAccounts} from './model-accounts.js';
import {retryAfter} from './model-source.js';
import {responseUsage} from './response-usage.js';
import {providerApiUrl} from './provider-probe.js';
import type { FastifyPluginAsync } from 'fastify';
import { config } from '../../config.js';
import {deriveAgentSecret} from './management-store.js';
import {apiProviders} from './provider-interop.js';
import { codexEngineBaseUrl, isXaiResponsesHost } from './codex/xai-responses.js';
import { routeSecret } from './api-keys.js';
import { rejectsUsageOption, chatToMessages, messagesToChat, messagesToResponse, responseToMessages, toClaudeStream } from './protocol-bridge.js';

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

export const protocolProxyPlugin: FastifyPluginAsync = async app => {
  app.post<{ Params: { providerId: string }; Body: Json }>('/claude-providers/:providerId/v1/messages', { bodyLimit: modelBodyLimit, errorHandler: modelBodyError }, async (request, reply) => {
    const alias = request.params.providerId;
    if (!loopback(request.raw.socket.remoteAddress)) return reply.code(403).send({ error: { type: 'invalid_request_error', message: 'Provider 代理仅允许本机访问' } });
    let ticket: {user:string;conversation:string;cwd:string;actor?:string} | undefined;
    let sessionKey: string | undefined;
    const runtime=runtimeBinding(String(request.headers['x-api-key']??''),request.headers['x-octo-runtime']);
    if (runtime) {
      if (runtime.protocol!=='messages'||!alias.startsWith('_codex_')||request.headers.origin||
          ['x-agentmanager-client-ip','forwarded','x-forwarded-for','x-real-ip','x-forwarded-host','x-forwarded-proto'].some(k=>k in request.headers))
        return failure(reply,403,'仅允许本机运行会话');
      const user=runtime.owner,tab=runtime.agent.session_id;
      const binding='provider:'+alias.slice(7);
      try {
        const row=getDb().prepare(`SELECT native_session_id,claude_session_id,
          (SELECT path FROM projects WHERE projects.id=sessions.project_id) cwd,
          EXISTS(SELECT 1 FROM session_user_access WHERE session_id=sessions.id) shared
          FROM sessions WHERE id=? AND created_by_user_id=? AND agent_environment_id=?
          AND agent_id='claude' AND status IN ('pending','launching','running')`)
          .get(tab,user,'claude-provider:'+alias) as {native_session_id:string|null;claude_session_id:string|null;cwd:string|null;shared:number}|undefined;
        if (!row || !modelAccounts.choices(user,binding).some(a=>a.id===binding && a.models.includes(request.body?.model)) ||
            modelAccounts.account(user,binding).id!==runtime.originalAccount) return failure(reply,403,'账号不可用');
        if (alias.startsWith('_codex__sub_')) {
          ticket = { user, cwd: row.cwd ?? '', actor: row.shared ? undefined : user, conversation: JSON.stringify(['claude', tab, row.native_session_id]) };
        } else {
          // Claude renews its runtime handle on resume. Scope routing to the authorized conversation instead.
          sessionKey = keyDigest(JSON.stringify([
            'claude', runtime.originalAccount, user, tab, row.native_session_id ?? row.claude_session_id, request.body.model,
          ]));
        }
      } catch { return failure(reply,401,'会话凭证无效'); }
    } else if (alias.startsWith('_codex__sub_') || request.headers['x-octo-runtime'] || request.headers['x-api-key'] !== deriveAgentSecret(`claude-messages-bridge:${alias}`)) return reply.code(401).send({ error: { type: 'authentication_error', message: 'Provider 代理凭证无效' } });
    if (!alias.startsWith('_codex_')) return reply.code(404).send({ error: { type: 'invalid_request_error', message: '共享 Provider 不存在' } });
    const id = alias.slice(7);
    const source = (ticket ? subscriptionProviders().map(p=>({...p,id:p.id.slice(7)})) : apiProviders()).find(item => item.id === id && item.enabled);
    if (!source || typeof source.fields.baseUrl !== 'string') return reply.code(404).send({ error: { type: 'invalid_request_error', message: 'Codex Provider 不可用' } });
    if ((ticket || id.startsWith('_key_')) && (!Array.isArray(source.fields.models) || !source.fields.models.includes(request.body?.model)))
      return failure(reply,403,'Key 或模型不可用');
    const messages = source.fields.protocol==='anthropic_messages';
    const protocol = source.fields.protocol === 'chat_completions' ? 'chat_completions' : source.fields.protocol === 'gemini' ? 'gemini' : 'responses';
    // Gemini and xAI both enter Codex's local Responses bridge, which owns upstream auth and stream conversion.
    const useCodexBridge = !messages && (protocol === 'gemini' || (protocol === 'responses' && isXaiResponsesHost(source.fields.baseUrl)));
    const baseUrl = useCodexBridge ? codexEngineBaseUrl(id, source.fields, config.port) : source.fields.baseUrl;
    const apiKey = ticket ? undefined : useCodexBridge ? deriveAgentSecret(`codex-responses-bridge:${id}`) : routeSecret(id);
    if (!ticket && !apiKey) return reply.code(404).send({ error: { type: 'invalid_request_error', message: 'Codex Provider 不可用' } });
    let body: Json;
    try {
      if (!request.body || typeof request.body.model !== 'string' || !Array.isArray(request.body.messages)) throw Error('Anthropic Messages 请求无效');
      body = messages ? request.body : protocol === 'chat_completions' ? messagesToChat(request.body) : messagesToResponse(request.body);
    } catch (error) {
      return reply.code(400).send({ type: 'error', error: { type: 'invalid_request_error', message: error instanceof Error ? error.message : 'Anthropic Messages 请求无效' } });
    }
    if (runtime && runtime.active.size>=8) return failure(reply,429,'并发请求已达上限');
    const controller = new AbortController();
    runtime?.active.add(controller);
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort(); });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, useCodexBridge || ticket ? 600_000 : 120_000);
    timeout.unref();
    try {
      if(runtime)internalRequest(runtime.account);
      if (messages) {
        const url=providerApiUrl(source.fields.baseUrl,'models').replace(/\/models$/, '/messages');
        const response=await fetch(url,{
          method:'POST',redirect:'error',signal:controller.signal,body:JSON.stringify(body),
          headers:{'x-api-key':apiKey!,'anthropic-version':'2023-06-01','content-type':'application/json'},
        });
        if(!response.ok||!response.body)return failure(reply,response.ok?502:response.status,'Messages 上游请求失败');
        return reply.type(body.stream?'text/event-stream':'application/json').send(response.body);
      }
      const affinity = useCodexBridge ? undefined : sessionKey;
      if (affinity && protocol === 'responses') body.prompt_cache_key = affinity;
      const send = () => fetch(endpoint(baseUrl, protocol === 'chat_completions' ? '/chat/completions' : '/responses'), {
        method: 'POST', headers: {
          authorization: `Bearer ${apiKey}`, 'content-type': 'application/json',
          accept: body.stream ? 'text/event-stream' : 'application/json',
          ...(affinity && upstreamSessionHeaders(affinity)),
        },
        body: JSON.stringify(body), redirect: 'error', signal: controller.signal,
      });
      const limits = ticket && runtime && sdkSettings(runtime.account);
      const sdk = runtime && limits?.forwarding === 'sdk'
        ? { account: runtime.account, key: 'internal-' + runtime.account, resume: true, limits } : undefined;
      let response = ticket ? await sendSubscription(id,ticket.user,ticket.conversation,body,controller.signal,ticket,{sdk}) : await send();
      if (!ticket && body.stream_options && [400, 422].includes(response.status) && await rejectsUsageOption(response)) {
        delete body.stream_options;
        response = await send();
      }
      const delay = retryAfter(response);
      if (delay) reply.header('retry-after',delay);
      if (!response.ok) return reply.code(response.status).send({ error: { type: 'upstream_error', message: `Codex 上游请求失败 (${response.status})` } });
      if (runtime && response.body) {
        const meter=responseUsage(!!body.stream,tokens=>recordModelUsage('internal',runtime.account,tokens));
        response=new Response(response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
          transform(chunk,out){meter.write(chunk);out.enqueue(chunk)},flush(){meter.end()}
        })),{headers:response.headers});
      }
      if (body.stream) {
        if (!response.body) return reply.code(502).send({ error: { type: 'upstream_error', message: 'Codex 上游未返回流' } });
        reply.hijack();
        reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
        for await (const event of toClaudeStream(response, String(request.body.model), protocol === 'chat_completions')) reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        reply.raw.end();
        return reply;
      }
      const payload = await response.json() as Json;
      return protocol === 'chat_completions' ? chatToMessages(payload, String(request.body.model)) : responseToMessages(payload, String(request.body.model));
    } catch (error) {
        if (controller.signal.aborted && !timedOut) return reply;
      request.log.warn({ ...(!ticket && {err:error}), providerId: id }, 'Claude to Codex protocol bridge failed');
        return failure(reply, timedOut ? 504 : 502, timedOut ? 'Codex 上游请求超时' : 'Codex 上游请求失败', reply.raw.headersSent);
    } finally { runtime?.active.delete(controller); clearTimeout(timeout); }
  });
};

import { providerStream, type ProviderEvents } from './stream.js';
import type { StoredProvider } from '../management-store.js';
import type { TurnUsage } from './usage.js';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AgentContext, AgentEnvironmentPort } from '../types.js';

type ModelChoice = ReturnType<NonNullable<AgentEnvironmentPort['choices']>>[number] & {
  accountName?: string;
};

export interface ModelSource {
  bindingFor(id: string): string;
  probe(endpoint: string, key: string): Promise<import('../types.js').AgentProviderDetection>;
  choices(
    user: string,
    binding?: string | null,
    engine?: string,
  ): ModelChoice[];
  metadata?(binding:string): StoredProvider['fields'] | undefined;
  removed(binding: string): boolean;
  route(binding: string): {
    delegated?: boolean;
    promptCacheKey?: boolean;
    send?: (user:string,conversation:string,payload:Record<string,unknown>,signal:AbortSignal,usage?:{cwd:string;actor?:string})=>Promise<Response>;
    baseUrl: string; chat: boolean; key: string; billing?: StoredProvider['fields'] };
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

// This gateway's Responses translation drops the cache and reasoning
// counters. Select the native protocol before opening the client, never
// resubmit a turn to recover missing usage.
export function useChatCompletions(route: {baseUrl: string; chat: boolean}, model: string) {
  if (route.chat) return true;
  if (!/^deepseek-v4(?:\.1-flash|-flash|-pro)$/i.test(model)) return false;
  const url = new URL(route.baseUrl);
  return url.origin === 'https://xindu.xyz' && /^\/v1\/?$/.test(url.pathname);
}

// Only advertise the Responses models verified to accept all three efforts.
// A provider alias or a chat-completions route alone is insufficient evidence.
export function reasoningEfforts(model: string, chat: boolean): string[] {
  return !chat && (model === 'gpt-6.2-sol' || model === 'gpt-6.3-astra')
    ? ['default', 'low', 'medium', 'high']
    : [];
}

// Only the instruction fields before the first user input are eligible. Never
// retain request bodies, tool definitions, previous messages or binary parts.
export function startupInstructions(payload: any, chat: boolean) {
  const sections: string[] = [];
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

// A short-lived loopback credential is scoped to one process, one model and one route.
// Recheck source authorization on every request, including native tool continuations.
export async function openGateway(
  source: ModelSource,
  context: AgentContext,
  model: string,
  usage?: () => TurnUsage | undefined,
  observe?: () => ProviderEvents | undefined,
  turnEffort?: () => string,
  actor?: () => string | undefined,
) {
  const binding = provider(source, context).id;
  const chat = useChatCompletions(source.route(binding), model);
  const sessionKey = context.nativeId ? createHash('sha256').update(JSON.stringify([
    context.session.created_by_user_id,binding,context.session.agent_id,context.session.id,context.nativeId,model,
  ])).digest('hex') : undefined;
  const suffix = chat ? '/chat/completions' : '/responses';
  const token = randomBytes(32).toString('hex');
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    const accounting = usage?.();
    const sender = actor?.();
    let events: ProviderEvents | undefined;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      if (
        req.method !== 'POST' ||
        req.url !== '/v1' + suffix ||
        req.headers.authorization !== 'Bearer ' + token
      ) {
        res.writeHead(403).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        if ((bytes += chunk.length) > 32 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      let body = Buffer.concat(chunks);
      const payload = JSON.parse(body.toString());
      // Revalidate the binding once, after the last byte arrives and before reading credentials.
      const selected = source.choices(context.session.created_by_user_id!, binding).find(p=>p.id===binding);
      if (payload.model !== model || !selected?.models.includes(model) ||
          (context.environmentAccess && !context.environmentAccess(binding))) {
        res.writeHead(403).end();
        return;
      }
      // Title and other auxiliary requests must never enter the public reply.
      if (Array.isArray(payload.tools) && payload.tools.length && accounting && usage?.() === accounting)
        events = observe?.();
      const route = source.route(binding);
      if (chat !== useChatCompletions(route, model)) throw Error();
      const url = new URL(route.baseUrl);
      url.pathname =
        url.pathname.replace(/\/+$/, '').replace(/\/(responses|chat\/completions|models)$/i, '') + suffix;
      let changed = false;
      const efforts = selected.reasoning_efforts?.[model] ?? reasoningEfforts(model, chat);
      // Reuse the SDK's opaque cache key for gateways that route on session
      // headers. No cross-turn state in the proxy, and no client header passthrough.
      const cacheKey = payload.prompt_cache_key;
      const affinity = !chat && typeof cacheKey === 'string' &&
        /^[A-Za-z0-9_-]{16,64}$/.test(cacheKey) ? cacheKey : sessionKey;
      if (route.promptCacheKey && !cacheKey && affinity) {
        payload.prompt_cache_key = affinity;
        changed = true;
      }
      const effort = turnEffort?.();
      if ((events || route.send) && effort && effort !== 'default' && efforts.includes(effort)) {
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
      if (chat && accounting && payload.stream === true) {
        payload.stream_options = { ...payload.stream_options, include_usage: true };
        changed = true;
      }
      if (changed) body = Buffer.from(JSON.stringify(payload));
      const key = route.key;
      if (events?.startup) {
        let text = startupInstructions(payload, chat);
        for (const secret of [token, key, context.platformToolEnvironment?.AGENT_MANAGER_COLLABORATION_SESSION]) {
          if (secret) text = text.replaceAll(secret, '[隐藏]');
        }
        events.startup(text);
      }
      const requestedAt = new Date().toISOString();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]);
      const result = route.send ? await route.send(context.session.created_by_user_id!,
        JSON.stringify([context.session.agent_id,context.session.id,context.nativeId]),payload,signal,{cwd:context.projectPath ?? '',actor:sender}) : await fetch(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + key,
          'content-type': 'application/json',
          accept: payload.stream ? 'text/event-stream' : 'application/json',
          'accept-encoding': 'identity',
          ...(affinity ? { 'session-id': affinity, session_id: affinity } : {}),
        },
        redirect: 'error',
        body,
        signal,
      });
      if (!result.ok || !result.body) {
        events?.failed(result.status === 404
          ? 'Provider 请求失败（HTTP 404） · 请检查 ' + (chat ? 'Chat Completions' : 'Responses') + ' 接口地址和当前模型是否可用'
          : 'Provider 请求失败（HTTP ' + result.status + '）');
        await result.body?.cancel();
        res
          .writeHead(result.status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'Provider HTTP ' + result.status } }));
        return;
      }
      res.writeHead(result.status, {
        'content-type': result.headers.get('content-type') || 'application/json',
      });
      const upstream = Readable.fromWeb(result.body as any);
      const stream =
        result.headers.get('content-type')?.includes('text/event-stream') ?? payload.stream === true;
      // A successful SSE connection can precede the first model event by seconds.
      if (stream) res.flushHeaders();
      if (stream && accounting)
        await pipeline(
          upstream,
          providerStream(events, toolNames),
          accounting.request(route.baseUrl, model, stream, route.billing, requestedAt),
          res,
        );
      else if (accounting) await pipeline(upstream, accounting.request(route.baseUrl, model, false, route.billing, requestedAt), res);
      else await pipeline(upstream, res);
    } catch (error) {
      if (!controller.signal.aborted)
        events?.failed(
          error instanceof Error && error.name === 'TimeoutError'
            ? 'Provider 请求超时'
            : 'Provider 连接中断，请检查本轮执行结果',
        );
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Provider 代理启动失败');
  return {
    chat,
    model,
    url: 'http://127.0.0.1:' + address.port + '/v1',
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
export type Gateway = Awaited<ReturnType<typeof openGateway>>;

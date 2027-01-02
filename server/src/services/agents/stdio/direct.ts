import type { Duplex } from 'node:stream';
import type { PrivateChannel } from './rpc.js';
import { providerStream, type ProviderEvents } from './stream.js';
import type { TurnUsage } from './usage.js';
import { traceRoute } from '../model-trace.js';
import { modelBodyLimit, upstreamSessionHeaders } from '../model-gateway.js';
import { requestTimer, upstreamRequestId } from '../gateway-receipts.js';
import type { ModelSource } from '../model-source.js';
import { refreshGatewayPricing } from '../model-pricing.js';

type Route = ReturnType<ModelSource['route']>;

const phases = {
  connect: '建立连接',
  proxy: '建立代理隧道',
  tls: 'TLS 握手',
  upload: '发送请求',
  headers: '等待响应头',
  stream: '接收响应',
};
const overloadStates = { retry: true, exhausted: true, partial: true, later: true };
const reasons = {
  dns: '域名解析失败',
  certificate: '证书校验失败',
  tls: 'TLS 协议错误',
  timeout: '超时',
  refused: '连接被拒绝',
  reset: '连接被重置',
  closed: '连接提前关闭',
  unreachable: '网络不可达',
  proxy_unavailable: '代理服务暂时不可用',
  unknown: '连接异常',
};

// Only accept known diagnostic codes from the engine. Never log arbitrary exception text.
function diagnosticCode<T extends object>(labels: T, value: unknown) {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? (value as keyof T) : undefined;
}

// Only the trusted engine process gets this anonymous duplex pipe. It sends a
// bounded request description, then usage and tool events. Neither the prompt
// nor the generated response travels through a platform HTTP listener.
export function directChannel(options: {
  key: string;
  collaboration?: string;
  receipt(): { route: Route; turn: TurnUsage; account?: string; events?: ProviderEvents; actor?: string };
  agent: string;
  binding: string;
  model: string;
  session?: string;
  native?:()=>string|null|undefined;project?:string;
  affinity?: string;
  url: string;
  protocol: string;
  cwd: string;
  effort(): string | undefined;
}) {
  const { agent, binding, model, session, affinity, url, protocol, cwd } = options;
  let pipe: Duplex | undefined;
  let closed = false;
  function begin(info: Record<string, any>) {
    if (
      closed ||
      info.model !== model ||
      info.url !== url ||
      !Number.isSafeInteger(info.bytes) ||
      info.bytes < 1 ||
      info.bytes > modelBodyLimit
    )
      throw Error('Invalid model request');
    const { route, turn, events, account, actor } = options.receipt();
    const at = new Date();
    const trace = traceRoute(undefined, {
      agent,
      provider: binding,
      model,
      session,
      affinity,
      input: protocol,
      output: protocol,
      payload: {},
    });

    const timer=requestTimer(account,at.getTime(),cwd,actor,model,{engine:agent,requestId:trace?.modelRequestId,tab:session,
      native:options.native?.(),project:options.project,turn:turn.turnId,effort:options.effort()},!!info.stream);
    const meter = turn.request(
      route.baseUrl,
      model,
      !!info.stream,
      route.billing,
      at.toISOString(),
      (tokens, id, estimate, writes) => {
        trace?.usage(tokens, writes, estimate);
        timer.record(tokens,id,estimate,writes);
      },undefined,timer.observe,
    );
    meter.resume();
    const progress = info.stream && events ? providerStream(events, new Set<string>(info.tools ?? [])) : undefined;
    progress?.on('error', () => {}).resume();
    if (typeof info.instructions === 'string') {
      let text = info.instructions.replaceAll(route.key, '[隐藏]');
      if (options.collaboration) text = text.replaceAll(options.collaboration, '[隐藏]');
      events?.startup?.(text);
    }
    let reportedFailure = false;
    return {
      observe(event: unknown, accountingOnly: boolean) {
        const bytes = Buffer.from(info.stream ? 'data: ' + JSON.stringify(event) + '\n\n' : JSON.stringify(event));
        meter.write(bytes);
        if (!accountingOnly) {
          if (progress && (event as {type?: string})?.type === 'response.failed') reportedFailure = true;
          progress?.write(bytes);
        }
      },
      finish(status?: number, complete = false, frame?: Record<string, unknown>) {
        progress?.end();
        meter.end();
        const phase = diagnosticCode(phases, frame?.failurePhase);
        const reason = diagnosticCode(reasons, frame?.failureReason);
        const retries = frame?.connectRetries;
        const retried = typeof retries === 'number' && Number.isInteger(retries) && retries > 0 && retries <= 5;
        const evidence = {
          ...(phase && reason && { failurePhase: phase, failureReason: reason }),
          upstreamRequestId: upstreamRequestId(frame?.upstreamRequestId),
        };
        timer.finish(status,complete,retried?retries:frame&&retries==null?0:undefined,evidence);
        const count = frame?.overloadRetries;
        const attempt = typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 3 ? count : undefined;
        const delay = frame?.retryDelay;
        const overload = attempt === undefined ? undefined : diagnosticCode(overloadStates, frame?.overload);
        if (overload === 'retry' && attempt !== undefined && attempt < 3 &&
            typeof delay === 'number' && Number.isInteger(delay) && delay > 0 && delay <= 60) {
          events?.progress(`模型服务过载，${delay} 秒后自动重试（${attempt + 1}/3）`);
        } else if (overload === 'exhausted') {
          events?.failed('模型服务仍然过载，已重试 3 次，请稍后再试');
        } else if (overload === 'partial') {
          events?.failed('模型服务过载，响应可能已有部分输出，未自动重试，请核对本轮记录');
        } else if (overload === 'later') {
          events?.failed('模型服务过载，上游要求等待超过 60 秒，请稍后再试');
        } else if (!complete && !reportedFailure) {
          if (status && status >= 400) events?.failed('Provider 请求失败（HTTP ' + status + '）');
          else if (phase && reason) {
            const unsent = phase === 'connect' || phase === 'proxy' || phase === 'tls';
            const outcome = unsent ? '模型请求未发送' : '执行结果未知，请先核对本轮记录';
            const retry = retried ? `，已重连 ${retries} 次` : '';
            events?.failed(`Provider ${phases[phase]}时${reasons[reason]}${retry}，${outcome}`);
          } else events?.failed('Provider 响应中断，执行结果未知，请先核对本轮记录');
        }
        trace?.finish(status, complete, {
          ...(overload && { overload }),
          ...(attempt !== undefined && { overloadRetries: attempt }),
          ...evidence,
          ...(retried && {
            connectRetries: retries,
            retryReason: diagnosticCode(reasons, frame?.retryReason),
            retryPhase: diagnosticCode(phases, frame?.retryPhase),
          }),
        });
      },
    };
  }
  const pending = new Map<number, ReturnType<typeof begin>>();
  const control: PrivateChannel = (socket) => {
    if (pipe || closed) {
      socket.destroy();
      return;
    }
    pipe = socket;
    refreshGatewayPricing();
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      for (const request of pending.values()) request.finish();
      pending.clear();
    });
    // The credential belongs to this launch. No request waits on the host for authorization.
    socket.write(
      JSON.stringify({
        key: options.key,
        url,
        model,
        protocol,
        headers: affinity ? upstreamSessionHeaders(affinity) : {},
        effort: options.effort(),
      }) + '\n',
    );
    let buffer = '';
    socket.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) return socket.destroy();
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let reply = false;
        try {
          const frame = JSON.parse(line);
          reply = !!frame.end;
          const { id } = frame;
          if (!Number.isSafeInteger(id) || socket.writableLength > 65536) return socket.destroy();
          const request = pending.get(id);
          if (frame.start && !request && pending.size < 8) {
            pending.set(id, begin(frame.start));
          } else if (request && frame.event) request.observe(frame.event, frame.overload === true || frame.httpError === true);
          else if (request && frame.end) {
            pending.delete(id);
            request.finish(frame.status, frame.complete === true, frame);
            // Drain the receipt before ACP can settle the turn.
            socket.write('{}\n');
          } else return socket.destroy();
        } catch {
          // Only completion frames have a synchronous reply.
          // A malformed event must never leave a reply for the next request.
          if (reply) {
            socket.write('{}\n');
            continue;
          }
          return socket.destroy();
        }
      }
    });
  };
  return {
    direct: control,
    async close() {
      closed = true;
      pipe?.destroy();
    },
  };
}

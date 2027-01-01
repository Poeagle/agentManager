import type { Duplex } from 'node:stream';
import type { PrivateChannel } from './rpc.js';
import { providerStream, type ProviderEvents } from './stream.js';
import type { TurnUsage } from './usage.js';
import { traceRoute } from '../model-trace.js';
import { modelBodyLimit, upstreamSessionHeaders } from '../model-gateway.js';
import { recordApiReceipt } from '../gateway-receipts.js';
import type { ModelSource } from '../model-source.js';
import { refreshGatewayPricing } from '../model-pricing.js';

type Route = ReturnType<ModelSource['route']>;

// Only the trusted engine process gets this anonymous duplex pipe. It sends a
// bounded request description, then usage and tool events. Neither the prompt
// nor the generated response travels through a platform HTTP listener.
export function directChannel(options: {
  key?: string;
  collaboration?: string;
  receipt(): { route: Route; turn: TurnUsage; account?: string; events?: ProviderEvents; actor?: string };
  agent: string;
  binding: string;
  model: string;
  session?: string;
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

    const meter = turn.request(
      route.baseUrl,
      model,
      !!info.stream,
      route.billing,
      at.toISOString(),
      (tokens, id, estimate, writes) => {
        trace?.usage(tokens, writes, estimate);
        if (account) recordApiReceipt(account, at.getTime(), cwd, actor, model, tokens, id, estimate);
      },
    );
    meter.resume();
    const progress = info.stream && events ? providerStream(events, new Set<string>(info.tools ?? [])) : undefined;
    progress?.on('error', () => {}).resume();
    if (typeof info.instructions === 'string') {
      let text = info.instructions.replaceAll(route.key, '[隐藏]');
      if (options.collaboration) text = text.replaceAll(options.collaboration, '[隐藏]');
      events?.startup?.(text);
    }
    return {
      observe(event: unknown) {
        const bytes = Buffer.from(info.stream ? 'data: ' + JSON.stringify(event) + '\n\n' : JSON.stringify(event));
        meter.write(bytes);
        progress?.write(bytes);
      },
      finish(status?: number, complete = false) {
        progress?.end();
        meter.end();
        if (!complete)
          events?.failed(
            status && status >= 400
              ? 'Provider 请求失败（HTTP ' + status + '）'
              : 'Provider 响应中断，执行结果未知，请先核对本轮记录',
          );
        trace?.finish(status, complete);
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
          } else if (request && frame.event) request.observe(frame.event);
          else if (request && frame.end) {
            pending.delete(id);
            request.finish(frame.status, frame.complete === true);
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

import type { ModelRequestTiming } from '../model-source.js';
import { openSubscriptionSocket, subscriptionSocketEndpoint } from './subscription-transport.js';
import { turnStateHeader } from './subscription-request.js';

let active = 0;

// One inference per connection. An undefined result guarantees that no
// response.create was sent and the caller may still use the HTTP transport.
export async function subscriptionWebSocket(
  headers: Record<string, string>,
  request: object,
  signal: AbortSignal,
  checkAccess: () => void,
  timing?: ModelRequestTiming,
): Promise<Response | undefined> {
  signal.throwIfAborted();
  if (active >= 32) return;
  const message = JSON.stringify({ type: 'response.create', ...request });
  const handshake = { ...headers, 'OpenAI-Beta': 'responses_websockets=2026-02-06' };
  timing?.sending({
    method: 'WebSocket', url: subscriptionSocketEndpoint, headers: handshake, payload: message,
  });
  const socket = openSubscriptionSocket(handshake, timing?.sentHeaders);
  active++;
  socket.once('close', () => active--);
  return new Promise((resolve, reject) => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let finished = false;
    const output = new Headers({ 'content-type': 'text/event-stream' });
    function stop() {
      finished = true;
      signal.removeEventListener('abort', abort);
      socket.terminate();
    }
    function abort() {
      stop();
      if (controller) controller.error(signal.reason);
      else reject(signal.reason);
    }
    function emit(event: object) {
      controller!.enqueue(Buffer.from('data: ' + JSON.stringify(event) + '\n\n'));
      if ((controller!.desiredSize ?? 0) <= 0) socket.pause();
    }
    function fail() {
      if (finished) return;
      stop();
      if (!controller) return reject(Error('订阅 WebSocket 握手失败'));
      emit({
        type: 'response.failed',
        response: {
          object: 'response',
          status: 'failed',
          error: { code: 'upstream_error', message: '订阅 WebSocket 响应失败或中断，请先核对调用记录。' },
        },
      });
      controller.close();
    }
    socket.on('error', fail);
    socket.once('close', fail);
    signal.addEventListener('abort', abort, { once: true });
    socket.once('unexpected-response', (_req, res) => {
      if (finished) return;
      timing?.headers();
      const status = res.statusCode ?? 502;
      res.destroy();
      stop();
      if ([404, 405, 426].includes(status)) return resolve(undefined);
      const delay = res.headers['retry-after'];
      resolve(
        new Response(null, {
          status: status >= 400 && status <= 599 ? status : 502,
          headers: status === 429 && delay ? { 'retry-after': delay } : {},
        }),
      );
    });
    socket.once('upgrade', (res) => {
      const state = res.headers[turnStateHeader];
      if (typeof state === 'string') output.set(turnStateHeader, state);
    });
    socket.once('open', () => {
      if (finished) return;
      timing?.headers(101);
      try {
        checkAccess();
      } catch (error) {
        stop();
        return reject(error);
      }
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        pull() {
          if (!finished) socket.resume();
        },
        cancel() {
          stop();
        },
      });
      resolve(new Response(body, { headers: output }));
      socket.send(message, (error) => {
        if (error) fail();
      });
    });
    socket.on('message', (bytes, binary) => {
      if (finished) return;
      if (binary) return fail();
      try {
        const event = JSON.parse(bytes.toString());
        if (typeof event?.type !== 'string' || event.type === 'error' || event.type === 'response.failed')
          return fail();
        if (event.type === 'response.done') {
          event.type = event.response?.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
        }
        if (event.type === 'response.completed' && (!event.response || event.response.status === 'failed'))
          return fail();
        emit(event);
        if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          stop();
          controller!.close();
        }
      } catch {
        fail();
      }
    });
  });
}

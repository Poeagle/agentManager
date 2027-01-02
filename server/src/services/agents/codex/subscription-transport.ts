import WebSocket from 'ws';
import { Agent, Client, Pool, type Dispatcher, buildConnector } from 'undici';
import { ModelSetupError } from '../model-source.js';

const transient = new Set([
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
]);

function stage(code: string) {
  if (code === 'EAI_AGAIN' || code === 'ENOTFOUND') return 'dns';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'connect_timeout';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'connect_reset';
  if (code.includes('CERT') || code.startsWith('UNABLE_TO_')) return 'certificate';
  if (code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_')) return 'tls';
  return 'connect';
}

// Only the connector retries. Until its first successful callback, Undici has
// no socket on which to write the authorization header or the inference POST.
export function subscriptionConnector(dial = buildConnector({ timeout: 7000 })): buildConnector.connector {
  return (options, done) => {
    let attempts = 0;
    function connect() {
      attempts++;
      dial(options, (error, socket) => {
        if (!error) return done(null, socket);
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (!options.httpSocket && attempts < 3 && transient.has(code)) {
          setTimeout(connect, attempts * 150);
          return;
        }
        done(new ModelSetupError(stage(code), attempts), null);
      });
    }
    connect();
  };
}

// Pool forwards the same dispatch options to a client, synchronously when free
// and on drain when saturated. Keep the observer off the wire and per request.
const assigned = Symbol('poolAssigned');
class SubscriptionClient extends Client {
  override dispatch(options: Dispatcher.DispatchOptions & { [assigned]?: () => void }, handler: Dispatcher.DispatchHandlers) {
    options[assigned]?.();
    return super.dispatch(options, handler);
  }
}

export function observePool(onWait?: (ms: number) => void) {
  if (!onWait) return subscriptionDispatcher;
  const dispatch: Dispatcher['dispatch'] = (options, handler) => {
    let queuedAt: number | undefined;
    const tagged = { ...options, [assigned]: () => onWait(queuedAt == null ? 0 : performance.now() - queuedAt) };
    const ready = subscriptionDispatcher.dispatch(tagged, handler);
    queuedAt = performance.now();
    return ready;
  };
  return { dispatch };
}

// Dedicated to the fixed subscription origin. Keep idle TLS connections warm
// between turns and do not pipeline non-idempotent operations.
export const createSubscriptionDispatcher = (connections:number) => new Agent({
  connect: subscriptionConnector(),
  connections,
  factory: (origin, options) => new Pool(origin, {
    ...options,
    factory: (url, config) => new SubscriptionClient(url, config),
  }),
  pipelining: 1,
  keepAliveTimeout: 60000,
  keepAliveMaxTimeout: 60000,
});

export const subscriptionDispatcher=createSubscriptionDispatcher(32);

export const subscriptionEndpoint = 'https://chatgpt.com/backend-api/codex/responses';

export const subscriptionSocketEndpoint = subscriptionEndpoint.replace(/^https:/, 'wss:');

export function openSubscriptionSocket(headers: Record<string, string>, sentHeaders?: (pairs: string[]) => void) {
  return new WebSocket(subscriptionSocketEndpoint, {
    finishRequest(req) {
      sentHeaders?.(req.getRawHeaderNames().flatMap(name => [name, String(req.getHeader(name))]));
      req.end();
    },
    headers,
    followRedirects: false,
    handshakeTimeout: 7000,
    maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false,
  });
}

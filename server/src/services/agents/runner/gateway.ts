import { routeDiagnostics } from '../model-trace.js';
import { refreshGatewayPricing } from '../model-pricing.js';
import Fastify from 'fastify';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../../../config.js';
import { agentDocsApiPath } from '../../agent-docs-mcp.js';
import { dispatchAgentRequest } from '../model-gateway.js';
import { protocolProxyPlugin, modelBridge } from '../index.js';

// A platform tool can wait for a new listener. Only a refused TCP connection
// proves nothing was sent. Never replay an accepted tool, even on a reset.
async function platformTool(req: IncomingMessage, res: ServerResponse, port: number, hostname: string) {
  const until = Date.now() + 15_000;
  req.once('error', () => res.destroy());
  while (!res.destroyed && !req.destroyed) {
    const refused = await new Promise<boolean>((resolve) => {
      const upstream = request(
        {
          hostname,
          port,
          path: req.url,
          method: req.method,
          agent: false,
          headers: {
            authorization: req.headers.authorization,
            accept: req.headers.accept ?? '*/*',
            ...Object.fromEntries(
              ['content-type', 'content-length', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id']
                .filter((key) => req.headers[key])
                .map((key) => [key, req.headers[key]]),
            ),
          },
        },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.on('error', () => res.destroy());
          reply.pipe(res);
          resolve(false);
        },
      );
      upstream.setTimeout(180_000, () => upstream.destroy());
      let connected = false;
      const abort = () => upstream.destroy();
      res.once('close', abort);
      upstream.once('close', () => res.off('close', abort));
      upstream.once('socket', (socket) =>
        socket.once('connect', () => {
          connected = true;
          req.pipe(upstream);
        }),
      );
      upstream.on('error', (error: NodeJS.ErrnoException) => {
        if (!connected && error.code === 'ECONNREFUSED' && Date.now() < until) return resolve(true);
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
        resolve(false);
      });
    });
    if (!refused) return;
    await delay(200);
  }
}

export async function runnerGateway(reportTiming?: (record: import('./protocol.js').RunnerTiming) => void) {
  const platform = config.port;
  const hostname = config.host.includes(':') && config.host !== '::' ? '::1' : '127.0.0.1';
  const app = Fastify({ maxRequestsPerSocket: 1000 });
  app.server.maxConnections = 2048;
  const stopReporting = routeDiagnostics(reportTiming);
  app.addHook('onClose',async()=>stopReporting());
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (
      req.headers.origin ||
      req.headers.forwarded ||
      Object.keys(req.headers).some(
        (name) => name.startsWith('x-forwarded-') || name === 'x-agentmanager-client-ip' || name === 'x-real-ip',
      )
    )
      return reply.code(403).send();
    if (req.method === 'POST' && (path.startsWith('/api/v1/') || path.startsWith('/api/claude-providers/')))
      refreshGatewayPricing();
    // Match the exact model in the runtime binding before reading the body.
    if (req.method === 'POST' && /^\/api\/v1\/models\/[a-zA-Z0-9._+-]+:streamGenerateContent$/.test(path)) {
      reply.hijack();
      const key = req.headers['x-goog-api-key'];
      await dispatchAgentRequest(typeof key === 'string' ? key : '',path.slice('/api/v1/'.length),req.raw,reply.raw);
      return reply;
    }
    if (req.method === 'POST' && (path === '/api/v1/responses' || path === '/api/v1/chat/completions' || path === '/api/v1/messages')) {
      reply.hijack();
      const key = path === '/api/v1/messages' ? req.headers['x-api-key'] : undefined;
      const token = typeof key === 'string' ? key : /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      await dispatchAgentRequest(token, path.slice('/api/v1/'.length), req.raw, reply.raw);
      return reply;
    }
    if (path === agentDocsApiPath || path.startsWith(agentDocsApiPath + '/') || path === '/api/skills/tab') {
      if (!req.headers.authorization?.startsWith('Bearer ad1.') || /[%\\]|\.\./.test(path))
        return reply.code(403).send();
      reply.hijack();
      await platformTool(req.raw, reply.raw, platform, hostname);
      return reply;
    }
  });
  await app.register(protocolProxyPlugin, { prefix: '/api', reportTiming });
  await app.register(modelBridge, { prefix: '/api' });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  config.port = Number(new URL(address).port);
  config.host = '127.0.0.1';
  return app;
}

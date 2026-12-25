import { createServer } from 'node:http';

/** A single, short-lived PKCE redirect for an interactive login on this machine. */
export async function listenForGrokLogin(state: string, port: number, receive: (callback: string) => void, callbackPath = '/callback') {
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Connection', 'close');
    const origin = `http://127.0.0.1:${port}`;
    const raw = req.url ?? '';
    const prefix = `${callbackPath}?`;
    const params = new URLSearchParams(raw.startsWith(prefix) ? raw.slice(prefix.length) : '');
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${port}` || !raw.startsWith(prefix) ||
        params.get('state') !== state || (!params.get('code') && !params.has('error')) || !server.listening) {
      res.writeHead(400).end('登录请求无效，请返回 Agents。');
      return;
    }
    server.close();
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'");
    const message = params.has('error') ? '授权已取消，请返回 Agents。' : '已收到授权，请返回 Agents 选择模型。';
    res.end(`<!doctype html><meta charset="utf-8"><title>Agents</title><p>${message}</p><script>history.replaceState(null,'','/');window.close()</script>`);
    receive(origin + raw);
  });
  server.maxConnections = 8;
  server.setTimeout(5000, socket => socket.destroy());
  const bound = await new Promise<boolean>(resolve => {
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => resolve(true));
  });
  const address = server.address();
  if (!bound || !address || typeof address === 'string') return;
  port = address.port;
  server.unref();
  return { port, close: () => { if (server.listening) server.close(); } };
}

import { stdin, stdout, stderr } from 'node:process';

async function main() {
  let contents = '';
  for await (const chunk of stdin) {
    contents += chunk;
    if (contents.length > 384 * 1024) throw Error('WebSocket request too large');
  }
  const { url, endpoint_id, frames = [], max_messages = 20, timeout_ms = 5000, until_type } = JSON.parse(contents);
  const base = new URL(process.env.AGENT_MANAGER_COLLABORATION_URL);
  const target = new URL(url);
  const local = ['127.0.0.1', '[::1]'].includes(target.hostname);
  const token = process.env.AGENT_MANAGER_COLLABORATION_SESSION;
  if (!token || target.origin !== base.origin || !target.pathname.startsWith('/api/') ||
      !['https:', ...(local ? ['http:'] : [])].includes(target.protocol) ||
      target.username || target.password || target.hash || !/^(GET|WS) \/api\/[A-Za-z0-9_:/.-]+$/.test(endpoint_id)) {
    throw Error('Invalid managed platform connection');
  }
  if (!Array.isArray(frames) || frames.length > 100 ||
      frames.some(frame => !frame || Array.isArray(frame) || typeof frame !== 'object') ||
      !Number.isInteger(max_messages) || max_messages < 1 || max_messages > 500 ||
      !Number.isInteger(timeout_ms) || timeout_ms < 100 || timeout_ms > 60000 ||
      (until_type !== undefined && typeof until_type !== 'string')) throw Error('Invalid WebSocket request');

  await new Promise((resolve, reject) => {
    const socket = new WebSocket(target, { headers: {
      Authorization: 'Bearer ' + token,
      'X-Agent-Docs-Endpoint': endpoint_id,
    } });
    let count = 0;
    let totalBytes = 0;
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => done(Error('WebSocket read timed out. Verify writes by their original request IDs.')), timeout_ms);
    socket.addEventListener('open', () => {
      socket.binaryType = 'arraybuffer';
      for (const frame of frames) socket.send(JSON.stringify(frame));
    });
    socket.addEventListener('message', ({ data }) => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
      totalBytes += Buffer.byteLength(text);
      if (totalBytes > 8 * 1024 * 1024 || text.includes(token)) return done(Error('WebSocket output limit exceeded'));
      let frame;
      try { frame = JSON.parse(text); } catch { frame = { type: 'text', text }; }
      stdout.write(JSON.stringify(frame) + '\n');
      if (++count === max_messages || (until_type && frame?.type === until_type)) done();
    });
    socket.addEventListener('error', () => done(Error('Platform WebSocket connection failed')));
    socket.addEventListener('close', ({ code }) => {
      if (code === 1000 && !frames.length) done();
      else done(Error('Platform WebSocket closed before the requested response'));
    });
  });
}

main().catch(error => {
  stderr.write(String(error.message).split('\n')[0] + '\n');
  process.exitCode = 1;
});

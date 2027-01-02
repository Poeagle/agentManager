import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { onSendHookHandler } from 'fastify';

const gzipReport = promisify(gzip);
export const compressUsageReport: onSendHookHandler = async (request, reply, payload) => {
  if (reply.statusCode !== 200 || typeof payload !== 'string' || Buffer.byteLength(payload) < 16 * 1024) return payload;
  const vary = String(reply.getHeader('vary') ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (!vary.some(value => value === '*' || value.toLowerCase() === 'accept-encoding')) {
    reply.header('Vary', [...vary, 'Accept-Encoding'].join(', '));
  }
  const encodings = new Map((request.headers['accept-encoding'] ?? '').toLowerCase().split(',').map(entry => {
    const [coding, ...parameters] = entry.split(';').map(value => value.trim());
    const weight = parameters.find(value => /^q\s*=/.test(value))?.split('=')[1];
    return [coding, weight === undefined ? 1 : Number(weight)] as const;
  }));
  if (!((encodings.get('gzip') ?? encodings.get('*') ?? 0) > 0)) return payload;
  const compressed = await gzipReport(payload, { level: 3 });
  reply.header('Content-Encoding', 'gzip');
  return compressed;
};

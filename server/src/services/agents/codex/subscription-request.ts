import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';
import { openAgentSecret, sealAgentSecret } from '../management-store.js';

const { version } = createRequire(import.meta.url)('../../../../package.json');
export const subscriptionClient = {
  'user-agent': 'OctoAlly/' + version,
  originator: 'octoally',
};

export const turnStateHeader = 'x-codex-turn-state';
const ttl = 15 * 60_000;

// State is an upstream routing hint, never a login or a substitute for history.
// The gateway only accepts its own envelope for this account and conversation.
export function turnStateScope(key: string, email: string) {
  const purpose = 'model-turn:' + key + ':' + email;
  return {
    read(ticket?: string | string[]) {
      if (typeof ticket !== 'string' || !ticket || ticket.length > 4096) return;
      try {
        if (Buffer.from(ticket, 'base64').toString('base64') !== ticket) return;
        const [expires, state] = JSON.parse(openAgentSecret(ticket, purpose));
        if (expires > Date.now() && typeof state === 'string') return state;
      } catch {
        // Invalid, stale or unrelated hints do not block an inline request.
      }
    },
    issue(state: string | null) {
      if (!state || !/^[\x20-\x7e]{1,2048}$/.test(state)) return;
      const ticket = sealAgentSecret(JSON.stringify([Date.now() + ttl, state]), purpose);
      return ticket.length <= 4096 ? ticket : undefined;
    },
  };
}

export async function subscriptionBody(body: string) {
  if (
    process.env.AGENTMANAGER_CODEX_SUBSCRIPTION_ZSTD === 'true' &&
    typeof zlib.zstdCompress === 'function' &&
    Buffer.byteLength(body) >= 16 * 1024
  ) {
    const compressed = await new Promise<Buffer<ArrayBuffer>>((resolve, reject) =>
      zlib.zstdCompress(body, (error, data) => (error ? reject(error) : resolve(data))),
    );
    if (compressed.length < Buffer.byteLength(body)) return compressed;
  }
  return body;
}

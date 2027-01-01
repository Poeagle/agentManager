import { channel } from 'node:diagnostics_channel';
import type { ModelRequestTiming } from './model-source.js';

// Undici creates the request synchronously during fetch. Its connection can be
// reused later by different calls, so match the request object, never the socket.
export async function sendModelPost(
  url: string,
  init: RequestInit & { headers: Record<string, string> },
  payload: string,
  timing?: ModelRequestTiming,
) {
  timing?.sending({ method: 'POST', url, headers: init.headers, payload });
  const capture = timing?.sentHeaders;
  if (!capture) {
    const response = await fetch(url, init);
    timing?.headers();
    return response;
  }
  const created = channel('undici:request:create');
  const sending = channel('undici:client:sendHeaders');
  let own: object | undefined;
  function identify(event: unknown) {
    const { request } = event as { request?: { method?: string; origin?: string; path?: string } };
    if (request?.method === 'POST' && String(request.origin) + request.path === url) own = request;
  }
  function read(event: unknown) {
    const { request, headers } = event as { request?: object; headers?: string };
    if (!own || request !== own || typeof headers !== 'string') return;
    const pairs: string[] = [];
    for (const line of headers.split('\r\n').slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) pairs.push(line.slice(0, colon), line.slice(colon + 1).trimStart());
    }
    // Undici appends the length after publishing sendHeaders for fixed buffers.
    if (!/^content-length:/im.test(headers) && (typeof init.body === 'string' || Buffer.isBuffer(init.body)))
      pairs.push('content-length', String(Buffer.byteLength(init.body)));
    if (pairs.length) capture?.(pairs);
  }
  created.subscribe(identify);
  sending.subscribe(read);
  try {
    let pending;
    try {
      pending = fetch(url, init);
    } finally {
      created.unsubscribe(identify);
    }
    const response = await pending;
    timing?.headers();
    return response;
  } finally {
    sending.unsubscribe(read);
  }
}

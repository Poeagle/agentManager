import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { requestMetadata, requestPayload } from './customer-request.js';
import type { ModelRequestTiming } from './model-source.js';
import { setImmediate } from 'node:timers/promises';
import { retainedCustomerClient } from './customer-client.js';
import { getDb, mainWrite } from '../../db/index.js';
import { openAgentSecret, sealAgentSecret } from './management-store.js';
import { redactOutput } from './management-cli.js';

export async function customerCalls(key: string, user: string, before: number, limit: number) {
  const db = getDb();
  const owner = db.prepare('SELECT issuer FROM customer_model_keys WHERE id=?').get(key) as
    { issuer: string } | undefined;
  if (!owner) return;
  const rows = db
    .prepare(
      `SELECT c.id,c.started_at,c.ip,c.cache_session,c.client_agent,c.model,c.protocol,c.stream,c.http_status,c.failure_stage,
   CASE WHEN c.status='running' AND c.started_at<? THEN 'unknown' ELSE c.status END status,
   c.admission_ms,c.gateway_ms,c.upstream_headers_ms,c.pool_wait_ms,c.first_event_ms,
   c.duration_ms,c.first_token_ms,c.tokens_per_second,c.input_tokens,c.cached_tokens,c.output_tokens,c.reasoning_tokens,
   EXISTS(SELECT 1 FROM customer_call_content WHERE call_id=c.id) AS has_content
   FROM customer_model_calls c WHERE c.key_id=? AND c.id<? ORDER BY c.id DESC LIMIT ?`,
    )
    .all(Date.now() - 610000, key, before, limit + 1) as {
    id: number;
    stream: number;
    has_content: number;
    client_agent: string | null;
  }[];
  const page = rows.slice(0, limit);
  // NULL means pre-upgrade. Only the issuer can inspect retained snapshots (at most 100 per key).
  const legacy = owner.issuer === user ? page.filter((r) => r.client_agent === null && r.has_content) : [];
  if (legacy.length) {
    for (const [index, row] of legacy.entries()) {
      if (index && index % 8 === 0) await setImmediate();
      const request = callContent(key, row.id, user).data?.request;
      if (typeof request !== 'string') continue;
      row.client_agent = retainedCustomerClient(request) ?? 'unknown';
    }
    mainWrite(db, () => {
      const save = db.prepare(
        'UPDATE customer_model_calls SET client_agent=? WHERE key_id=? AND id=? AND client_agent IS NULL',
      );
      for (const row of legacy) {
        if (row.client_agent !== null) save.run(row.client_agent, key, row.id);
      }
    });
  }
  const calls = page.map((r) => ({
    ...r,
    client_agent: r.client_agent === 'unknown' ? null : r.client_agent,
    stream: !!r.stream,
    has_content: !!r.has_content,
  }));
  return {
    calls,
    can_view_content: owner.issuer === user,
    next_cursor: rows.length > limit ? calls.at(-1)?.id : null,
  };
}

export function callContent(key: string, id: number, user: string) {
  const row = getDb()
    .prepare(
      `SELECT k.issuer,b.sealed FROM customer_call_content b
   JOIN customer_model_keys k ON k.id=b.key_id WHERE b.key_id=? AND b.call_id=?`,
    )
    .get(key, id) as { issuer: string; sealed: string } | undefined;
  if (!row) return { status: 404, error: '调用正文不存在或已清理' };
  if (row.issuer !== user) return { status: 403, error: '仅签发管理员可查看正文' };
  try {
    const content = openAgentSecret(row.sealed, 'customer-call:' + key + ':' + id);
    const json = content.startsWith('deflate:')
      ? inflateRawSync(Buffer.from(content.slice(8), 'base64'), { maxOutputLength: 512 * 1024 * 1024 }).toString()
      : content;
    return { data: JSON.parse(json) };
  } catch {
    return { status: 409, error: '无法读取调用正文' };
  }
}

const maxChars = 65536;
const maxStoredBytes = 512 * 1024 * 1024;
function snapshot(data: unknown) {
  try {
    const value = JSON.stringify(data, (name, item) => {
      if (name === 'image_url') {
        const url = typeof item === 'string' ? item : item?.url;
        if (typeof url === 'string' && url.startsWith('data:image/')) return '[inline image omitted]';
      }
      if (
        /^(authorization|cookie|password|api[_-]?key|secret|token|access_token|refresh_token|encrypted_content|prompt_cache_key)$/i.test(
          name,
        )
      )
        return undefined;
      return typeof item === 'string' ? redactOutput(item.replace(/sk-[\w-]{10,}/g, '[REDACTED]')) : item;
    });
    return value.length > maxChars
      ? { text: value.slice(0, maxChars), truncated: true }
      : { text: value, truncated: false };
  } catch {
    return { text: '', truncated: true };
  }
}

// Responses retain their existing preview limit. Requests use the gateway body limit.
export function captureCustomerCall(
  key: string,
  id: number,
  body: string | Record<string, unknown>,
  received: number,
  origin?: { method: string; url: string; headers: string[] },
) {
  const start = performance.now();
  const request = requestPayload(typeof body === 'string' ? body : JSON.stringify(body));
  const incoming = origin && requestMetadata(origin.method, origin.url, origin.headers);
  let forwarded: (ReturnType<typeof requestMetadata> & { payload: string }) | null = null;
  let gateway: number | null = null;
  let headers: number | null = null;
  let firstEvent: number | null = null;
  // Subtract completed HTTP waits on reauthorization. Round only at the
  // boundaries so the displayed intervals always sum to the recorded TTFT.
  let poolWait: number | null = null;
  let waited = 0;
  let sent = 0;
  let upgrade: 101 | undefined;
  const timing: ModelRequestTiming = {
    poolWait(ms) { poolWait = (poolWait ?? 0) + ms; },
    sending(attempt) {
      // On explicit rejection or WebSocket fallback, retain the final attempt.
      if (attempt) {
        forwarded = {
          ...requestMetadata(attempt.method, attempt.url, Object.entries(attempt.headers).flat()),
          payload: requestPayload(attempt.payload),
        };
      }
      sent = performance.now();
      gateway = Math.round(sent - start - waited);
      headers = null;
      upgrade = undefined;
    },
    sentHeaders(pairs) {
      if (forwarded) forwarded.headers = requestMetadata(forwarded.method, null, pairs).headers;
    },
    headers(status?: 101) {
      upgrade = status;
      const now = performance.now();
      waited += now - sent;
      headers = Math.round(now - start) - gateway!;
    },
  };
  let first: number | undefined, last: number | undefined;
  let tokens: Record<string, number | null> = {};
  let output: ReturnType<typeof snapshot> | undefined;
  let text = '',
    tools = '',
    clipped = false;
  let endState: string | undefined;
  let streamed: boolean | undefined;
  function append(delta: unknown, tool = false) {
    if (typeof delta !== 'string' || !delta) return;
    last = performance.now();
    first ??= last;
    const remaining = maxChars - text.length - tools.length;
    if (delta.length > remaining) clipped = true;
    if (tool) tools += delta.slice(0, remaining);
    else text += delta.slice(0, remaining);
  }
  function observe(event: any) {
    if (!event || typeof event !== 'object') return;
    if (streamed) firstEvent ??= Math.round(performance.now() - start);
    if (event.type === 'error' || event.type === 'response.failed' || event.error) {
      endState = 'failed';
      return;
    }
    if (event.type === 'response.incomplete' || event.status === 'incomplete') endState = 'incomplete';
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta')
      append(event.delta);
    if (event.type === 'response.function_call_arguments.delta') append(event.delta, true);
    if (Array.isArray(event.choices)) {
      for (const choice of event.choices) {
        if (choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter')
          endState = 'incomplete';
        const delta = choice?.delta;
        append(delta?.content);
        append(delta?.refusal);
        if (Array.isArray(delta?.tool_calls))
          for (const call of delta.tool_calls) {
            if (call?.function?.name) append('\n' + call.function.name + ' ', true);
            append(call?.function?.arguments, true);
          }
      }
      if (!streamed) output = snapshot(event.choices.map((c: any) => c?.message));
    }
    const final = event.response ?? event;
    if (Array.isArray(final.output) && (!streamed || final.output.length)) output = snapshot(final.output);
    else if (typeof final.output_text === 'string') output = snapshot(final.output_text);
  }
  function finish(status: string, http: number | null, failureStage: string | null = null) {
    if (upgrade) {
      http = upgrade;
      failureStage = null;
    }
    const elapsed = Math.round(performance.now() - start);
    const n = tokens.output_tokens ?? 0;
    const speed =
      streamed && first !== undefined && last !== undefined && last - first >= 1 && n > 1
        ? Math.round(((n - 1) * 10000) / (last - first)) / 10
        : null;
    const result = output ?? snapshot({ role: 'assistant', content: text, tool_calls: tools || undefined });
    const db = getDb();
    const updated = db
      .prepare(
        `UPDATE customer_model_calls SET status=?,http_status=?,failure_stage=?,duration_ms=?,stream=COALESCE(?,stream),
     admission_ms=?,gateway_ms=?,upstream_headers_ms=?,pool_wait_ms=?,first_event_ms=?,
     first_token_ms=?,tokens_per_second=?,input_tokens=?,cached_tokens=?,output_tokens=?,reasoning_tokens=?
     WHERE key_id=? AND id=?`,
      )
      .run(
        status === 'success' ? (endState ?? status) : status,
        http,
        failureStage,
        elapsed,
        streamed === undefined ? null : Number(streamed),
        Math.round(start - received),
        gateway,
        http === null ? null : headers,
        poolWait == null ? null : Math.round(poolWait),
        firstEvent,
        first === undefined ? null : Math.round(first - start),
        speed,
        tokens.input_tokens ?? null,
        tokens.cached_input_tokens ?? null,
        tokens.output_tokens ?? null,
        tokens.reasoning_output_tokens ?? null,
        key,
        id,
      );
    if (!updated.changes) return;
    const content = JSON.stringify({
      request, incoming, forwarded, response: result.text,
      truncated: result.truncated || (!output && clipped),
    });
    const sealed = sealAgentSecret(
      content.length > maxChars
        ? 'deflate:' + deflateRawSync(content, { level: 1 }).toString('base64')
        : content,
      'customer-call:' + key + ':' + id,
    );
    mainWrite(db, () => {
      db.prepare('INSERT INTO customer_call_content(call_id,key_id,sealed) VALUES(?,?,?)').run(
        id,
        key,
        sealed,
      );
      db.prepare(
        `DELETE FROM customer_call_content WHERE key_id=? AND call_id<=(
       SELECT call_id FROM customer_call_content WHERE key_id=? ORDER BY call_id DESC LIMIT 1 OFFSET 100)`,
      ).run(key, key);
      db.prepare(
        `DELETE FROM customer_call_content WHERE call_id<=(
       SELECT max(call_id) FROM (
         SELECT call_id, row_number() OVER newest AS position, sum(octet_length(sealed)) OVER newest AS bytes
         FROM customer_call_content WINDOW newest AS (ORDER BY call_id DESC)
       ) WHERE position > 1000 OR (position > 1 AND bytes > ?))`,
      ).run(maxStoredBytes);
    });
  }
  return {
    timing,
    observe,
    finish,
    stream: (value: boolean) => {
      streamed = value;
    },
    receipt: (value: typeof tokens) => {
      tokens = value;
    },
  };
}

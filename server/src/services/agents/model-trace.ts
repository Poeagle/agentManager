import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { RunnerTiming } from './runner/protocol.js';
import type { CacheWrites } from './response-usage.js';
import type { ReceiptCost } from './gateway-receipts.js';

// The independent runner has no application logger. Use its existing
// diagnostics channel, including for Freehand's private Unix transport.
let sink: ((record: RunnerTiming) => void) | undefined;
export function routeDiagnostics(report: typeof sink) {
  sink = report;
  return () => { if (sink === report) sink = undefined; };
}
const salt = randomBytes(32);
function digest(value?: string) {
  return value ? createHmac('sha256',salt).update(value).digest('hex').slice(0,20) : undefined;
}

export function traceRoute(res: ServerResponse | undefined, route: {
  agent: string; provider: string; model: unknown; session?: string; affinity?: string;
  reason?: string;
  parent?: string | string[];
  input: string; output: unknown; payload: Record<string, any>;
}, fallback?: (fields: Record<string,unknown>, message:string)=>void) {
  const report = sink;
  if (!report && !fallback) return;
  const body = route.payload;
  const initial = body.instructions ?? body.system ?? body.input ?? body.messages;
  const first = Array.isArray(initial) ? initial[0] : initial;
  const content = first?.content ?? first;
  const prefix = Array.isArray(content) ? content[0]?.text : content?.text ?? content;
  const modelRequestId = typeof route.parent === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(route.parent)
    ? route.parent : randomUUID();
  const fields: Record<string,unknown> = {
    path: !res ? 'direct' : route.input !== route.output ? 'conversion' : 'proxy',
    reason: !res ? undefined : route.input !== route.output ? 'protocol-mismatch' : route.reason ?? 'runtime-authorization',
    modelRequestId, agent: route.agent, providerHash: digest(route.provider),
    model: typeof route.model === 'string' && /^[a-zA-Z0-9._:/+-]{1,160}$/.test(route.model) ? route.model : undefined,
    sessionHash: digest(route.session), cacheHash: digest(route.affinity),
    prefixHash: typeof prefix === 'string' ? digest(prefix.slice(0,2048)) : undefined,
    inputProtocol: route.input, outputProtocol: route.output, converted: route.input !== route.output,
  };
  function finish(status?:number, finished = false, transport?: {
    failurePhase?: string; failureReason?: string;
    overload?: string; overloadRetries?: number;
    connectRetries?: number; retryReason?: string; retryPhase?: string;
  }) {
    if (transport) Object.assign(fields, transport);
    fields.status = status;
    fields.finished = finished;
    if (!res) fields.upstreamStatus = status;
    const message = res ? 'Model gateway route' : 'Native model route';
    try {
      if (report) report({message,fields});
      else fallback?.(fields,message);
    } catch { /* Diagnostics never change delivery. */ }
  }
  res?.once('close', () => finish(res.statusCode, res.writableFinished));
  return {
    finish, modelRequestId,
    response(response: Response) {
      fields.upstreamStatus = response.status;
      const id = response.headers.get('request-id') ?? response.headers.get('x-request-id');
      if (id && /^(?:req[_-][a-zA-Z0-9_-]{6,96}|[a-f\d-]{24,48})$/.test(id)) fields.upstreamRequestId = id;
    },
    usage(tokens:Record<string,number|null>, writes?: CacheWrites|null, estimate?:ReceiptCost) {
      fields.inputTokens = tokens.input_tokens;
      fields.outputTokens = tokens.output_tokens;
      fields.cacheRead = tokens.cached_input_tokens;
      fields.cacheWrite = writes ? writes[0]+writes[1] : undefined;
      fields.estimate = estimate && {amount:estimate.amount,unit:estimate.unit};
    },
  };
}

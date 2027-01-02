import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { CallTrace } from '../../../shared/request-insights.js';

const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);
// Local journal is append-only while the runner is active. Ignore an unfinished final line.
export function readCallTrace(home: string, remote: string): CallTrace | undefined {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(remote)) return;
  let fd: number | undefined;
  try {
    const path = join(home, 'sessions', remote, 'log', 'journal.jsonl');
    if (realpathSync(path) !== join(realpathSync(home), 'sessions', remote, 'log', 'journal.jsonl')) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return;
    const start = Math.max(0, stat.size - 4 * 1024 * 1024),
      buf = Buffer.alloc(stat.size - start);
    const bytes = readSync(fd, buf, 0, buf.length, start);
    const result: CallTrace = { calls: [], events: [], limited: start > 0 || bytes < buf.length };
    // A native step can have several parallel tool_call events. Do not count results,
    // or close the last in-flight step as a zero just because we reached EOF.
    let step: {turn:number; calls:number} | undefined;
    function closeStep() {
      if (step) result.calls[result.calls.length-1].tools ??= step.calls;
      step=undefined;
    }
    let pos = start ? buf.indexOf(10) + 1 : 0;
    for (let end = buf.indexOf(10, pos); end >= 0 && end < bytes; end = buf.indexOf(10, pos)) {
      const line = buf.toString('utf8', pos, Math.min(end, pos + 256 * 1024));
      pos = end + 1;
      if (!/"kind"\s*:\s*"(model_call|transcript_edit|compaction|tool_call|turn_end|user)"/.test(line)) continue;
      let x;
      try {
        x = JSON.parse(line);
      } catch {
        step=undefined;
        result.limited = true;
        continue;
      }
      const at = typeof x?.ts === 'number' ? Math.round(x.ts * 1000) : NaN;
      if (!Number.isSafeInteger(at) || at <= 0 || at > 8640000000000000) continue;
      if (x.kind === 'tool_call') {
        if (step && x.turn===step.turn) step.calls++;
      } else if (x.kind === 'turn_end' || x.kind === 'user') {
        if(x.kind==='user' || step?.turn===x.turn) closeStep();
      } else if (x.kind === 'model_call') {
        closeStep();
        if (Number.isSafeInteger(x.turn) && x.status==='completed' && !x.incomplete)
          step={turn:x.turn,calls:0};
        const model = x.model ?? x.request_model;
        result.calls.push({
          at,
          model: typeof model === 'string' && /^[\w./:@+\-]{1,128}$/.test(model) ? model : undefined,
          ...(typeof x.request_model === 'string' && x.request_model !== model && /^[\w./:@+\-]{1,128}$/.test(x.request_model)
            ? { requestModel: x.request_model } : {}),
          input: count(x.input_tokens),
          read: count(x.cached_tokens),
          output: count(x.output_tokens),
          tools: count(x.tool_calls) ?? undefined,
          ...(typeof x.cost_usd === 'number' && Number.isFinite(x.cost_usd) && x.cost_usd >= 0
            ? { cost: x.cost_usd, unit: 'USD' }
            : {}),
          duration:
            typeof x.latency_s === 'number'
              ? (count(Math.round(x.latency_s * 1000)) ?? undefined)
              : undefined,
          status:
            x.status === 'completed'
              ? 'success'
              : x.status === 'failed'
                ? 'failed'
                : x.status === 'interrupted'
                  ? 'interrupted'
                  : undefined,
        });
      } else if (x.kind === 'transcript_edit' || x.kind === 'compaction')
        result.events.push({ at, kind: x.kind === 'transcript_edit' ? 'edit' : 'compact' });
    }
    if (result.calls.length > 50_000 || result.events.length > 50_000) {
      result.calls = result.calls.slice(-50_000);
      result.events = result.events.slice(-50_000);
      result.limited = true;
    }
    return result;
  } catch {
    return;
  } finally {
    if (fd != null) closeSync(fd);
  }
}

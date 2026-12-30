import type { IncomingHttpHeaders } from 'node:http';

// Client assertions are display hints only. Never use them for access control or billing.
function fromPrompt(text: unknown) {
  if (typeof text !== 'string') return null;
  const start = text.slice(0, 256).trimStart();
  if (/^You are Codex\b/i.test(start)) return 'Codex';
  if (/^You are (?:an AI agent powered by )?DeepSeek Harness\b/i.test(start)) return 'dsh';
  if (/^You are a coding assistant running inside pi\b/i.test(start)) return 'Pi';
  if (/^You are OpenCode\b/i.test(start)) return 'OpenCode';
  if (/^You are Claude Code\b/i.test(start)) return 'Claude Code';
  return null;
}

export function customerClient(body: Record<string, unknown>, headers?: IncomingHttpHeaders) {
  const ua = headers?.['user-agent']?.slice(0, 256) ?? '';
  if (headers?.['x-opencode-session'] || /^opencode[ /]/i.test(ua)) return 'OpenCode';
  if (/^codex(?:_cli_rs|_vscode|-cli)?[ /]/i.test(ua)) return 'Codex';
  if (/^claude-cli[ /]/i.test(ua)) return 'Claude Code';
  if (/^(?:dsh|deepseek-harness)[ /]/i.test(ua)) return 'dsh';
  if (/^pi-coding-agent[ /]/i.test(ua)) return 'Pi';

  const instructions = fromPrompt(body.instructions);
  if (instructions) return instructions;
  const messages = body.input ?? body.messages;
  if (!Array.isArray(messages)) return null;
  for (const item of messages.slice(0, 4)) {
    if (item?.role !== 'system' && item?.role !== 'developer') break;
    const content = item.content;
    const agent = fromPrompt(Array.isArray(content) ? content[0]?.text : content);
    if (agent) return agent;
  }
  return null;
}

export function retainedCustomerClient(request: string) {
  try {
    const body = JSON.parse(request);
    return body && typeof body === 'object' ? customerClient(body) : null;
  } catch {
    // A clipped JSON snapshot can still contain the beginning of the first instruction.
    // Accept only the compact gateway prefix, never a match inside user text or tool output.
    const prefix = request.slice(0, 2048);
    const fields = /^\{(?:"(?:model|stream|store)":(?:"[^"\\]*"|true|false),)*/.exec(prefix);
    if (!fields) return null;
    const first = prefix.slice(fields[0].length);
    if (first.startsWith('"instructions":"')) return fromPrompt(first.slice('"instructions":"'.length));
    const message =
      /^"(?:input|messages)":\[\{(?:"type":"message",)?"role":"(?:developer|system)","content":/.exec(first);
    if (!message) return null;
    const content = first.slice(message[0].length);
    const text = /^(?:\[\{"type":"(?:input_text|text)","text":)?"/.exec(content);
    return text ? fromPrompt(content.slice(text[0].length)) : null;
  }
}

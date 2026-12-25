import {createHash} from 'node:crypto';
import {getDb} from '../../../db/index.js';
import {readAgentManagement} from '../management-store.js';

// Only optional protocol items may be omitted. A provider error must never be
// able to remove messages, attachments, tool calls or tool results.
const optionalItems = ['additional_tools', 'reasoning_text', 'reasoning'] as const;
export type HistoryExtension = typeof optionalItems[number];
const setting = 'codex_history_rejections';
const maxTargets = 256;

export function historyTarget(environmentId: string, provider: string | undefined, model: string) {
  const managed = environmentId.startsWith('provider:') ? environmentId.slice('provider:'.length) : undefined;
  const fields = managed ? readAgentManagement('codex').providers.find(item => item.id === managed)?.fields : undefined;
  const protocol = fields?.protocol === 'chat_completions' || fields?.protocol === 'gemini' ? fields.protocol : 'responses';
  const identity = JSON.stringify([environmentId, managed || provider, fields?.baseUrl, protocol, model]);
  return {key: createHash('sha256').update(identity).digest('hex'), protocol};
}

type Target = ReturnType<typeof historyTarget>;

function readRejections(): Record<string, HistoryExtension[]> {
  const row = getDb().prepare('SELECT value FROM settings WHERE key=?').get(setting) as {value: string} | undefined;
  if (!row) return {};
  try {
    const data = JSON.parse(row.value);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* A damaged hint can be learned again. */ }
  return {};
}

export function omittedHistoryItems(target: Target, portable: boolean): HistoryExtension[] {
  const learned = readRejections()[target.key];
  const omit = new Set(optionalItems.filter(item => Array.isArray(learned) && learned.includes(item)));
  if (portable) {
    omit.add('reasoning_text');
    // The local Chat bridge translates these declarations into the tools array.
    if (target.protocol === 'responses') omit.add('additional_tools');
  }
  return [...omit];
}

function rejectedExtension(error: unknown): HistoryExtension | undefined {
  const native = error as {message?: unknown; type?: unknown; code?: unknown} | null;
  const message = typeof error === 'string' ? error : native?.message;
  if (typeof message !== 'string') return;
  let text = message.slice(0, 4096);
  let invalid = native?.type === 'invalid_request_error' || native?.code === 'invalid_request_error';
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      const body = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
      const detail = body.error ?? body;
      if (typeof detail.message === 'string') text = detail.message;
      invalid ||= detail.type === 'invalid_request_error' || detail.code === 'invalid_request_error';
    } catch { /* Some gateways send a plain validation message. */ }
  }
  if (!invalid && !/input was not sent upstream\b/i.test(text)) return;
  const match = /\bunsupported (?:upstream )?(?:content block|content|input item|item|response item)(?: type)?\s*:?\s*["']?(\w+)\b/i.exec(text);
  return optionalItems.find(item => item === match?.[1]);
}

function storeRejection(target: Target, rejected: HistoryExtension): void {
  const db = getDb();
  db.transaction(() => {
    const entries = readRejections();
    const prior = entries[target.key];
    const items = optionalItems.filter(item => Array.isArray(prior) && prior.includes(item));
    if (items.includes(rejected)) return;
    delete entries[target.key];
    entries[target.key] = [...items, rejected];
    const recent = Object.fromEntries(Object.entries(entries).slice(-maxTargets));
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(setting, JSON.stringify(recent));
  }).immediate();
}

export function rememberHistoryRejection(target: Target, error: unknown): void {
  const rejected = rejectedExtension(error);
  if (!rejected) return;
  try {
    storeRejection(target, rejected);
  } catch {
    // Updating a compatibility hint must never mask the native delivery result.
    console.warn('Could not persist Codex history compatibility');
  }
}

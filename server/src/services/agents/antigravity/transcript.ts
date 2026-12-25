import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from '../../../config.js';
import type { AgentHistoryPage, AgentHistoryQuery, AgentMessage } from '../types.js';

export interface AntigravityOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AntigravityOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string | boolean;
  options?: AntigravityOptionChoice[];
}

type TranscriptRecord =
  | { op: 'meta'; nativeId: string; cwd: string }
  | { op: 'options'; options: AntigravityOption[] }
  | { op: 'message'; message: AgentMessage };

export interface TranscriptState {
  exists: boolean;
  nativeId: string | null;
  cwd: string | null;
  options: AntigravityOption[];
  messages: AgentMessage[];
  generation: string | null;
}

const writes = new Map<string, Promise<void>>();

export function antigravityStateDir() {
  return process.env.AGENTMANAGER_ANTIGRAVITY_STATE || join(dirname(config.dbPath), 'antigravity');
}

export function transcriptPath(nativeId: string) {
  const name = createHash('sha256').update(nativeId).digest('hex');
  return join(antigravityStateDir(), `${name}.jsonl`);
}

async function appendRecord(nativeId: string, record: TranscriptRecord) {
  const path = transcriptPath(nativeId);
  const next = (writes.get(path) ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(record)}\n`);
  });
  const settled = next.catch(() => {});
  writes.set(path, settled);
  await next;
}

export function rememberSession(nativeId: string, cwd: string) {
  return appendRecord(nativeId, { op: 'meta', nativeId, cwd });
}

export function rememberOptions(nativeId: string, options: AntigravityOption[]) {
  return appendRecord(nativeId, { op: 'options', options });
}

export function rememberMessage(nativeId: string, message: AgentMessage) {
  return appendRecord(nativeId, { op: 'message', message });
}

export async function readTranscript(nativeId: string): Promise<TranscriptState> {
  const path = transcriptPath(nativeId);
  let raw = '';
  let generation: string | null = null;
  try {
    const info = await stat(path);
    generation = `${info.mtimeMs}:${info.size}`;
    raw = await readFile(path, 'utf8');
  } catch {
    return { exists: false, nativeId: null, cwd: null, options: [], messages: [], generation: null };
  }
  const byId = new Map<string, AgentMessage>();
  const order: string[] = [];
  let cwd: string | null = null;
  let options: AntigravityOption[] = [];
  let storedId: string | null = null;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let record: TranscriptRecord;
    try { record = JSON.parse(line) as TranscriptRecord; }
    catch { continue; }
    if (record.op === 'meta') {
      storedId = record.nativeId;
      cwd = record.cwd;
    } else if (record.op === 'options' && Array.isArray(record.options)) {
      options = record.options;
    } else if (record.op === 'message' && record.message?.id) {
      if (!byId.has(record.message.id)) order.push(record.message.id);
      byId.set(record.message.id, record.message);
    }
  }
  return {
    exists: true,
    nativeId: storedId,
    cwd,
    options,
    messages: order.map(id => byId.get(id)!).sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0) || order.indexOf(left.id) - order.indexOf(right.id)),
    generation,
  };
}

export async function readHistory(nativeId: string | null, query: AgentHistoryQuery): Promise<AgentHistoryPage> {
  await flushTranscripts();
  if (!nativeId) return { messages: [], has_more: false, reset: false, available: false, generation: null };
  const transcript = await readTranscript(nativeId);
  let messages = transcript.messages;
  if (query.before) {
    const index = messages.findIndex(message => message.id === query.before);
    messages = index >= 0 ? messages.slice(0, index) : messages;
  }
  if (query.after) {
    const index = messages.findIndex(message => message.id === query.after);
    messages = index >= 0 ? messages.slice(index + 1) : [];
  }
  const limit = Math.max(1, Math.min(query.limit ?? 80, 200));
  const has_more = messages.length > limit;
  const page = query.after ? messages.slice(0, limit) : messages.slice(-limit);
  return {
    messages: page,
    has_more,
    reset: false,
    available: transcript.exists,
    generation: transcript.generation,
  };
}

export async function deleteTranscript(nativeId: string) {
  await rm(transcriptPath(nativeId), { force: true });
}

export function flushTranscripts() {
  return Promise.all([...writes.values()]);
}

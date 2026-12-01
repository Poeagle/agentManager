import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { getDb } from '../../db/index.js';
import { tabMemoryLimits, TabMemoryRegexError } from '../tab-conversation-memory.js';

interface Message {
  id: string;
  entry_number: number;
  role: 'user' | 'assistant' | 'notice';
  timestamp: string;
  text: string;
}

const scanLimit = 120;
let activeRegexSearches = 0;

function archiveId(message: Pick<Message, 'id' | 'entry_number'>) {
  return message.entry_number + '-' + createHash('sha256').update(message.id).digest('hex').slice(0, 32);
}

function summary(message: Message) {
  return {
    id: archiveId(message), entry_number: message.entry_number, timestamp: message.timestamp,
    role: message.role === 'user' ? 'user' : 'assistant',
    phase: message.role === 'user' ? null : message.role === 'notice' ? 'commentary' : 'final',
  };
}

function excerpt(text: string, offset: number, length: number) {
  let end = offset + length;
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return { text: text.slice(offset, end), next_offset: end < text.length ? end : null };
}

function messageAt(conversationId: string, id: string) {
  const number = Number(id.split('-', 1)[0]);
  const row = getDb().prepare(`SELECT id,role,created_at AS timestamp,content AS text,? AS entry_number
    FROM platform_ai_messages WHERE conversation_id=? ORDER BY rowid LIMIT 1 OFFSET ?`)
    .get(number, conversationId, number - 1) as Message | undefined;
  return row && archiveId(row) === id ? row : undefined;
}

async function regexOffsets(pattern: string, messages: Message[]): Promise<number[]> {
  try { new RegExp(pattern, 'iu'); }
  catch { throw new TabMemoryRegexError('无效的正则表达式'); }
  if (activeRegexSearches >= 2) throw new TabMemoryRegexError('已有正则查询在执行，请稍后重试');
  activeRegexSearches++;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const pattern = new RegExp(workerData.pattern, 'iu');
        parentPort.postMessage(workerData.texts.map(text => text.search(pattern)));
      `, { eval: true, workerData: { pattern, texts: messages.map(row => row.text) } });
      timer = setTimeout(() => reject(new TabMemoryRegexError('正则查询超时，请缩小范围')), 500);
      worker.once('message', resolve);
      worker.once('error', reject);
    });
  } finally {
    clearTimeout(timer);
    await worker?.terminate();
    activeRegexSearches--;
  }
}

export async function listPlatformConversationHistory(conversationId: string, query: {
  before?: string; q?: string; regex?: string; limit: number; from?: string; to?: string; from_entry?: number; to_entry?: number;
}) {
  const cursor = query.before ? messageAt(conversationId, query.before) : undefined;
  if (query.before && !cursor) return null;
  const end = Math.min(cursor ? cursor.entry_number - 1 : Number.MAX_SAFE_INTEGER, query.to_entry ?? Number.MAX_SAFE_INTEGER);
  const from = query.from ? new Date(query.from).toISOString() : null;
  const to = query.to ? new Date(query.to).toISOString() : null;
  const limit = query.q || query.regex ? scanLimit : query.limit;
  const rows = getDb().prepare(`WITH numbered AS (
      SELECT id,created_at,ROW_NUMBER() OVER (ORDER BY rowid) AS entry_number
      FROM platform_ai_messages WHERE conversation_id=?
    )
    SELECT m.id,m.role,n.entry_number,n.created_at AS timestamp,m.content AS text
    FROM numbered n JOIN platform_ai_messages m ON m.id=n.id
    WHERE n.entry_number BETWEEN ? AND ? AND (? IS NULL OR julianday(n.created_at)>=julianday(?))
      AND (? IS NULL OR julianday(n.created_at)<julianday(?))
    ORDER BY n.entry_number DESC LIMIT ?`)
    .all(conversationId, query.from_entry ?? 1, end, from, from, to, to, limit + 1) as Message[];
  const batch = rows.slice(0, limit);
  const needle = query.q?.toLowerCase();
  const offsets = query.regex ? await regexOffsets(query.regex, batch) : null;
  const matches = [];
  let scanned = 0;
  for (const [index, row] of batch.entries()) {
    scanned++;
    const match = offsets ? offsets[index] : needle ? row.text.toLowerCase().indexOf(needle) : 0;
    if (match < 0) continue;
    const offset = Math.max(0, match - 100);
    matches.push({ ...summary(row), text_offset: offset, ...excerpt(row.text, offset, tabMemoryLimits.preview_chars) });
    if (matches.length === query.limit) break;
  }
  return { messages: matches.reverse(), next_before: scanned && scanned < rows.length ? archiveId(rows[scanned - 1]) : null };
}

export function readPlatformConversationHistory(conversationId: string, id: string, offset: number) {
  const row = messageAt(conversationId, id);
  return row ? { message: summary(row), offset, ...excerpt(row.text, offset, tabMemoryLimits.message_chars) } : null;
}

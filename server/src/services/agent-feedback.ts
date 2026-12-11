import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { broadcastEphemeral } from './event-store.js';

export const AGENT_FEEDBACK_PROMPT = [
  'feedback.record 只记录影响明显且有证据的流程或 Skill 问题。流程可以涉及工作规范、提示词、工具、平台机制或交付门禁。写清实际影响、应调整的入口和复验场景。小偏差、正常迭代、常规项目缺陷和可自行恢复的临时故障留在当前任务中。已在本轮修复并验收的改进无需再建待办。',
  '同一根因和改动点只保留一条，跨任务补证据时按现有 ID 和 revision 更新。整理时推进实际改进、复验和清理。',
  '仅在用户明确要求或用户配置的整理任务中使用 feedback.list 和 feedback.read。每日整理必须处理完前一天的反馈，终态只有处理完成并清理，或确有自身无法排除的外部阻塞并立即报告。详见 agent-docs 的 references/agent-feedback.md。',
].join('\n');

export const agentFeedbackRoot = () => join(dirname(resolve(config.dbPath)), 'agent-feedback');

const maxFileBytes = 8 * 1024;
const deletionPending = -1;
const component = /^[\w-]{1,100}$/;

interface Source {
  userId: string;
  tabId: string | null;
  projectId: string | null;
  nativeId?: string | null;
}

export interface FeedbackEntry {
  title: string;
  category?: 'workflow' | 'skill';
  impact?: string;
  trigger: 'guidance_mismatch' | 'recurring_blocker' | 'verified_workaround';
  task: string;
  reference?: string;
  expected: string;
  observed: string;
  attempts: string;
  outcome: 'resolved' | 'blocked' | 'unverified';
  verification: string;
  improvement: string;
  source_message_id?: string;
}

interface RecordRow {
  seq: number;
  id: string;
  project_id: string | null;
  user_id: string;
  tab_id: string | null;
  native_id: string | null;
  filename: string;
  created_at: string;
}

export interface FeedbackFilters {
  project_id?: string;
  user_id?: string;
  tab_id?: string;
  from?: string;
  to?: string;
  before?: number;
  limit: number;
}

interface ReviewAccess {
  userId: string;
  allUsers: boolean;
  projectIds: Set<string>;
}

function root(create: boolean) {
  const path = agentFeedbackRoot();
  if (create) mkdirSync(path, { mode: 0o700, recursive: true });
  if (!lstatSync(path).isDirectory()) throw new Error('失败经验存储目录无效');
  return path;
}

function storedBody(row: RecordRow): string | undefined {
  try {
    const fd = openSync(join(root(false), row.filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxFileBytes) throw new Error('无效的失败经验文件');
      const buffer = Buffer.alloc(stat.size);
      let bytes = 0;
      while (bytes < buffer.length) {
        const n = readSync(fd, buffer, bytes, buffer.length - bytes, null);
        if (!n) break;
        bytes += n;
      }
      return buffer.subarray(0, bytes).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function writeBody(row: RecordRow, body: string) {
  const path = root(true);
  const temporary = join(path, '.tmp-' + randomUUID());
  try {
    writeFileSync(temporary, body, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, join(path, row.filename));
  } finally {
    rmSync(temporary, { force: true });
  }
}

function markdown(row: RecordRow, entry: FeedbackEntry) {
  const triggers = { guidance_mismatch: '指引偏差', recurring_blocker: '反复受阻', verified_workaround: '绕路后验证成功' };
  const outcomes = { resolved: '已解决', blocked: '受阻', unverified: '待验证' };
  return [
    '# ' + entry.title,
    '> 项目 ID `' + (row.project_id ?? 'none') + '` · 用户 ID `' + row.user_id + '` · agent ID `' + (row.tab_id ?? 'none') + '`',
    '> 记录时间 ' + row.created_at + ' · ' + triggers[entry.trigger],
    ...(entry.source_message_id ? ['> 来源消息 ID `' + entry.source_message_id + '`'] : []),
    ...(entry.category ? ['> 改进范围 ' + (entry.category === 'skill' ? 'Skill' : '流程')] : []),
    ...(entry.impact ? ['', '## 实际影响', '', entry.impact] : []),
    '', '## 任务与依据', '', entry.task, ...(entry.reference ? ['', entry.reference] : []),
    '', '## 预期与实际', '', '**预期**', '', entry.expected, '', '**实际**', '', entry.observed,
    '', '## 尝试与结果', '', entry.attempts, '', '**' + outcomes[entry.outcome] + '**', '', entry.verification,
    '', '## 改进线索', '', entry.improvement, '',
  ].join('\n');
}

function revision(body: string) {
  return createHash('sha256').update(body).digest('hex');
}

function summary(row: RecordRow, body: string) {
  const { seq: _seq, native_id: _nativeId, ...identity } = row;
  const categoryLine = body.split('\n\n', 1)[0].split('\n').find(line => line.startsWith('> 改进范围 '));
  const category = categoryLine === '> 改进范围 Skill' ? 'skill' : categoryLine === '> 改进范围 流程' ? 'workflow' : undefined;
  return { ...identity, ...(category ? { category } : {}), title: body.split('\n', 1)[0].replace(/^# /, ''), revision: revision(body) };
}

const columns = 'seq,id,project_id,user_id,tab_id,native_id,filename,created_at';

function reserve(source: Source, requestId: string, mayCreate: boolean) {
  const db = getDb();
  return db.transaction(() => {
    const tabKey = source.tabId ?? '';
    const projectKey = source.projectId ?? '';
    const existing = db.prepare(`SELECT ${columns} FROM agent_feedback
      WHERE user_id=? AND project_key=? AND tab_key=? AND request_id=?`).get(source.userId, projectKey, tabKey, requestId) as RecordRow | undefined;
    if (existing || !mayCreate) return existing;
    const parts = [source.projectId ?? 'none', source.userId, source.tabId ?? 'none'];
    if (parts.some(part => !component.test(part))) throw new Error('失败经验来源标识无效');
    const createdAt = new Date().toISOString();
    const stamp = createdAt.slice(0, 19).replace(/[-:]/g, '') + 'Z';
    // Platform IDs are normally short. Compact exceptionally long IDs for filesystem name limits.
    const fileParts = parts.join('_').length <= 220 ? parts : parts.map(part => part.length <= 64 ? part
      : part.slice(0, 47) + '-' + createHash('sha256').update(part).digest('hex').slice(0, 16));
    const stem = [...fileParts, stamp].join('_');
    const filenames = new Set((db.prepare('SELECT filename FROM agent_feedback WHERE filename=? OR filename GLOB ?')
      .pluck().all(stem + '.md', stem + '_*.md') as string[]));
    let filename = stem + '.md';
    for (let suffix = 2; filenames.has(filename); suffix++) {
      filename = stem + '_' + String(suffix).padStart(2, '0') + '.md';
    }
    return db.prepare(`INSERT INTO agent_feedback (id,project_id,user_id,tab_id,project_key,tab_key,request_id,filename,created_at,native_id)
      VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING ${columns}`)
      .get(randomUUID(), source.projectId, source.userId, source.tabId, projectKey, tabKey, requestId, filename, createdAt, source.nativeId ?? null) as RecordRow;
  }).immediate();
}

function notifyFeedbackChanged(row: RecordRow) {
  if (row.tab_id) broadcastEphemeral({ type: 'feedback.changed', session_id: row.tab_id,
    project_id: row.project_id ?? undefined, data: { user_id: row.user_id } });
}

export function saveAgentFeedback(source: Source, selector: { requestId: string } | { recordId: string; projectIds: Set<string> },
  entry: FeedbackEntry, baseRevision?: string) {
  if (Object.values(entry).reduce((sum, value) => sum + Buffer.byteLength(value ?? ''), 0) > 7 * 1024) {
    return { error: '失败经验字段合计超过 7 KiB，请保留关键证据', status: 400 } as const;
  }
  const actionable = Boolean(entry.category && entry.impact);
  // Commit the filename reservation before writing so retries reuse it after an interrupted write.
  const row = 'recordId' in selector
    ? getDb().prepare(`SELECT ${columns} FROM agent_feedback WHERE id=? AND user_id=? AND published=1`)
      .get(selector.recordId, source.userId) as RecordRow | undefined
    : reserve(source, selector.requestId, actionable && !baseRevision);
  if (!row && !actionable && !baseRevision) return { error: '填写改进范围和实际影响后再提交', status: 400 } as const;
  if (!row || ('recordId' in selector && row.project_id && !selector.projectIds.has(row.project_id))) {
    return { error: '找不到可更新的反馈', status: 404 } as const;
  }
  const result = getDb().transaction(() => {
    const state = getDb().prepare('SELECT published FROM agent_feedback WHERE id=?').pluck().get(row.id);
    if (state === undefined || state === deletionPending) return { error: '该失败经验已删除', status: 404 } as const;
    const existing = storedBody(row);
    const originalMessage = existing?.split('\n\n', 1)[0].match(/^> 来源消息 ID `([\w-]+)`$/m)?.[1];
    const body = markdown(row, { ...entry, source_message_id: existing === undefined ? entry.source_message_id : originalMessage });
    if (Buffer.byteLength(body) > maxFileBytes) return { error: '反馈正文超过 8 KiB', status: 400 } as const;
    if (!actionable && existing !== body) return { error: '填写改进范围和实际影响后再提交', status: 400 } as const;
    if (existing !== undefined && existing !== body && (!baseRevision || revision(existing) !== baseRevision)) {
      return { error: '失败经验已更新或 request_id 已用于其他记录，请核对原写入回执', status: 409 } as const;
    }
    if (existing === undefined && baseRevision) return { error: '找不到失败经验正文', status: 404 } as const;
    if (existing !== body) writeBody(row, body);
    getDb().prepare('UPDATE agent_feedback SET published=1 WHERE seq=? AND published=0').run(row.seq);
    return { record: summary(row, body), status: 200, changed: existing !== body || state === 0 } as const;
  }).immediate();
  if ('changed' in result && result.changed) notifyFeedbackChanged(row);
  return result;
}

export function listAgentFeedback(access: ReviewAccess, filters: FeedbackFilters) {
  const conditions = ['published=1', '(project_id IS NULL OR project_id IN (SELECT value FROM json_each(?)))'];
  const values: (string | number)[] = [JSON.stringify([...access.projectIds])];
  if (!access.allUsers) {
    conditions.push('user_id=?');
    values.push(access.userId);
  }
  for (const [key, value] of Object.entries({ project_id: filters.project_id, user_id: filters.user_id, tab_id: filters.tab_id })) {
    if (value === undefined) continue;
    conditions.push(key + (value === 'none' && key !== 'user_id' ? ' IS NULL' : '=?'));
    if (value !== 'none' || key === 'user_id') values.push(value);
  }
  if (filters.from) { conditions.push('created_at>=?'); values.push(new Date(filters.from).toISOString()); }
  if (filters.to) { conditions.push('created_at<?'); values.push(new Date(filters.to).toISOString()); }
  if (filters.before) { conditions.push('seq<?'); values.push(filters.before); }
  const rows = getDb().prepare(`SELECT ${columns} FROM agent_feedback WHERE ${conditions.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
    .all(...values, filters.limit + 1) as RecordRow[];
  const page = rows.slice(0, filters.limit);
  const records = page.flatMap(row => {
    const body = storedBody(row);
    return body === undefined ? [] : [summary(row, body)];
  });
  return { records, next_before: rows.length > page.length ? page.at(-1)!.seq : null };
}

export function readAgentFeedback(access: ReviewAccess, id: string) {
  const row = getDb().prepare(`SELECT ${columns} FROM agent_feedback WHERE id=? AND published=1`).get(id) as RecordRow | undefined;
  if (!row || (!access.allUsers && row.user_id !== access.userId) || (row.project_id && !access.projectIds.has(row.project_id))) return;
  const content = storedBody(row);
  if (content !== undefined) return { record: summary(row, content), content };
}

export function conversationFeedback(access: { userId: string; tabId: string; nativeId: string }, id?: string) {
  const matching = 'user_id=? AND tab_id=? AND native_id=? AND published=1';
  const keys = [access.userId, access.tabId, access.nativeId];
  if (id) {
    const row = getDb().prepare(`SELECT ${columns} FROM agent_feedback WHERE ${matching} AND id=?`)
      .get(...keys, id) as RecordRow | undefined;
    const content = row && storedBody(row);
    return row && content !== undefined ? { record: summary(row, content), content } : undefined;
  }
  const rows = getDb().prepare(`SELECT ${columns} FROM agent_feedback WHERE ${matching} ORDER BY seq DESC LIMIT 20`)
    .all(...keys) as RecordRow[];
  return { records: rows.flatMap(row => {
    const body = storedBody(row);
    return body === undefined ? [] : [summary(row, body)];
  }) };
}

type FeedbackDeleteError = { error: string; status: 404 | 409 };
type FeedbackDeleteResult = FeedbackDeleteError | { deleted: true; record_id: string; status: 200 };

export function deleteAgentFeedback(access: ReviewAccess, id: string, baseRevision: string): FeedbackDeleteResult {
  const db = getDb();
  const pending = db.transaction((): { row: RecordRow } | FeedbackDeleteError => {
    const row = db.prepare(`SELECT ${columns},published FROM agent_feedback
      WHERE id=? AND user_id=? AND published IN (1,?)`).get(id, access.userId, deletionPending) as (RecordRow & { published: number }) | undefined;
    if (!row || (row.project_id && !access.projectIds.has(row.project_id))) {
      return { error: '找不到可删除的失败经验', status: 404 } as const;
    }
    const body = storedBody(row);
    if (body !== undefined && revision(body) !== baseRevision) {
      return { error: '失败经验已更新，请核对当前版本后再删除', status: 409 } as const;
    }
    if (body === undefined && row.published !== deletionPending) {
      return { error: '找不到失败经验正文', status: 404 } as const;
    }
    db.prepare('UPDATE agent_feedback SET published=? WHERE id=?').run(deletionPending, id);
    return { row } as const;
  }).immediate();
  if ('error' in pending) return pending;

  // The committed marker blocks updates and keeps interrupted cleanup retryable.
  const result = db.transaction(() => {
    if (db.prepare('SELECT 1 FROM agent_feedback WHERE id=? AND published=?').get(id, deletionPending)) {
      rmSync(join(agentFeedbackRoot(), pending.row.filename), { force: true });
      db.prepare('DELETE FROM agent_feedback WHERE id=?').run(id);
    }
    return { deleted: true, record_id: id, status: 200 } as const;
  }).immediate();
  notifyFeedbackChanged(pending.row);
  return result;
}

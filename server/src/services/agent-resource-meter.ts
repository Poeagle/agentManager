import { getDb } from '../db/index.js';
import { queryTabUsage } from './usage-queries.js';
import { agentForSession } from './agents/index.js';
import { sessionAgentContext } from './agents/session.js';
import { routeDenial } from './feature-permissions.js';
import { getSession, type Session } from './session-manager.js';
import { sessionReadBinding } from './session-identity.js';
import { agentDocsTabAccessible } from './agent-docs.js';
import type { AgentDocsBatch } from './agent-docs-batches.js';

type Usage = Awaited<ReturnType<typeof queryTabUsage>>;
export function canMeasure(user: string) {
  return !routeDenial('GET', '/api/sessions/:id/tab-usage', user, true);
}
export async function resourceMeter(tab: Session) {
  const context = sessionAgentContext(tab);
  const telemetry = agentForSession(tab).telemetry;
  const [usage, sample] = await Promise.all([
    queryTabUsage(tab).catch(() => null),
    (async () => {
      if (!context.nativeId) return null;
      const indexed = await telemetry.indexedGuard?.(context).catch(() => null);
      return indexed ?? telemetry.read(context);
    })().catch(() => null),
  ]);
  const tokens = sample?.usage?.last.total_tokens ?? null;
  const window = sample?.usage?.window ?? null;
  return {
    tab_id: tab.id,
    observed_at: new Date().toISOString(),
    subtree_usage: usage,
    context_tokens: tokens,
    context_window: window,
    remaining_context: window && tokens != null ? Math.max(0, window - tokens) : null,
  };
}

export async function captureBatchMeter(id: string, tab: Session, user: string) {
  if (!canMeasure(user) || tab.created_by_user_id !== user) return;
  const usage = await queryTabUsage(tab).catch(() => null);
  const current = getSession(tab.id);
  if (
    !canMeasure(user) ||
    !current ||
    sessionReadBinding(current) !== sessionReadBinding(tab) ||
    !agentDocsTabAccessible(current)
  )
    return;
  getDb()
    .prepare('UPDATE agent_docs_handoffs SET meter=? WHERE id=?')
    .run(JSON.stringify({ at: Date.now(), usage, agent: tab.agent_id ?? tab.cli_type, project: tab.project_id }), id);
}

type Sample = { at: number; usage: Usage; agent: string; project: string | null };
function interval(start: Sample, end: Sample) {
  const a = start.usage,
    b = end.usage;
  const total_tokens =
    a?.total_tokens != null && b?.total_tokens != null && b.total_tokens >= a.total_tokens
      ? b.total_tokens - a.total_tokens
      : null;
  const costs = (b?.costs ?? []).flatMap((cost) => {
    const base = a?.costs.find((c) => c.unit === cost.unit && c.basis === cost.basis);
    if (base?.amount == null || cost.amount == null || cost.amount < base.amount) return [];
    return [{ ...cost, amount: cost.amount - base.amount, complete: cost.complete && base.complete }];
  });
  return {
    elapsed_ms: Math.max(0, end.at - start.at),
    total_tokens,
    costs,
    complete:
      !!a?.complete &&
      !!b?.complete &&
      total_tokens !== null &&
      costs.length === a.costs.length &&
      costs.length === b.costs.length,
  };
}

// Meter intervals include concurrent subtree activity. Never sum overlapping
// windows as if they were separately billed task receipts.
export async function batchMeter(batch: AgentDocsBatch, user: string, accessible: (id: string) => Session | undefined) {
  if (!canMeasure(user)) return;
  const rows = getDb()
    .prepare(
      `SELECT t.id,t.target_tab_id tab,t.meter start,r.id result,r.meter finish
    FROM agent_docs_handoffs t LEFT JOIN agent_docs_handoffs r ON r.reply_to=t.id AND r.intent='result' AND r.status='stored'
    AND r.target_tab_id=t.source_tab_id AND r.source_tab_id=t.target_tab_id
    WHERE t.batch_id=? AND t.source_tab_id=? AND t.intent='task' AND t.reply_to IS NULL AND t.status<>'rejected' LIMIT 32`,
    )
    .all(batch.id, batch.tab_id) as {
    id: string;
    tab: string;
    start: string | null;
    result: string | null;
    finish: string | null;
  }[];
  const values: Record<string, ReturnType<typeof interval>> = {};
  for (let i = 0; i < rows.length; i += 4)
    await Promise.all(
      rows.slice(i, i + 4).map(async (row) => {
        if (!row.start) return;
        const start: Sample = JSON.parse(row.start);
        const tab = accessible(row.tab);
        if (!tab || tab.project_id !== start.project || tab.created_by_user_id !== user) return;
        const end: Sample | undefined = row.finish
          ? JSON.parse(row.finish)
          : !row.result
            ? { ...start, usage: await queryTabUsage(tab).catch(() => null), at: Date.now() }
            : undefined;
        const current = accessible(row.tab);
        if (end && end.project === start.project && current && sessionReadBinding(current) === sessionReadBinding(tab))
          values[row.id] = interval(start, end);
      }),
    );
  if (!canMeasure(user) || rows.some((row) => values[row.id] && accessible(row.tab)?.created_by_user_id !== user))
    return;
  return values;
}

// Link reviews to confirmed launch settings. The latest setting on a tab may
// belong to a later task, so never fill a missing dispatch receipt from it.
export function recentReviews(source: Session, user: string, accessible: (id: string) => Session | undefined) {
  if (routeDenial('GET', '/api/agent-docs/batches/:id', user, true)) return [];
  const rows = getDb()
    .prepare(
      `SELECT h.batch_id,h.id result_message_id,h.verdict,h.created_at,
      t.target_tab_id tab,t.meter start,h.meter finish,
      json_extract(o.result,'$.applied_execution.model_id') model_id,
      json_extract(o.result,'$.applied_execution.reasoning_effort') reasoning_effort
    FROM agent_docs_handoffs h JOIN agent_docs_handoffs t ON t.id=h.reply_to
    LEFT JOIN agent_docs_operations o ON o.tab_id=t.source_tab_id AND o.request_id=t.request_id
      AND o.batch_id=t.batch_id AND json_extract(o.result,'$.tab_id')=t.target_tab_id
    WHERE h.target_tab_id=? AND t.source_tab_id=h.target_tab_id AND t.target_tab_id=h.source_tab_id
      AND h.intent='result' AND h.status='stored' AND h.verdict IS NOT NULL
    ORDER BY h.rowid DESC LIMIT 12`,
    )
    .all(source.id) as Array<{
    batch_id: string;
    result_message_id: string;
    verdict: string;
    created_at: string;
    tab: string;
    start: string | null;
    finish: string | null;
    model_id: string | null;
    reasoning_effort: string | null;
  }>;
  return rows.flatMap(({ tab, start, finish, ...review }) => {
    const child = accessible(tab);
    if (!child || child.created_by_user_id !== user) return [];
    const a: Sample | null = start && JSON.parse(start);
    const b: Sample | null = finish && JSON.parse(finish);
    if ((a && a.project !== child.project_id) || (b && b.project !== child.project_id)) return [];
    const usage = a && b ? interval(a, b) : null;
    return [
      {
        ...review,
        agent: a?.agent ?? null,
        elapsed_ms: usage?.elapsed_ms ?? null,
        total_tokens: usage?.total_tokens ?? null,
        costs: usage?.costs ?? null,
        complete: usage?.complete ?? false,
      },
    ];
  });
}

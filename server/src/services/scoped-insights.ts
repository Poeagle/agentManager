import { facets } from '../shared/request-insights.js';
import { factId } from './agents/session-fact-values.js';
import type { InsightQuery, InsightReport } from '../shared/request-insights.js';
import { CREDITS_PER_USD } from './session-usage-report.js';
import type { Fact } from './request-insights.js';
import type { AgentContext } from './agents/types.js';
import { agentForSession, dailyLedger, usageEnvironments } from './agents/index.js';
import { observedTraces } from './agent-timeline.js';
import { getDb } from '../db/index.js';
import { statisticsSchemas } from '../db/statistics-database.js';
import { sessionPresenter } from './session-labels.js';
import { readableSessionLevels, userProjectIds } from '../auth.js';
import { sidebarAgents, visibleEngines } from './user-daily-usage.js';
import { nativeBlocks, nativeFact,insightColumns,type InsightReceipt } from './insight-cache.js';
import { reportSource } from './session-statistics.js';
import { lifetimeSourcesSql } from './session-tab-usage.js';
import { tabUsageSourcesSql } from './session-usage-report.js';
import { gatewayEvidence, gatewayIdentity, receiptDigest, unindexedGatewayReceipt } from './agents/gateway-receipts.js';
import { apiUsageHistory } from './agents/api-usage-history.js';
import { keyInventory, upstreamRows } from './agents/api-keys.js';

import type { InsightQuota } from './usage-queries.js';

// Access is constructed from the authenticated request, never from a query field.
export type InsightAccess = { viewer: string; quota?: InsightQuota; context?: AgentContext };
type Gateway = Parameters<typeof gatewayIdentity>[0] & {
  seq: number;
  at: number;
  account: string;
  requests: number;
  model: string;
  estimate: string | null;
  tokens: string;
  project: string | null;
};

function keyWindows() {
  const providers = upstreamRows(),
    inventory = keyInventory();
  const keys: InsightReport['keys'] = [];
  const routes = new Map<string, Array<{ from: number; until: number; id: string }>>();
  for (const members of inventory.all) {
    const { route: id, url } = members.find((m) => m.record.enabled) ?? members[0];
    const upstream = providers.find((p) => p.fields.baseUrl === url)?.name ?? new URL(url).host;
    keys.push({ id, name: inventory.labels.get('provider:' + id) ?? upstream, upstream });
    const ids = members.map((m) => m.route),
      history = apiUsageHistory(ids);
    for (const w of [
      ...history.closed,
      ...ids.map((route) => ({ route, from: history.starts.get(route) ?? 0, until: Infinity })),
    ]) {
      for (const env of usageEnvironments(w.route)) {
        if (!routes.has(env)) routes.set(env, []);
        routes.get(env)!.push({ ...w, id });
      }
    }
  }
  return {
    keys,
    resolve: (env: string, at: number) =>
      routes.get(env)?.find((w) => at >= w.from && at < w.until)?.id ?? '',
  };
}

// Receipt attribution alone does not grant access to a tab or its saved label.
export function insightAgents(facts: Fact[], viewer?: string, known?: Set<string>) {
  const agents: Record<string, string> = Object.create(null);
  const ids = known ? [...known] : [...new Set(facts.map((f) => f.agent).filter(Boolean))];
  if (!viewer || !ids.length) return { agents, accessibleAgents: [] };
  const sessions = getDb()
    .prepare(
      `SELECT id, project_id, created_by_user_id, mode, substr(task,1,160) task
    FROM sessions WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as {
    id: string;
    project_id: string | null;
    created_by_user_id: string | null;
    mode: string;
    task: string;
  }[];
  const allowed = readableSessionLevels(viewer, sessions);
  const present = sessionPresenter(viewer);
  for (const session of sessions) {
    if (allowed.has(session.id)) agents[session.id] = present(session).tab_name;
  }
  return { agents, accessibleAgents: Object.keys(agents) };
}

export function scopedReceipts(q: InsightQuery, { viewer, context, quota }: InsightAccess, cap: number) {
  const db = getDb(),
    global = q.scope === 'platform',
    tab = q.scope === 'tab';
  const inventory = global ? keyWindows() : undefined;
  const keys = inventory?.keys ?? [],
    facts: Fact[] = [];
  const names: InsightReport['names'] = {};
  const engines = visibleEngines(viewer),
    groups = dailyLedger.engineGroups(engines);
  const mapping = new Map<string, string>();
  for (const { id, agent, aliases } of engines)
    for (const env of [id, ...(aliases ?? [])]) mapping.set(agent + '\0' + env, groups.get(id) ?? id);
  const account = (engine: string, env: string) =>
    mapping.get(engine + '\0' + env) ?? (global ? env : undefined);
  const allowedProjects = new Set(userProjectIds(viewer));
  const permitted = (id: string | null | undefined) =>
    id && (global || allowedProjects.has(id) || id === 'virtual:superAgent') ? id : undefined;
  const channels = new Map(sidebarAgents(viewer).map((a) => [a.id, a.name]));
  const params = { owner: viewer, start: q.from, end: q.until, limit: cap + 1 };
  const schemas = statisticsSchemas(db);
  let native: Iterable<InsightReceipt> = [];
  const indexed: [string, Fact, string?][] = [];
  const quotaLookup = !global && quota?.accounts.size ? dailyLedger.quotaLookup(db) : undefined;
  let incomplete = false;
  if (tab) {
    const current = context && reportSource(context);
    if (!current || !context || context.session.id !== q.agent)
      throw Object.assign(new Error('Usage unavailable'), { statusCode: 503 });
    const scope = {
      ...params,
      owner: current.owner,
      project: context.session.project_id ?? null,
      tab: q.agent,
      id: q.agent,
      current: current.key,
    };
    native = db
      .prepare(
        `${q.timeline ? tabUsageSourcesSql : lifetimeSourcesSql(db) + ', tab_sources AS (SELECT source FROM sources)'} ${schemas
          .map(
            (
              s,
            ) => `SELECT r.source,r.request_id id,r.at_ms at,r.tool_calls tools,${insightColumns('price.shape')},n.agent engine,n.environment,n.native_id session,@tab agent,@project project,NULL user
    FROM tab_sources t CROSS JOIN ${s}.statistics_receipts r USING(source) JOIN ${s}.statistics_templates price ON price.id=r.template JOIN ${s}.session_statistics_sources n USING(source)
    WHERE r.at_ms>=@start AND r.at_ms<@end AND r.inherited IS NOT 1`,
          )
          .join(' UNION ALL ')} ORDER BY at DESC LIMIT @limit`,
      )
      .iterate(scope) as Iterable<InsightReceipt>;
    const adapter = agentForSession(context.session);
    const turns = adapter.statistics.settledTurns?.(context);
    if (turns === null) throw Object.assign(new Error('Settlements unavailable'), { statusCode: 503 });
    const settled =
      db.prepare(`SELECT h.source,j.key idx,j.value fact,t.events->>'$.engine' engine
   FROM retained_usage_turns h LEFT JOIN tab_usage_transitions t
     ON t.tab=h.tab AND t.source=h.source AND t.owner IS h.owner AND t.project IS h.project
   CROSS JOIN json_each(h.turns) j
   WHERE h.tab=@tab AND h.project IS @project AND h.owner IS @owner AND h.source<>@current
   UNION ALL SELECT @current,key,value,NULL FROM json_each(@turns) LIMIT @limit`);
    const bySource = new Map<string, Fact[]>();
    let records = 0;
    for (const row of settled.iterate({ ...scope, turns: JSON.stringify(turns ?? []) }) as Iterable<{
      source: string;
      idx: number;
      fact: string;
      engine: string | null;
    }>) {
      if (++records > cap) {
        incomplete = true;
        break;
      }
      const t = JSON.parse(row.fact),
        at = Date.parse(t.item_at);
      if (!Number.isFinite(at)) {
        incomplete = true;
        continue;
      }
      if (!bySource.has(row.source)) bySource.set(row.source, []);
      bySource.get(row.source)!.push({
        id: receiptDigest(row.source, row.idx).slice(0, 24),
        at,
        settled: true,
        engine: row.source === current.key ? adapter.descriptor.id : row.engine ?? undefined,
        turn: t.turn_id ?? undefined,
        project: permitted(scope.project),
        source: q.timeline ? row.source : undefined,
        agent: q.agent,
        session:
          row.source === current.key
            ? (context.nativeId ?? undefined)
            : receiptDigest(row.source, 'session').slice(0, 24),
        key: '',
        requests: t.requests,
        tools: t.tool_calls,
        tokens: t.tokens ?? {},
        cost: t.cost ?? undefined,
      });
    }
    // Reconcile before time filtering. The journal closes a turn after its last
    // request, sometimes in the next hour or day. Never infer a turn from an idle gap.
    const inside = (at: number) => at >= q.from && at < q.until;
    const gateway = new Map<string, Fact[]>();
    if (
      (turns !== undefined || bySource.size) &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get()
    ) {
      const read =
        db.prepare(`SELECT seq,at,account,model,tokens,estimate,telemetry FROM subscription_receipts
        WHERE telemetry IS NOT NULL AND identity IN ('api','attempt') AND json_extract(telemetry,'$.tab')=@tab
        AND json_extract(telemetry,'$.project') IS @project ORDER BY at DESC,seq DESC LIMIT @limit`);
      let scanned = 0;
      for (const r of read.iterate(scope) as Iterable<Gateway>) {
        if (++scanned > cap) {
          incomplete = true;
          break;
        }
        const timing: Fact['timing'] = JSON.parse(r.telemetry!);
        if (!timing?.native || !timing.engine || !timing.turn) continue;
        const source = factId(timing.engine, context.session.agent_environment_id || 'native', timing.native);
        if (source === current.key ? turns === undefined : !bySource.has(source)) continue;
        if (!gateway.has(source)) gateway.set(source, []);
        gateway.get(source)!.push({
          id: 'g' + r.seq,
          at: r.at,
          requests: 1,
          timing,
          tools: timing.tools,
          turn: timing.turn,
          agent: q.agent,
          engine: timing.engine,
          model: r.model,
          effort: timing.effort,
          account: account(dailyLedger.agent, r.account),
          project: permitted(scope.project),
          session: source === current.key ? timing.native : receiptDigest(source, 'session').slice(0, 24),
          source: q.timeline ? source : undefined,
          key: '',
          tokens: JSON.parse(r.tokens),
          cost: r.estimate ? JSON.parse(r.estimate) : undefined,
        });
      }
    }
    const traces = new Map<string, Fact[]>();
    if (!q.timeline && (turns !== undefined || bySource.size)) {
      for (const { source, engine, trace } of observedTraces(q, context, current.key)) {
        if (!trace?.calls.length || trace.calls.some((c) => c.turn)) continue;
        if (source !== current.key && !bySource.has(source)) continue;
        traces.set(
          source,
          trace.calls.map((c, i) => ({
            id: receiptDigest(source, `call:${i}:${c.at}`).slice(0, 24),
            at: c.at,
            requests: 1,
            agent: q.agent,
            engine,
            model: c.model,
            project: permitted(scope.project),
            tools: c.tools,
            timing: { duration: c.duration, status: c.status, retry: c.retry },
            session:
              source === current.key
                ? (context.nativeId ?? undefined)
                : receiptDigest(source, 'session').slice(0, 24),
            key: '',
            tokens: {
              input_tokens: c.input,
              cached_input_tokens: c.read,
              output_tokens: c.output ?? null,
              total_tokens: c.input != null && c.output != null ? c.input + c.output : null,
            },
            cost: c.cost != null && c.unit ? { amount: c.cost, unit: c.unit } : undefined,
          })),
        );
      }
    }
    const filtered = q.multi || facets.some((k) => k !== 'agent' && q[k]);
    for (const source of new Set([...bySource.keys(), ...gateway.keys(), ...traces.keys()])) {
      const rows = (bySource.get(source) ?? []).sort((a, b) => a.at - b.at);
      const calls = (gateway.get(source) ?? []).reverse();
      const journal = traces.get(source) ?? [];
      const identified = new Map<string, Fact[]>();
      for (const r of rows) if (r.turn) identified.set(r.turn, []);
      const legacy: Fact[] = [];
      for (const c of calls) (identified.get(c.turn!) ?? legacy).push(c);
      let g = 0,
        j = 0;
      for (const row of rows) {
        const startG = g,
          startJ = j;
        while (g < legacy.length && legacy[g].at <= row.at) g++;
        while (j < journal.length && journal[j].at <= row.at) j++;
        const verified = row.turn ? identified.get(row.turn)! : legacy.slice(startG, g);
        const detail = verified.length ? verified : journal.slice(startJ, j);
        const visible = detail.filter((c) => inside(c.at));
        if (detail.length) {
          row.engine = detail[0].engine;
          if (detail.every((c) => c.model === detail[0].model)) row.model = detail[0].model;
          if (detail.every((c) => c.account === detail[0].account)) row.account = detail[0].account;
        }
        const complete =
          detail.length === row.requests &&
          (row.tokens.total_tokens == null ||
            detail.reduce((n, c) => n + (c.tokens.total_tokens ?? 0), 0) === row.tokens.total_tokens) &&
          (row.cost == null || detail.every((c) => c.cost));
        if (verified.length && complete && new Set(verified.map((c) => c.turn)).size === 1) {
          // Keep tool counts at the turn boundary; never attribute them to an arbitrary call.
          if (visible.length === detail.length && !filtered && row.tools != null && detail.some(c=>c.tools==null)) {
            const known=detail.reduce((n,c)=>n+(c.tools??0),0);
            const missing=detail.filter(c=>c.tools==null);
            if(row.tools>=known){
              missing[0].turnTools=row.tools-known;
              for(const c of missing.slice(1)) c.turnTools=0;
            }
          }
          facts.push(...visible);
        } else if (!detail.length || q.timeline) {
          if (inside(row.at)) facts.push(row);
        } else if (
          (filtered &&
            facets.some(
              (k) =>
                (q[k] || q.multi?.[k]) &&
                (['context', 'status', 'cacheState'].includes(k) || detail.some((c) =>
                    k === 'provider' ? c.model !== row.model || c.account !== row.account || c.key !== row.key : c[k] !== row[k],
                  )),
            )) ||
          !inside(row.at) ||
          visible.length !== detail.length
        ) {
          facts.push(...visible);
          if (!complete && (visible.length || inside(row.at))) incomplete = true;
        } else {
          // Partial journals can show observed calls. Only the real settlement has
          // the full cost and request count; do not prorate the gap into time bins.
          row.observed = detail;
          if (!row.cost && detail.every((c) => c.cost && c.cost.unit === detail[0].cost?.unit))
            row.cost = { unit: detail[0].cost!.unit, amount: detail.reduce((n, c) => n + c.cost!.amount, 0) };
          facts.push(row);
          for (const c of visible) {
            c.detailOnly = true;
            facts.push(c);
          }
          if (detail.length > row.requests) incomplete = true;
        }
      }
      // Live receipts are durable before the public assistant reply is committed.
      const live = legacy.slice(g);
      for (const c of live.length ? live : journal.slice(j)) if (inside(c.at)) facts.push(c);
      if (facts.length > cap) {
        incomplete = true;
        break;
      }
    }
  } else {
    const projection = nativeBlocks(db, q.from, q.until, cap);
    incomplete ||= projection.partial;
    for (const block of projection.blocks) {
      for (const item of block.rows) {
        const f = item.fact;
        if (f.at < q.from || f.at >= q.until || (!global && f.user !== viewer)) continue;
        append(item);
      }
    }
  }
  function append({ fact, request, match, api }: ReturnType<typeof nativeFact>, source?: string) {
    const env = fact.account!;
    const index = global && fact.engine === dailyLedger.agent;
    const row: Fact = {
      id: fact.id,
      at: fact.at,
      requests: 1,
      tools: fact.tools,
      engine: fact.engine,
      session: fact.session,
      agent: fact.agent,
      turn: fact.turn,
      model: fact.model,
      effort: fact.effort,
      tokens: fact.tokens,
      cost: fact.cost,
      // A current login does not turn historic API charges into subscription usage.
      quotaWeight: fact.engine === dailyLedger.agent && !api ? null : undefined,
      unbound: fact.unbound,
      origin: fact.unbound ? '平台外' : '平台内',
      context: undefined,
      cacheState: undefined,
      status: undefined,
      source: q.timeline ? source : undefined,
      account: index ? env : account(fact.engine!, env),
      project: permitted(fact.project),
      user: global ? fact.user : undefined,
      key: api ? (inventory?.resolve(env, fact.at) ?? '') : '',
    };
    facts.push(row);
    if (index) indexed.push([request, row, match]);
    else if (row.quotaWeight === null && match && quotaLookup) {
      const basis = quota?.accounts.get(env);
      if (basis?.kind === 'subscription' && basis.days.has(dailyLedger.usageDay(row.at, basis.timezone)))
        row.quotaWeight = quotaLookup(env, match, row);
    }
  }
  for (const r of native) {
    append(nativeFact(r), r.source);
    if (facts.length > cap) break;
  }
  if (!tab && db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get()) {
    const rows = db.prepare(`SELECT seq,at,actor,account,requests,model,estimate,tokens,telemetry,${gatewayEvidence},
    (SELECT CASE WHEN count(*)=1 THEN min(id) END FROM projects WHERE path=j.cwd AND j.cwd<>'') project
    FROM subscription_receipts j WHERE ${global ? "identity IN ('api','attempt')" : "identity='api' AND actor=@owner"}
    AND at>=@start AND at<@end AND ${unindexedGatewayReceipt} ORDER BY at DESC LIMIT @limit`);
    for (const r of rows.iterate(params) as Iterable<Gateway>) {
      const identity = gatewayIdentity(r);
      facts.push({
        id: 'g' + r.seq,
        at: r.at,
        requests: r.requests,
        model: r.model,
        ...identity,
        account: account(dailyLedger.agent, r.account === 'provider:native' ? 'native' : r.account),
        project: permitted(identity.timing?.project ?? r.project),
        user: global ? (r.actor ?? undefined) : undefined,
        tokens: JSON.parse(r.tokens),
        cost: r.estimate ? JSON.parse(r.estimate) : undefined,
        key: inventory?.resolve(r.account, r.at) ?? '',
      });
    }
    for (const f of dailyLedger.sharedReceipts(db, { ...params, limit: params.limit - facts.length }, global)) {
      f.account = account(dailyLedger.agent, f.account!);
      f.project = permitted(f.project);
      facts.push(f);
    }
  }
  if (tab) for (const f of facts) f.origin = '平台内';
  if (global) {
    for (const f of dailyLedger.externalReceipts(db, params, indexed, () => {
      incomplete = true;
    })) {
      f.account = account(dailyLedger.agent, f.account!);
      facts.push(f);
    }
  }
  // Match ledger identities before resolving shared display accounts.
  const aliases = new Map<string, string>();
  for (const [, f] of indexed) {
    const id = f.account!;
    if (!aliases.has(id)) aliases.set(id, account(dailyLedger.agent, id)!);
    f.account = aliases.get(id);
  }
  // Use the same reference denomination as the daily label, before summing.
  for (const row of facts) {
    const c = row.cost;
    if (c?.unit === 'credits' && c.amount != null) {
      const b = c.breakdown;
      row.cost = {
        unit: 'USD',
        amount: c.amount / CREDITS_PER_USD,
        breakdown: b && {
          input: b.input / CREDITS_PER_USD,
          cache: b.cache / CREDITS_PER_USD,
          output: b.output / CREDITS_PER_USD,
          reasoning: b.reasoning == null ? null : b.reasoning / CREDITS_PER_USD,
        },
      };
    }
  }
  const partial = facts.length > cap;
  if (partial) {
    facts.sort((a, b) => b.at - a.at);
    facts.length = cap;
  }
  const distinct = { agent: new Set<string>(), project: new Set<string>(), user: new Set<string>() };
  const used = new Set<string>();
  for (const f of facts) {
    if (f.agent) distinct.agent.add(f.agent);
    if (f.project) distinct.project.add(f.project);
    if (f.user) distinct.user.add(f.user);
    if (f.account) used.add(f.account);
  }
  const ids = (field: keyof typeof distinct) => JSON.stringify([...distinct[field]]);
  const labels = (sql: string, field: 'agent' | 'project' | 'user') =>
    Object.fromEntries(
      (db.prepare(sql).all(ids(field)) as { id: string; name: string }[]).map((r) => [r.id, r.name]),
    );
  names.project = {
    ...labels('SELECT id,name FROM projects WHERE id IN (SELECT value FROM json_each(?))', 'project'),
    'virtual:superAgent': 'superAgent',
  };
  const { agents, accessibleAgents } = insightAgents(facts, viewer, distinct.agent);
  names.agent = agents;
  if (global)
    names.user = labels(
      'SELECT id,username name FROM users WHERE id IN (SELECT value FROM json_each(?))',
      'user',
    );
  names.account = Object.fromEntries(engines.filter((e) => used.has(e.id)).map((e) => [e.id, e.name]));
  for (const id of distinct.agent) if (channels.has(id)) names.agent[id] = channels.get(id)!;
  const alias = q.account && groups.get(q.account);
  if ((!global && !tab) || alias)
    for (const f of facts) {
      if (!global && f.agent && !tab && !Object.hasOwn(names.agent, f.agent)) f.agent = undefined;
      if (alias && f.account === alias) f.account = q.account;
    }
  return { keys, names, facts, partial: partial || incomplete, accessibleAgents };
}

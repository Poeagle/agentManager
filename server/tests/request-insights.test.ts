import { it, expect } from 'vitest';
import {
  assignInsightQuota,
  parseInsights,
  summarizeInsights,
  type Fact,
} from '../src/services/request-insights.js';
const query = parseInsights({ from: '1000', until: '61000', interval: 'request' })!;
function row(at: number, t: number): Fact {
  return {
    at,
    id: String(at),
    key: 'key',
    requests: 1,
    session: 'n',
    tokens: { input_tokens: t, cached_input_tokens: 10, total_tokens: t + 10, output_tokens: 10 },
    timing: { engine: 'engine', stream: true, duration: 500, ttft: t, status: 'success', retry: 0 },
    cost: { unit: 'USD', amount: 0.12 },
  };
}
it('keeps elapsed time, half-open dates, weighted ratios, nearest rank tails and concurrent peaks', () => {
  const report = summarizeInsights(
    { ...query, limit: 2 },
    [],
    [row(61000, 100), row(1000, 10), row(1499, 40), row(60000, 150)],
  );
  expect(report.points.map((p) => p.at)).toEqual([1000, 1499, 60000]);
  expect(report.summary).toMatchObject({
    requests: 3,
    hit: 15,
    fresh: 170,
    p50: 40,
    p95: 150,
    peak: 2,
    rpm: 3,
    tpm: 230,
    total: 230,
    successRate: 100,
  });
  expect(report.rows.map((r) => r.at)).toEqual([60000, 1499]);
});
it('combines amounts without guessing old performance or counting unknowns as successes', () => {
  const a = row(1000, 20),
    b = row(2000, 100);
  b.cost!.unit = 'CNY';
  delete a.timing;
  const r = summarizeInsights(
    query,
    [],
    [a, b, { ...b, id: 'c', timing: { ...b.timing!, status: 'failed', http: 429 } }],
  );
  expect(r.summary).toMatchObject({
    mixed: true,
    cost: 0.36,
    perMillion: expect.any(Number),
    timed: 2,
    unknown: 1,
    successRate: 50,
    throttleRate: 50,
  });
  expect(r.points[0].p95).toBeNull();
});
it('bounds queries and rejects undeclared dimensions', () => {
  for (const p of [
    { from: '1', until: '1' },
    { interval: 'year' },
    { page: '-1' },
    { limit: '101' },
    { key: ['a', 'b'] },
    { sql: 'x' },
  ])
    expect(parseInsights(p)).toBeNull();
});

it('compares whole groups before pagination and reports per-metric gaps, not an invented failure', () => {
  const a = { ...row(1000, 20), model: 'fast', tools: 2 },
    b = { ...row(1500, 60), model: 'slow', tools: 3 };
  delete a.timing;
  const params = parseInsights({ group: 'model', limit: 1, from: 1000, until: 61000 });
  expect(params).toBeTruthy();
  const result = summarizeInsights(params!, [], [a, b]);
  expect(result.rows).toHaveLength(1);
  expect(result.summary).toMatchObject({ tools: 5, timed: 1, unknown: 1 });
  expect(result.groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'fast', successRate: null, tools: 2 }),
      expect.objectContaining({ id: 'slow', successRate: 100 }),
    ]),
  );
  expect(parseInsights({ group: 'constructor' })).toBeNull();
});

it('labels turns and sessions with visible activity before paging, not a raw identifier or a made-up turn number', () => {
  const sample = { ...row(1000, 20), turn: 'opaque-turn', agent: 'a', model: 'sample' };
  const facts = [{ ...sample, at: 50000, id: 'later' }, sample, { ...sample, at: 65000, id: 'outside' }];
  for (const group of ['turn', 'session'] as const) {
    const result = summarizeInsights({ ...query, timezone: 'UTC', group, limit: 1 }, [], facts, false, {
      agent: { a: '报表校对' },
    });
    const name = result.groups[0].name;
    expect(name).toContain('00:00:01');
    expect(name).toContain('00:00:50');
    expect(name).toContain('报表校对');
    expect(result.names[group]?.[sample[group]!]).toEqual(name);
  }
});

it('counts model requests independently of receipts and labels alternate turn filters', () => {
  const a = { ...row(1000, 10), requests: 372, tools: 371, model: 'A', turn: 'opaque-a', settled: true };
  delete a.timing;
  const b = { ...row(3000, 12), requests: 2, model: 'B', turn: 'opaque-b' };
  const result = summarizeInsights(
    { ...query, interval: 'turn', timezone: 'UTC', group: 'model', limit: 1 },
    [],
    [b, a],
  );
  expect(result.summary.requests).toBe(374);
  expect(result.groups.find((g) => g.id === 'A')?.requests).toBe(372);
  expect(result.points.map((p) => p.requests)).toEqual([372, 2]);
  const filtered = summarizeInsights(
    { ...query, interval: 'turn', timezone: 'UTC', model: 'A', group: 'turn' },
    [],
    [b, a],
  );
  expect(filtered.names.turn?.['opaque-b']).toBeUndefined();
  const alternate = summarizeInsights(
    { ...query, interval: 'turn', timezone: 'UTC', turn: 'opaque-a' },
    [],
    [b, a],
  );
  expect(alternate.names.turn?.['opaque-b']).toContain('00:00:03');
  expect(filtered.groups).toHaveLength(1);
});

it('weights model cost by request count and suppresses incomplete averages', () => {
  const a = { ...row(1000, 20), requests: 3, model: 'a' };
  const b = { ...row(2000, 60), model: 'a' };
  const q = { ...query, interval: 'hour' as const, group: 'model' as const };
  const r = summarizeInsights(q, [], [a, b]);
  expect(r.groups?.[0]).toMatchObject({ costPerRequest: 0.06, perMillion: 2400, hit: 25 });
  expect(r.points[0].costPerRequest).toBeCloseTo(0.06);
  delete b.cost;
  expect(summarizeInsights(q, [], [a, b]).summary).toMatchObject({ costPerRequest: null, perMillion: null });
});

it('keeps currency subtotals and correct denominators in mixed points and groups before paging', () => {
  const a = { ...row(1000, 10), model: 'A' };
  const b = {
    ...row(2000, 90),
    model: 'A',
    cost: { unit: 'CNY', amount: 1, breakdown: { input: 0.5, cache: 0.25, output: 0.25, reasoning: null } },
  };
  const r = summarizeInsights({ ...query, interval: 'hour', group: 'model', limit: 1 }, [], [a, b, b]);
  for (const item of [r.summary, r.groups[0], r.points[0]]) {
    expect(item.cost).toBeCloseTo(2.12);
    expect(item.costByUnit).toMatchObject([
      { unit: 'CNY', cost: 2, costPerRequest: 1, perMillion: 10000, cacheCost: 0.5 },
      { unit: 'USD', cost: 0.12, costPerRequest: 0.12, perMillion: 6000 },
    ]);
  }
  expect(r.rows[0].costByUnit).toBeUndefined();
});

it('intersects dimensions, unions selected IDs literally and sums raw amounts before rounding', () => {
  const q = parseInsights({
    scope: 'mine',
    from: 1000,
    until: 61000,
    multi: JSON.stringify({ model: ['a,b', 'b'], project: ['one', 'two'] }),
  });
  expect(q).toBeTruthy();
  const facts = ['a,b', 'b', 'c', 'b'].map((model, i) => ({
    ...row(1100 + i, 50),
    model,
    project: i === 3 ? 'other' : 'one',
    cost: i ? { amount: 35.61, unit: 'USD' } : { amount: 3.27, unit: 'CNY' },
  }));
  const r = summarizeInsights(q!, [], facts);
  expect(r.summary.requests).toBe(2);
  expect(r.summary.cost).toBeCloseTo(38.88);
  for (const multi of ['null', '[]', '{"user":[]}', '{"__proto__":["a"]}', '{"key":["k"]}', '{"model":[1]}'])
    expect(parseInsights({ scope: 'mine', multi })).toBeNull();
  expect(parseInsights({ scope: 'tab', agent: 'one', multi: '{"agent":["two"]}' })).toBeNull();
});
it('keeps simultaneous requests distinct on the ordinal axis', () => {
  expect(
    summarizeInsights(query, [], [row(1000, 20), { ...row(1000, 30), id: 'two' }]).points.map((p) => p.input),
  ).toEqual([20, 30]);
});

it('never presents a settlement as one request, or merges equal turn IDs across agents', () => {
  const facts = [
    { ...row(1000, 10), settled: true, requests: 140 },
    ...['one', 'one', 'two'].map((agent, i) => ({ ...row(2000 + i, 20), agent, turn: 'local-1' })),
    row(4000, 20),
  ];
  const calls = summarizeInsights(query, [], facts);
  expect(calls.points.map((p) => p.requests)).toEqual([1, 1, 1, 1]);
  expect(calls).toMatchObject({ count: 4, omittedRequests: 140, partial: true });
  const turns = summarizeInsights({ ...query, interval: 'turn' }, [], facts);
  expect(turns.points.map((p) => p.requests)).toEqual([140, 2, 1]);
  expect(turns).toMatchObject({ count: 3, omittedRequests: 1, partial: true, summary: { requests: 144 } });
  expect(turns.rows.map((r) => r.requests)).toEqual([1, 2, 140]);
});

it('keeps the same billing range and facets when historical requests have no turn association', () => {
  const facts = [
    ...Array.from({ length: 272 }, (_, i) => row(1000 + i, 100)),
    ...Array.from({ length: 79 }, (_, i) => ({ ...row(5000 + i, 200), turn: 'known' })),
    row(61000, 10),
  ];
  for (const interval of ['request', 'turn', 'minute', 'hour', 'day'] as const) {
    const result = summarizeInsights({ ...query, interval, group: 'session' }, [], facts);
    expect(result.summary).toMatchObject({ requests: 351, priced: 351, input: 43000 });
    expect(result.groups[0].requests).toBe(351);
    expect(result.summary.cost).toBeCloseTo(42.12);
    if (interval === 'turn') {
      expect(result.count).toBe(1);
      expect(result.points[0].requests).toBe(79);
      expect(result.unplaced).toMatchObject({ requests: 272, priced: 272 });
    }
  }
});

it('links each plotted bucket to its exact project distribution, including simultaneous calls', () => {
  const data = [
    { ...row(1000, 100), project: 'alpha' },
    { ...row(1000, 200), id: 'b', project: 'beta' },
    { ...row(62000, 300), project: 'beta' },
  ];
  const q = { ...query, until: 120000, group: 'project' as const };
  const minutes = summarizeInsights({ ...q, interval: 'minute' }, [], data);
  expect(minutes.points.map((p) => p.groups?.map((g) => [g.id, g.input]))).toEqual([
    [
      ['alpha', 100],
      ['beta', 200],
    ],
    [['beta', 300]],
  ]);
  const calls = summarizeInsights({ ...q, interval: 'request' }, [], data);
  expect(calls.points.map((p) => p.groups?.[0].input)).toEqual([100, 200, 300]);
});

it('keeps both boundaries, peaks and exact detail pages across dense time ranges', () => {
  const data = Array.from({ length: 12000 }, (_, i) => ({
    ...row(1000 + i, i === 3000 ? 900000 : 100),
    turn: 't' + i,
    project: 'p',
  }));
  for (const interval of ['request', 'turn'] as const) {
    const q = { ...query, interval, group: 'project' as const };
    const exact = summarizeInsights(q, [], data.slice(0, 3748));
    expect(exact.points).toHaveLength(3748);
    expect(exact.limited).toBe(false);
    const dense = summarizeInsights({ ...q, limit: 1, page: 12000 }, [], data);
    expect(dense.points[0].at).toBe(1000);
    expect(dense.points.at(-1)?.at).toBe(12999);
    expect(dense.points.find((p) => p.at === 4000)?.groups?.[0].input).toBe(900000);
    expect(dense.limited).toBe(true);
    expect(dense.points.length).toBeLessThanOrEqual(5000);
    expect(dense.summary.requests).toBe(12000);
    expect(dense.rows[0].at).toBe(1000);
    const zoom = summarizeInsights({ ...q, from: 3900, until: 4100 }, [], data);
    expect(zoom.limited).toBe(false);
    expect(zoom.points).toHaveLength(200);
  }
});

it('limits candidates by the other filters without blocking additional selections in the same dimension', () => {
  const facts = ['a', 'b', 'c', 'd'].map((model, i) => ({
    ...row(1000 + i, 10),
    model,
    account: i === 3 ? 'other' : 'only',
    project: 'p' + i,
    key: 'k' + i,
  }));
  const keys = facts.map((f) => ({ id: f.key, name: f.key, upstream: 'u' }));
  const q = { ...query, scope: 'platform' as const, account: 'only', multi: { model: ['a', 'b'] } };
  const r = summarizeInsights(q, keys, facts);
  expect(r.options.model).toEqual(['a', 'b', 'c']);
  expect(r.options.project).toEqual(['p0', 'p1']);
  expect(r.keys.map((k) => k.id)).toEqual(['k0', 'k1']);
  expect(r.summary.requests).toBe(2);
});

it('uses the full account period before filters and distinguishes partial, missing and inapplicable weekly quota', () => {
  const facts = [
    { ...row(1000, 20), account: 'a', model: 'one' },
    { ...row(2000, 20), account: 'a', model: 'two' },
    { ...row(3000, 20), account: 'a', model: 'two' },
    { ...row(4000, 20), account: 'api', model: 'other' },
  ];
  assignInsightQuota(facts, {
    revision: 1,
    priceVersion: 'fixture',
    accounts: new Map([['a', { through: 2500, timezone:'UTC', kind:'provider', days:new Map([['1970-01-01',{amount:1.2,points:5}]]) }]]),
  });
  const report = summarizeInsights({ ...query, group: 'model' }, [], facts);
  expect(report.summary).toMatchObject({ weeklyQuota: 1, weeklyQuotaPartial: true });
  expect(report.points.map((p) => p.weeklyQuota)).toEqual([0.5, 0.5, null, undefined]);
  expect(report.groups.find((g) => g.id === 'two')).toMatchObject({
    weeklyQuota: 0.5,
    weeklyQuotaPartial: true,
  });
  const filtered = summarizeInsights({ ...query, model: 'one', interval: 'minute' }, [], facts);
  expect(filtered.summary.weeklyQuota).toBe(0.5);
  expect(filtered.rows[0].weeklyQuota).toBe(0.5);
  expect(filtered.summary.weeklyQuotaPartial).toBeUndefined();
  const multi = summarizeInsights(query, [], [facts[0], { ...facts[1], account: 'b' }]);
  expect(multi.summary).toMatchObject({ weeklyQuota: null, weeklyQuotaMixed: true });
});

it('bundles exact independent rankings for a period including omitted calls and sampled requests', () => {
  const facts = Array.from({ length: 5100 }, (_, i) => ({
    ...row(1000 + i, 30),
    agent: 't' + (i % 5),
    user: 'u' + (i % 3),
    model: 'm' + (i % 2),
    session: 's' + (i % 7),
  }));
  const params = parseInsights({
    scope: 'platform',
    from: 1000,
    until: 61000,
    interval: 'request',
    breakdowns: '1',
  });
  expect(params).toBeTruthy();
  const result = summarizeInsights(params!, [], facts);
  expect(result.limited).toBe(true);
  for (const group of ['user', 'agent', 'model', 'session'] as const) {
    const single = summarizeInsights({ ...query, scope: 'platform', group }, [], facts);
    expect(result.breakdowns?.[group]?.groups).toEqual(single.groups);
  }
  expect(parseInsights({ breakdowns: '2' })).toBeNull();
});

it('preserves aggregate denominators, request pages, duplicate timestamps and incomplete evidence in grouped reports', () => {
  const facts: Fact[] = Array.from({ length: 240 }, (_, i) => ({
    ...row(1000 + Math.floor(i / 2), 10 + i),
    id: String(i),
    timing: undefined,
    account: 'one',
    weeklyQuota: i % 7 === 0 ? null : 0.125,
    project: i < 180 ? 'p' : 'q',
    user: 'viewer',
    engine: 'engine',
    cost: { unit: 'USD', amount: 0.125 },
    tools: i % 3 === 0 ? 1 : undefined,
  }));
  facts.push({ ...row(3400, 2), settled: true, requests: 3 });
  const base = { ...query, scope: 'platform' as const, limit: 90, page: 2 };
  const bundled = summarizeInsights({ ...base, interval: 'day', breakdowns: true }, [], facts);
  const calls = summarizeInsights(base, [], facts);
  const projection = bundled.requestSeries!;
  expect(projection).toMatchObject({
    rows: calls.rows,
    count: calls.count,
    page: calls.page,
    partial: calls.partial,
    unplaced: calls.unplaced,
    omittedRequests: calls.omittedRequests,
    limited: calls.limited,
  });
  expect(projection.points).toEqual(calls.points);
  for (const group of ['user', 'agent', 'project', 'session', 'account'] as const) {
    const one = summarizeInsights({ ...base, interval: 'day', group }, [], facts);
    if (!one.options[group]?.length) continue;
    expect(bundled.breakdowns?.[group]?.groups).toEqual(one.groups);
    expect(projection.ids[group]).toHaveLength(calls.points.length);
  }
  expect(parseInsights({ breakdowns: '1', group: 'user' })).toBeNull();
  expect(parseInsights({ breakdowns: '1', scope: 'tab', agent: 'tab', timeline: '1' })).toBeNull();
});

it('returns flat provider/model pairs, with unselected siblings for non-adjacent row picks',()=>{
  const facts=['a','b'].flatMap((account,i)=>['X','Y'].map((model,j)=>({
    ...row(1000+i*100+j,10),account,model,project:'p'+j,engine:'codex',user:'u'
  })));
  const pair=(a:string,m:string)=>JSON.stringify([a,m]);
  const params={scope:'platform',from:'0',until:'5000',breakdowns:'1',interactive:'1'};
  const q=parseInsights({...params,multi:JSON.stringify({provider:[pair('a','X'),pair('b','Y')]})});
  expect(q).not.toBeNull();
  const report=summarizeInsights(q!,[],facts,false,{account:{a:'Alpha',b:'Beta'}});
  expect(report.summary.requests).toBe(2);
  expect(report.breakdowns?.provider?.groups.map(g=>g.name).sort()).toEqual(['Alpha · X','Beta · Y']);
  expect(report.choices?.provider?.map(g=>g.id).sort()).toEqual(facts.map(f=>pair(f.account,f.model)).sort());
  expect(report.breakdowns?.session).toBeUndefined();
  const single=summarizeInsights(parseInsights({...params,user:'u',project:'p0',provider:pair('a','X')})!,[],facts);
  expect(single.summary.requests).toBe(1);
  expect(single.choices?.provider).toHaveLength(2);
  expect(single.choices?.project).toHaveLength(1);
  expect(parseInsights({...params,interactive:'2'})).toBeNull();
});

it('ranks accounts and models independently and intersects their choices', () => {
  const facts = [['a','X'],['a','Y'],['b','X'],['c','Z']].map(([account,model],i)=>({
    ...row(1000+i,10),account,model,engine:'freehand',
  }));
  const params={scope:'platform',from:'0',until:'5000',breakdowns:'1',interactive:'1'};
  const full=summarizeInsights(parseInsights(params)!,[],facts);
  expect(full.breakdowns?.account?.groups.find(g=>g.id==='a')?.requests).toBe(2);
  expect(full.breakdowns?.model?.groups.find(g=>g.id==='X')?.requests).toBe(2);
  const filtered=summarizeInsights(parseInsights({...params,account:'a',model:'X'})!,[],facts);
  expect(filtered.summary.requests).toBe(1);
  expect(filtered.choices?.account?.map(g=>g.id).sort()).toEqual(['a','b']);
  expect(filtered.choices?.model?.map(g=>g.id).sort()).toEqual(['X','Y']);
});

it('distinguishes missing gateway engine evidence from an identified engine without dropping cost', () => {
  const legacy = { ...row(1300, 20), timing: undefined };
  const report = summarizeInsights({ ...query, group: 'engine' }, [], [legacy, { ...row(1400, 30), engine: 'freehand' }]);
  expect(report.groups.find(g => !g.id)).toMatchObject({ name: '未记录 Agent', requests: 1, cost: 0.12 });
  expect(report.summary.cost).toBe(0.24);
});

it('keeps daily allocations stable across filters and rejects an overdrawn day without capping valid resets',()=>{
  const day=86400000;
  const facts:Fact[]=[0,0,1,1,2,2,3].map((n,i)=>({...row(1000+day*n+i,10),account:'a',model:String(i)}));
  const days=new Map([['1970-01-01',{amount:0.24,points:4}],['1970-01-02',{amount:0.12,points:8}],
    ['1970-01-03',{amount:0.24,points:120}]]);
  const basis={through:5*day,amount:0.60,points:132,days,timezone:'UTC',kind:'provider'} as const;
  assignInsightQuota(facts,{revision:1,priceVersion:'fixture',accounts:new Map([['a',basis]])});
  expect(facts.map(f=>f.weeklyQuota)).toEqual([2,2,null,null,60,60,null]);
  const r=summarizeInsights({...query,until:5*day,model:'0'},[],facts);
  expect(r.summary.weeklyQuota).toBe(2);
});

it('never puts a whole-turn tool count in a request or partial time slice',()=>{
 const records=[{...row(1000,15),turn:'x',turnTools:3,model:'m'},
   {...row(2000,25),turn:'x',turnTools:0,model:'m'}];
 const report=summarizeInsights({...query,group:'model'},[],records,false);
 expect(report.summary.tools).toBe(3);
 expect(report.points[0].tools).toBeNull();
 expect(report.points[0].groups?.[0].tools).toBeNull();
});

it('keeps missing-engine groups selectable without fabricating an engine or changing costs',async()=>{
  const {gatewayIdentity}=await import('../src/services/agents/gateway-receipts.js');
  const base={telemetry:null,actor:'owner',cwd:'/project',customer:0,bridge:0};
  const facts=[base,{...base,telemetry:JSON.stringify({origin:'平台内',tab:'t'})},
    {...base,actor:null,customer:1},{...base,actor:null,cwd:'上游探测'},{...base,bridge:1}]
    .map((receipt,i)=>({...row(1300+i,20),...gatewayIdentity(receipt)}));
  const report=summarizeInsights({...query,group:'engine'},[],facts);
  expect(report.groups.map(g=>g.id).sort()).toEqual(['历史未记录','归因异常','外部 API','系统探测','claude'].sort());
  expect(report.summary).toMatchObject({requests:5,cost:0.60});
  const bad=summarizeInsights({...query,engine:'归因异常',origin:'平台内'},[],facts);
  expect(bad.rows).toMatchObject([{engineReason:'归因异常',origin:'平台内',cost:0.12}]);
  expect(bad.rows[0].engine).toBeUndefined();
  expect(bad.options.engine.sort()).toEqual(['归因异常','历史未记录','claude'].sort());
});

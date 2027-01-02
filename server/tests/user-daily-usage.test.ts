import {splitStatistics,statisticsSchema,statisticsSchemas} from '../src/db/statistics-database.js';
import {refreshDailyStatistics} from '../src/db/statistics-daily.js';
import {readTabUsage} from '../src/services/session-tab-usage.js';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFile, symlink, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, setProjectToolAccess } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { authRoutes } from '../src/routes/auth.js';
import { streamRoutes } from '../src/routes/stream.js';
import { factId } from '../src/services/agents/session-fact-values.js';
import { updateAgentManagement } from '../src/services/agents/management-store.js';
import { sessionAgentContext } from '../src/services/agents/session.js';
import { broadcastEphemeral } from '../src/services/event-store.js';
import { getSession } from '../src/services/session-manager.js';
import { collectSessionStatisticsInventory, recordSessionBinding, stopSessionStatistics, updateSessionFacts } from '../src/services/session-statistics.js';
import { nativeItemId } from '../src/services/agents/session-fact-values.js';
import { dailyUsageRecipients, readDailyUserUsage } from '../src/services/user-daily-usage.js';
import { initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import * as usageReports from '../src/services/agents/codex/usage-reports.js';
import { createTestDatabase } from './helpers/database.js';

let fixture: ReturnType<typeof createTestDatabase>;
let owner: string;
let other: string;

beforeEach(() => {
  fixture = createTestDatabase();
  vi.stubEnv('CODEX_HOME', join(fixture.dir, 'codex-home'));
  owner = createUser({username:'daily-owner', password:'test-password'}).id;
  other = createUser({username:'daily-other', password:'test-password', role:'admin'}).id;
});
afterEach(async () => {
  await stopSessionStatistics();
  vi.unstubAllEnvs();
  fixture.cleanup();
});

function tab(id: string, native: string, user: string, agent = 'codex', project = 'one', environment = 'native') {
  const db = getDb();
  db.prepare('INSERT OR IGNORE INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)')
    .run(project, project, join(fixture.dir, project), user);
  db.prepare(`INSERT INTO sessions(id,task,project_id,created_by_user_id,cli_type,native_session_id,agent_environment_id,status,mode)
    VALUES(?,?,?,?,?,?,?,'completed','session')`).run(id, id, project, user, agent, native, environment);
  return getSession(id)!;
}

function source(agent: string, native: string, environment = 'native') {
  const key = factId(agent, environment, native);
  getDb().prepare("INSERT INTO session_statistics_sources VALUES(?,?,?,?,100,'file',0,0,'','','',0,1,1,'null','{}','{}')")
    .run(key, agent, native, environment);
  return key;
}

function receipt(key: string, at: string, id: string, options: {inherited?:boolean; missingCache?:boolean; cost?:object; amount?:number; model?:string} = {}) {
  const tokens = options.amount ?? 50;
  const fact = {id,at,inherited:options.inherited,dimensions:{model:options.model},tokens:{
    input_tokens:tokens,cached_input_tokens:options.missingCache?null:tokens / 2,output_tokens:10,reasoning_output_tokens:2,total_tokens:tokens + 10,
  },cost:options.cost ?? {unit:'USD',basis:'public_usd_reference',amount:1,complete:true,
    breakdown:{input:0.4,cache:0.3,output:0.3,reasoning:0.05}}};
  getDb().prepare(`INSERT INTO ${statisticsSchema(getDb(),key)}.session_statistics_requests VALUES(?,?,'generation',0,NULL,2,?)`).run(key, id, JSON.stringify(fact));
}

it.each(['codex','claude'])('aggregates %s boundary details by receipt without counting reasoning twice', async agent=>{
  const session=tab('boundary','first',other,agent);
  const {nativeBoundaryUsage}=await import('../src/services/conversation-boundary-usage.js');
  const {agentContext}=await import('../src/services/agents/index.js');
  const key=source(agent,'first');
  const read=async()=>(await nativeBoundaryUsage(agentContext(session),[Number.MAX_SAFE_INTEGER]))?.get(Number.MAX_SAFE_INTEGER);
  receipt(key,'2026-11-01T14:15:00Z','first');
  receipt(key,'2026-11-01T14:16:00Z','second',{amount:150});
  receipt(key,'2026-11-01T14:17:00Z','fork',{inherited:true});
  expect(await read()).toMatchObject({requests:2,tool_calls:4,total_tokens:220,
    tokens:{input_tokens:200,cached_input_tokens:100,output_tokens:20,reasoning_output_tokens:4,total_tokens:220},
    costs:[{unit:'USD',amount:2,breakdown:{input:0.8,cache:0.6,output:0.6,reasoning:0.1}}]});
  receipt(key,'2026-11-01T14:18:00Z','no-parts',{cost:{unit:'USD',basis:'public_usd_reference',amount:1,complete:true}});
  receipt(key,'2026-11-01T14:19:00Z','other-unit',{cost:{unit:'CNY',amount:4,complete:true}});
  const mixed=await read();
  expect(mixed?.costs).toEqual(expect.arrayContaining([expect.objectContaining({unit:'USD',amount:3}),expect.objectContaining({unit:'CNY',amount:4})]));
  expect(mixed?.costs.find(cost=>cost.unit==='USD')?.breakdown).toBeUndefined();
  receipt(key,'2026-11-01T14:20:00Z','unknown-hit',{missingCache:true});
  expect(await read()).toMatchObject({complete:false,tokens:{input_tokens:350,cached_input_tokens:null}});

});

it.each([{unit:'credits',amount:50},{unit:'USD',basis:'public_usd_reference',amount:2}])(
 'scopes a boundary to retained receipts and allocates weekly quota to its eligible $unit cost',async price=>{
  const session=tab('past','first',other);
  const {retainTabUsage}=await import('../src/services/session-tab-usage.js');
  const {archivedBoundaryUsage}=await import('../src/services/conversation-boundary-usage.js');
  const {agentContext}=await import('../src/services/agents/index.js');
  const key=source('codex','first');
  const tuple=JSON.stringify(['codex','native','first']);
  const next=JSON.stringify(['codex','native','second']);
  const context=agentContext({...session,native_session_id:'second'});
  const read=async()=>(await archivedBoundaryUsage(context,tuple,next,next,[]))?.get(Number.MAX_SAFE_INTEGER);
  receipt(key,'2026-11-01T14:15:00Z','own',{cost:{...price,complete:true}});
  receipt(key,'2026-11-01T13:30:00Z','inherited',{inherited:true});
  expect(await read()).toBeUndefined();
  retainTabUsage(session);
  const quota=vi.spyOn(usageReports,'estimateDailyQuotaShare').mockReturnValue(0.25);
  try{
    expect(await read()).toMatchObject({total_tokens:60,estimated_quota_percent:0.25,costs:[price]});
    expect(quota).toHaveBeenCalledWith('native',{start_at:'2026-11-01T14:00:00.000Z',end_at:'2026-11-01T15:00:00.000Z'},2,{source:key,after:-1,through:Number.MAX_SAFE_INTEGER});
    expect(await archivedBoundaryUsage(agentContext({...session,created_by_user_id:owner}),tuple,next,next,[])).toBeUndefined();
  }finally{quota.mockRestore();}
});

it.each([0,2,4,8])('uses the browser day and deduplicates only the user’s own original receipts with %i shards', async count => {
  const bound = tab('first', 'codex', owner);
  recordSessionBinding(bound, 'codex', null);
  tab('duplicate', 'codex', owner, 'codex', 'two');
  tab('claude', 'claude', owner, 'claude', 'two');
  tab('other', 'other', other, 'codex', 'other');
  tab('ambiguous-a', 'ambiguous', owner);
  tab('ambiguous-b', 'ambiguous', other, 'codex', 'other');
  const codex = source('codex', 'codex'), claude = source('claude', 'claude');
  const at = '2026-11-01T07:00:00.000Z'; // Midnight in Los Angeles; this local day lasts 25 hours.
  receipt(codex, '2026-11-01T06:59:59.999Z', 'previous');
  receipt(codex, at, 'first');
  receipt(codex, '2026-11-02T07:59:59.999Z', 'last');
  receipt(codex, '2026-11-02T08:00:00.000Z', 'next');
  receipt(codex, at, 'copied', {inherited:true,amount:400});
  receipt(claude, at, 'api', {cost:{unit:'CNY',basis:'api',amount:4,complete:true}});
  receipt(source('codex', 'other'), at, 'foreign', {amount:500});
  receipt(source('codex', 'native-only'), at, 'unattributed');
  receipt(source('codex', 'ambiguous'), at, 'shared-identity');
  if(count)splitStatistics(getDb(),count);
  getDb().prepare("DELETE FROM sessions WHERE id IN ('first','duplicate')").run();
  const now = Date.parse('2026-11-01T18:00:00Z');
  expect(await readDailyUserUsage(owner, 'America/Los_Angeles', {now})).toMatchObject({
    start_at:at, end_at:'2026-11-02T08:00:00.000Z',
    estimated_credits:50, estimated_credits_complete:true,
    usage:{tokens:{total_tokens:180,cached_input_tokens:75},requests:3,tool_calls:6,costs:[
      {unit:'CNY',amount:4},{unit:'USD',amount:2},
    ]},
  });
  expect((await readDailyUserUsage(other, 'America/Los_Angeles', {now})).usage.tokens?.total_tokens).toBe(510);
  expect((await readDailyUserUsage(owner, 'America/Los_Angeles', {now:Date.parse('2026-11-02T08:00:00Z')})).usage.requests).toBe(1);
  expect(await readDailyUserUsage(owner, 'America/Los_Angeles', {now,groupBy:'project'})).toMatchObject({
    breakdown:{dimensions:['project','model','engine'],rows:[
      {name:'one',usage:{requests:2},children:[{name:'未知模型',children:[{key:'native',usage:{requests:2}}]}]},
      {name:'two',usage:{requests:1}},
    ]},
  });
  receipt(codex, at, 'unknown-rate', {cost:{unit:'USD',basis:'public_usd_reference',amount:null,complete:false}});
  expect(await readDailyUserUsage(owner, 'America/Los_Angeles', {now})).toMatchObject({
    estimated_credits:50, estimated_credits_complete:false,
  });
});

it('recovers a deleted tab’s original project from the exact authorized Codex usage receipt', async () => {
  initAccountUsage();
  const db = getDb();
  db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('temp', 'Temp', join(fixture.dir, 'temp'), owner);
  db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('private', 'Private project', join(fixture.dir, 'private'), other);
  const now = new Date().toISOString();
  const create = (name: string) => {
    const session = tab(name, name, owner);
    db.prepare('UPDATE sessions SET project_id=NULL WHERE id=?').run(session.id);
    recordSessionBinding(getSession(session.id)!, name, null);
    receipt(source('codex', name), now, name);
    db.prepare('DELETE FROM sessions WHERE id=?').run(session.id);
  };
  const insert = db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at)
    VALUES(?, ?, ?, ?, ?, ?)`);
  const ledger = (id: string, thread: string, project: string, account = 'native') =>
    insert.run(account, createHash('sha256').update(JSON.stringify(['request', id])).digest('hex'), now.slice(0,10),
      join(fixture.dir, project), JSON.stringify({_session:thread}), now);
  for (const id of ['matched','different-thread','different-request','different-engine','private-project']) create(id);
  ledger('matched','matched','temp');
  ledger('different-thread','someone-else','temp');
  ledger('unrelated','different-request','temp');
  ledger('different-engine','different-engine','temp','account:another');
  ledger('private-project','private-project','private');

  const {breakdown} = await readDailyUserUsage(owner, 'UTC', {groupBy:'project'});
  expect(breakdown?.rows).toHaveLength(2);
  expect(breakdown?.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({key:'temp',name:'Temp',usage:expect.objectContaining({requests:1})}),
    expect.objectContaining({key:null,name:'未归属项目',usage:expect.objectContaining({requests:4})}),
  ]));
  expect(JSON.stringify(breakdown)).not.toContain(join(fixture.dir,'private'));
});

it('apportions the Engine quota estimate to each project by its subscription cost', async () => {
  const now = new Date().toISOString();
  tab('large','large',owner,'codex','one');
  tab('small','small',owner,'codex','two');
  tab('api','api',owner,'codex','api');
  receipt(source('codex','large'),now,'large',{cost:{unit:'USD',basis:'public_usd_reference',amount:3,complete:true}});
  receipt(source('codex','small'),now,'small',{cost:{unit:'USD',basis:'public_usd_reference',amount:1,complete:true}});
  receipt(source('codex','api'),now,'api',{cost:{unit:'CNY',basis:'api',amount:9,complete:true}});
  const quota = vi.spyOn(usageReports,'estimateDailyQuotaShare').mockReturnValue(4);
  try {
    const {breakdown} = await readDailyUserUsage(owner, 'UTC', {groupBy:'engine'});
    const engine = breakdown?.rows.find(row=>row.key==='native');
    expect(engine?.estimated_quota_percent).toBe(4);
    expect(engine?.children.find(row=>row.key==='one')?.estimated_quota_percent).toBe(3);
    expect(engine?.children.find(row=>row.key==='two')?.estimated_quota_percent).toBe(1);
    expect(engine?.children.find(row=>row.key==='api')?.estimated_quota_percent).toBeUndefined();
  } finally { quota.mockRestore(); }
});

it('groups Claude receipts by their original authorized Provider across all three dimensions', async () => {
  const db = getDb();
  updateAgentManagement('claude', current => ({...current, providers:['gateway','private'].map(id => ({
    id, name:`${id} Engine`, enabled:true, kind:'anthropic-compatible', fields:{},
  }))}));
  db.prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)')
    .run('claude-provider:private',owner);
  const at = '2026-12-12T08:00:00.000Z';
  const options = {model:'claude-opus-5-5',cost:{unit:'USD',basis:'api',amount:0.04,complete:true}};
  const original = tab('switch','before',owner,'claude','one','claude-provider:gateway');
  recordSessionBinding(original,'before',null);
  receipt(source('claude','before','claude-provider:gateway'),at,'original',options);
  db.prepare("UPDATE sessions SET agent_environment_id='anthropic',native_session_id='after' WHERE id='switch'").run();
  receipt(source('claude','after','anthropic'),at,'after',options);
  for (const environment of ['native','claude-provider:anthropic','claude-provider:private','claude-provider:deleted']) {
    tab(environment,environment,owner,'claude','one',environment);
    receipt(source('claude',environment,environment),at,environment,options);
  }
  tab('other-agent','native',owner);
  receipt(source('codex','native'),at,'other-agent',{model:'gpt-main'});
  for (const groupBy of ['engine','model','project'] as const) {
    const report = await readDailyUserUsage(owner,'UTC',{now:Date.parse(at),includeEngines:true,groupBy});
    expect(report.usage.requests).toBe(7);
    expect(report.engines).toEqual(expect.arrayContaining([
      expect.objectContaining({environment_id:'claude-provider:gateway',name:'gateway Engine',estimated_credits:null,
        estimated_quota_percent:null,estimated_api_costs:[expect.objectContaining({unit:'USD',amount:0.04})]}),
    ]));
    let groups = report.breakdown!.rows;
    for (const dimension of report.breakdown!.dimensions) {
      if (dimension === 'engine') break;
      groups = groups.flatMap(row => row.children);
    }
    expect(groups.map(row => [row.key,row.usage.requests])).toEqual(expect.arrayContaining([
      ['native',1],['claude-provider:anthropic',3],['claude-provider:gateway',1],[null,2],
    ]));
    expect(groups.reduce((sum,row) => sum + row.usage.requests,0)).toBe(7);
    expect(JSON.stringify(report)).not.toMatch(/private Engine|claude-provider:(private|deleted)/);
  }
});

it('shows only the signed-in user’s recorded use per permitted Engine, including old bindings after a switch', async () => {
  const db = getDb();
  const addEngine = db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex',?,'account',1,?,?)");
  const connection = JSON.stringify({username:'test-user',codexHome:'',port:22,codexCommand:'codex'});
  addEngine.run('account:second','Second Engine',connection,JSON.stringify([owner,other]));
  addEngine.run('account:unused','Unused Engine',connection,JSON.stringify([owner]));
  addEngine.run('account:private','Private Engine',connection,JSON.stringify([other]));
  const current = tab('switching-tab','before',owner);
  recordSessionBinding(current, 'before', null);
  db.prepare("UPDATE sessions SET native_session_id='after',agent_environment_id='account:second' WHERE id=?").run(current.id);
  tab('other-user','other',other,'codex','other','account:second');
  tab('revoked','revoked',owner,'codex','one','account:private');
  tab('claude-tab','claude',owner,'claude');
  const now = new Date().toISOString();
  const first = source('codex','before');
  receipt(first,now,'first',{amount:100,model:'gpt-main'});
  receipt(first,now,'api-usd',{model:'gpt-main',cost:{unit:'USD',basis:'api',amount:1.25,complete:true}});
  receipt(first,now,'api-cny',{cost:{unit:'CNY',basis:'api',amount:2,complete:true}});
  receipt(first,now,'api-missing',{cost:{unit:'CNY',basis:'api',amount:null,complete:false}});
  const second = source('codex','after','account:second');
  receipt(second,now,'second',{amount:200,model:'gpt-main'});
  receipt(second,now,'inherited',{amount:500,inherited:true});
  receipt(source('codex','other','account:second'),now,'other',{amount:400});
  receipt(source('codex','revoked','account:private'),now,'revoked',{amount:300});
  receipt(source('claude','claude'),now,'claude',{amount:60});
  const app = Fastify();
  try {
    app.addHook('onRequest', authHook);
    await app.register(authRoutes,{prefix:'/api'});
    const headers = {cookie:'agentmanager_session='+createSession(owner)};
    const url = '/api/auth/me/daily-usage?timezone=UTC';
    const summary=(await app.inject({url,headers})).json();
    expect(summary).not.toHaveProperty('engines');
    expect(summary.quota_by_engine).toEqual([
      {environment_id:'native',name:expect.any(String),estimated_quota_percent:null},
      {environment_id:'account:second',name:'Second Engine',estimated_quota_percent:null},
    ]);
    const detail = await app.inject({url:url+'&include_engines=true',headers});
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({usage:{requests:7},engines:[
      {environment_id:'native',usage:{requests:4,tokens:{total_tokens:290}},estimated_credits:25,estimated_quota_percent:null,estimated_api_costs:[
        {unit:'CNY',amount:2,complete:false},
        {unit:'USD',amount:1.25,complete:false},
      ]},
      {environment_id:'account:second',name:'Second Engine',usage:{requests:1,tokens:{total_tokens:210}},estimated_credits:25,estimated_api_costs:[]},
      {environment_id:'account:unused',name:'Unused Engine',usage:{requests:0},estimated_credits:null,estimated_api_costs:[]},
      {environment_id:'claude-provider:anthropic',usage:{requests:1}},
    ]});
    expect(detail.body).not.toContain('Private Engine');
    expect(detail.body).not.toContain('test-user');
    const compact=url+'&group_by=project&view=ranking';
    const ranking=(await app.inject({url:compact,headers})).json();
    expect(ranking.usage).toEqual(summary.usage);
    const projects=(await app.inject({url:url+'&group_by=project',headers})).json().breakdown.rows;
    expect(ranking.breakdown.rows).toEqual(projects.map(({channels, ...row}:any)=>({...row,children:[]})));
    expect((await app.inject({url:compact,headers:{cookie:'agentmanager_session='+createSession(other)}})).json()).not.toHaveProperty('reconciliation');
    expect((await app.inject({url:url+'&view=ranking&group_by=model',headers})).statusCode).toBe(400);
    expect((await app.inject({url:compact})).statusCode).toBe(401);
    const byModel = await app.inject({url:url+'&group_by=model',headers});
    expect(byModel.statusCode,byModel.body).toBe(200);
    expect(byModel.json()).toMatchObject({estimated_quota_percent:null,breakdown:{
      dimensions:['model','project','engine'],
      rows:expect.arrayContaining([expect.objectContaining({key:'gpt-main',name:'gpt-main',usage:expect.objectContaining({requests:3}),
        children:[expect.objectContaining({name:'one',children:expect.arrayContaining([
          expect.objectContaining({key:'native',usage:expect.objectContaining({requests:2})}),
          expect.objectContaining({key:'account:second',usage:expect.objectContaining({requests:1})}),
        ])})]})]),
    }});
    expect(byModel.json()).not.toHaveProperty('reconciliation');
    const unbound=source('codex','unattached');
    receipt(unbound,now,'unattached');
    receipt(unbound,now,'first',{amount:100});
    receipt(unbound,now,'second',{amount:200});
    receipt(unbound,now,'other',{amount:401});
    receipt(unbound,now,'claude',{amount:60});
    receipt(source('claude','unattached'),now,'claude',{amount:60});
    const audit=await app.inject({url:url+'&group_by=model',headers:{cookie:'agentmanager_session='+createSession(other)}});
    expect(audit.json().reconciliation).toMatchObject({assigned:8,unassigned:3,copies:3,inherited:1,unassigned_tokens:541});
    expect(audit.body).not.toContain('unattached');
    const personal=await app.inject({url:url+'&group_by=model&view=personal',headers:{cookie:'agentmanager_session='+createSession(other)}});
    expect(personal.statusCode).toBe(200);
    expect(personal.json()).not.toHaveProperty('reconciliation');
    expect(personal.json().breakdown).toEqual(audit.json().breakdown);
    expect(personal.json().usage).toEqual(audit.json().usage);
    expect(byModel.body).not.toContain('account:private');
    expect(byModel.body).not.toContain('Private Engine');
    const byEngine = await app.inject({url:url+'&group_by=engine',headers});
    expect(byEngine.statusCode,byEngine.body).toBe(200);
    expect(byEngine.json().breakdown.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({key:null,usage:expect.objectContaining({requests:1})}),
      expect.objectContaining({key:'account:unused',usage:expect.objectContaining({requests:0})}),
    ]));
    expect((await app.inject({url:url+'&group_by=invalid',headers})).statusCode).toBe(400);
    expect((await app.inject({url:url+'&group_by=model'})).statusCode).toBe(401);
    expect((await app.inject({url:url+'&include_engines=invalid',headers})).statusCode).toBe(400);
    expect((await app.inject({url:url+'&include_engines=true'})).statusCode).toBe(401);
  } finally {
    await app.close();
  }
});

it.each([
  {agent:'codex'}, {agent:'claude'}, {agent:'native child'},
  {agent:'codex', shared:true, shards:0}, {agent:'codex', shared:true, shards:2},
  // Claude has no inputAttribution capability. These receipts stay on the binding.
  {agent:'claude', shared:true, shards:0}, {agent:'claude', shared:true, shards:2},
])('publishes committed usage once to the right user and serves their summary %j', async ({agent,shared,shards}) => {
  if(shards)splitStatistics(getDb(),shards);
  const app = Fastify();
  const sockets: WebSocket[] = [];
  try {
    await app.register(websocket);
    app.addHook('onRequest', authHook);
    await app.register(authRoutes, {prefix:'/api'});
    await app.register(streamRoutes, {prefix:'/api'});
    await app.ready();
    const headers = (user: string) => ({cookie:`agentmanager_session=${createSession(user)}`});
    async function connect(user: string) {
      const types: string[] = [];
      const socket = await app.injectWS('/api/stream', {headers:headers(user)}, {onInit:ws => {
        ws.on('message', bytes => types.push(JSON.parse(bytes.toString()).type));
      }});
      sockets.push(socket);
      return types;
    }
    const ownerEvents = await connect(owner), otherEvents = await connect(other);
    const current = tab('tab', 'native', owner, agent === 'native child' ? 'codex' : agent);
    if (shared) {
      const {beginSessionAction} = await import('../src/services/session-statistics.js');
      const identifier = agent === 'claude' ? {message_id:nativeItemId('user','input')} : {client_id:'unique'};
      beginSessionAction({...sessionAgentContext(current), actorUserId:other}, 'input', identifier)('accepted');
    }
    const now = new Date().toISOString();
    const path = join(fixture.dir, 'native.jsonl');
    const records = agent === 'codex' ? [
      {timestamp:now,type:'session_meta',payload:{id:'native',timestamp:now}},
      {timestamp:now,type:'event_msg',payload:{type:'task_started',turn_id:'turn'}},
      ...(shared ? [{timestamp:now,type:'response_item',payload:{type:'message',role:'user',client_id:'unique',
        id:'input',content:[{type:'input_text',text:'fixture'}]}}] : []),
      {timestamp:now,type:'token_usage_record',payload:{response_id:'response',turn_id:'turn',model:'gpt-6.2-sol',
        usage:{input_tokens:100_000,cached_input_tokens:20_000,output_tokens:10_000,total_tokens:110_000}}},
    ] : [
      {timestamp:now,type:'user',uuid:'input',message:{role:'user',content:'Run a check'}},
      {timestamp:now,type:'assistant',uuid:'answer',message:{id:'response',role:'assistant',model:'claude-sonnet-4-6',
        stop_reason:'end_turn',content:[{type:'text',text:'Checked'}],usage:{input_tokens:80_000,cache_read_input_tokens:20_000,output_tokens:10_000}}},
    ];
    await writeFile(path, records.map(record => JSON.stringify(record)).join('\n')+'\n');
    const context = sessionAgentContext(current);
    if (agent === 'native child') {
      const header = {id:'spawn',parent_thread_id:'native',source:{subagent:{thread_spawn:{parent_thread_id:'native'}}},
        forked_from_id:'native',subagent_history_start_ordinal:2,timestamp:new Date(Date.now()-1000).toISOString()};
      await writeFile(path,[
        {type:'session_meta',payload:header},{type:'session_meta',payload:{id:'native'}},
        {type:'event_msg',payload:{type:'task_started',turn_id:'turn'}},
        {type:'token_usage_record',payload:{response_id:'request',turn_id:'turn',model:'gpt-6.2-sol',
          usage:{input_tokens:100_000,cached_input_tokens:20_000,output_tokens:10_000,total_tokens:110_000}}},
      ].map((row,ordinal)=>JSON.stringify({...row,ordinal,timestamp:now})).join('\n')+'\n');
      context.nativeId='spawn';
    }
    await updateSessionFacts(context, path);
    await updateSessionFacts(context, path);
    broadcastEphemeral({type:'test.barrier'});
    await expect.poll(() => otherEvents.includes('test.barrier') && ownerEvents.includes('test.barrier')).toBe(true);
    const attributed = shared && agent === 'codex';
    const [recipient, bystander] = attributed ? [other,owner] : [owner,other];
    expect((attributed ? otherEvents : ownerEvents).filter(type => type === 'user.daily-usage')).toHaveLength(1);
    expect(attributed ? ownerEvents : otherEvents).not.toContain('user.daily-usage');

    const endpoint = '/api/auth/me/daily-usage?timezone=UTC';
    const own = await app.inject({url:endpoint,headers:headers(recipient)});
    expect(own.statusCode).toBe(200);
    expect(own.headers['cache-control']).toBe('private, no-store');
    expect(own.json()).toMatchObject({usage:{requests:1,tokens:{total_tokens:110_000}}});
    if (agent !== 'claude') expect(own.json().estimated_credits).toBeGreaterThan(0);
    else expect(own.json().estimated_credits).toBeNull();
    expect((await app.inject({url:endpoint+'&user_id='+recipient,headers:headers(bystander)})).json().usage.requests).toBe(0);
    expect((await app.inject({url:endpoint})).statusCode).toBe(401);
    expect((await app.inject({url:endpoint,headers:{authorization:'Bearer auth-key'}})).statusCode).toBe(403);
    expect((await app.inject({url:'/api/auth/me/daily-usage?timezone=invalid',headers:headers(recipient)})).statusCode).toBe(400);
  } finally {
    await Promise.all(sockets.map(async socket => {const closed = once(socket, 'close'); socket.terminate(); await closed;}));
    await app.close();
  }
});

it('reuses an unchanged daily snapshot without aggregating again and drops it on new or rolled back writes',async()=>{
 tab('daily-cache','cache',owner);
 const db=getDb(), key=source('codex','cache'),at='2026-11-01T17:20:00.000Z';
 receipt(key,at,'one');
 const read=()=>readDailyUserUsage(owner,'Asia/Shanghai',{now:Date.parse(at),groupBy:'project'});
 expect((await read()).usage.requests).toBe(1);
 const sql=vi.spyOn(db,'prepare');
 try {
  expect((await read()).usage.requests).toBe(1);
  expect(sql.mock.calls.filter(([s])=>String(s).includes('statistics_daily'))).toHaveLength(0);
 }finally{sql.mockRestore();}
 db.exec('BEGIN');
 try{receipt(key,at,'two');expect((await read()).usage.requests).toBe(2);}finally{db.exec('ROLLBACK');}
 expect((await read()).usage.requests).toBe(1);
 receipt(key,at,'three');
 expect((await read()).usage.requests).toBe(2);
 expect((await readDailyUserUsage(other,'Asia/Shanghai',{now:Date.parse(at),groupBy:'project'})).usage.requests).toBe(0);
});

it.each([0,4])('answers complete local buckets without decompressing receipts or unrelated dirty days with %i shards',async count=>{
 tab('fast','fast',owner);
 const key=source('codex','fast'),at='2026-11-01T17:20:00.000Z';
 for(let i=0;i<30;i++)receipt(key,at,String(i));
 const db=getDb();
 db.prepare('INSERT INTO statistics_day_changes VALUES(1,?)').run(key);
 if(count)splitStatistics(db,count);
 db.function('decode_receipt',{varargs:true},()=>{throw Error('unexpected full receipt decode');});
 const summary=await readDailyUserUsage(owner,'America/Los_Angeles',{now:Date.parse(at)});
 expect(summary).toMatchObject({usage:{requests:30,tool_calls:60,tool_rounds:30,tokens:{total_tokens:1800},cost:{amount:30}},estimated_credits:750});
 expect(db.prepare('SELECT day FROM statistics_day_changes').pluck().get()).toBe(1);
});

it('decodes only the requested day when a sharded daily rollup needs correction',async()=>{
 tab('limited','limited',owner);
 const key=source('codex','limited'),db=getDb(),at='2026-11-01T17:20:00.000Z';
 receipt(key,at,'current');
 receipt(key,'2026-10-01T17:20:00.000Z','older');
 db.exec("UPDATE statistics_receipts SET tool_calls=4 WHERE request_id='current'");
 splitStatistics(db,4);
 const decoded:string[]=[];
 db.function('decode_receipt',{varargs:true},(...args:unknown[])=>{
   decoded.push(String(args[1]));
   return JSON.stringify({tokens:{total_tokens:60}});
 });
 const result=await readDailyUserUsage(owner,'America/Los_Angeles',{now:Date.parse(at)});
 expect(decoded).toEqual(['current']);
 expect(result.usage.requests).toBe(1);
});

it('matches detail replay on a 23-hour day and sees corrected receipts before the worker catches up',async()=>{
 const {refreshDailyStatistics}=await import('../src/db/statistics-daily.js');
 tab('spring','spring',owner);
 const key=source('codex','spring'),db=getDb();
 const zone='America/Los_Angeles',at='2026-03-08T12:00:00.000Z',now=Date.parse(at);
 receipt(key,'2026-03-08T07:59:59.999Z','before',{model:'boundary'});
 receipt(key,'2026-03-08T08:00:00.000Z','first',{model:'boundary'});
 receipt(key,'2026-03-09T07:00:00.000Z','after');
 for(let i=0;i<8;i++)receipt(key,at,'paid'+i,{model:'paid',cost:{unit:'USD',basis:'api',amount:0.125,complete:true,
   breakdown:{input:.0625,cache:.03125,output:.03125,reasoning:null}}});
 receipt(key,at,'unknown',{model:'unknown',cost:{unit:'CNY',basis:'api',amount:null,complete:false}});
 receipt(key,at,'inherited',{inherited:true});
 const reports=async()=>Promise.all((['project','model','engine'] as const).map(groupBy=>
   readDailyUserUsage(owner,zone,{now,includeEngines:true,groupBy})));
 const fast=await reports();
 expect(fast[0]).toMatchObject({start_at:'2026-03-08T08:00:00.000Z',end_at:'2026-03-09T07:00:00.000Z',usage:{requests:10}});
 db.prepare('INSERT OR IGNORE INTO statistics_day_changes SELECT day,source FROM statistics_daily WHERE source=?').run(key);
 expect(await reports()).toEqual(fast);
 db.prepare("UPDATE session_statistics_requests SET fact=json_set(fact,'$.inherited',1) WHERE source=? AND request_id='paid1'").run(key);
 const corrected=await reports();
 expect(corrected[0].usage.requests).toBe(9);
 expect(refreshDailyStatistics(db)).toBeGreaterThan(0);
 expect(await reports()).toEqual(corrected);
});

it('upgrades an existing v41 daily table without charging inherited receipts or flushing all pending days',async()=>{
 const {installDailyStatistics,refreshDailyStatistics}=await import('../src/db/statistics-daily.js');
 const db=getDb(),at=new Date().toISOString();
 for(let i=0;i<17;i++){
  const id='legacy'+i;
  tab(id,id,owner);
  const key=source('codex',id);
  receipt(key,at,'original');
  receipt(key,at,'copy',{inherited:true});
 }
 db.exec('DROP TRIGGER daily_append; ALTER TABLE statistics_daily DROP COLUMN evidence');
 installDailyStatistics(db);
 installDailyStatistics(db);
 expect(refreshDailyStatistics(db)).toBe(16);
 const report=await readDailyUserUsage(owner,'UTC',{now:Date.parse(at)});
 expect(report.usage.requests).toBe(17);
 expect(refreshDailyStatistics(db)).toBe(1);
 expect(await readDailyUserUsage(owner,'UTC',{now:Date.parse(at)})).toEqual(report);
});

// Native children are not platform tabs. Codex embeds the parent header and
// re-stamps the copied prefix, so timestamps alone cannot separate the two.
async function childLog(id:string, parent:string, options:{environment?:string; header?:object; append?:boolean}={}) {
  const context = {nativeId:id,projectPath:null,session:{agent_id:'codex',agent_environment_id:options.environment??'native'}};
  const file=join(fixture.dir,id+'.jsonl');
  const row=(ordinal:number,type:string,payload:object)=>JSON.stringify({
    ordinal,type,payload,timestamp:'2026-12-23T01:32:00.000Z',
  })+'\n';
  const request=(ordinal:number,key:string)=>row(ordinal,'token_usage_record',{
    response_id:key,turn_id:'turn',model:'gpt-6.2-sol',service_tier:'default',
    usage:{input_tokens:90,cached_input_tokens:80,output_tokens:10,reasoning_output_tokens:1,total_tokens:100},
  });
  const content=row(0,'session_meta',{id,timestamp:'2026-12-23T01:31:00Z',parent_thread_id:parent,
    forked_from_id:parent,source:{subagent:{thread_spawn:{parent_thread_id:parent}}},subagent_history_start_ordinal:3,
    ...options.header})+row(1,'session_meta',{id:parent})+request(2,'copied')+
    row(3,'event_msg',{type:'task_started',turn_id:'turn'})+request(4,id);
  await writeFile(file,content);
  await updateSessionFacts(context,file);
  if(options.append){
    await appendFile(file,request(5,id)+request(6,id+'-next'));
    await updateSessionFacts(context,file);
  }
  await updateSessionFacts(context,file);
  return {context,file};
}
const childDay={now:Date.parse('2026-12-23T04:00:00Z'),groupBy:'project',admin:true} as const;

it('counts only the new receipts of native children after a copied parent header, append and replay',async()=>{
  const root=tab('parent','root',owner);
  recordSessionBinding(root,'root',null);
  const rootFile=join(fixture.dir,'root.jsonl');
  await writeFile(rootFile,JSON.stringify({type:'session_meta',payload:{id:'root'}})+'\n');
  const rootContext=sessionAgentContext(root);
  await updateSessionFacts(rootContext,rootFile);
  const {context,file}=await childLog('first','root',{append:true});
  const db=getDb();
  const read=()=>readDailyUserUsage(owner,'UTC',childDay);
  const check=async()=>{
    const result=await read();
    expect(result.usage).toMatchObject({requests:2,tokens:{total_tokens:200,cached_input_tokens:160}});
    expect(result.usage.cost?.amount).toBeGreaterThan(0);
    expect(readTabUsage(root)).toMatchObject({total_tokens:200});
    const engine=await readDailyUserUsage(owner,'UTC',{...childDay,groupBy:'engine'});
    expect(engine.breakdown?.rows.find(row=>row.key==='native')?.children).toMatchObject([{key:'one',usage:{requests:2}}]);
    expect(result.breakdown?.rows).toMatchObject([{key:'one',usage:{requests:2}}]);
    expect(result.reconciliation).toMatchObject({assigned:2,unassigned:0,inherited:1,missing_project:0});
    expect((await readDailyUserUsage(other,'UTC',childDay)).usage.requests).toBe(0);
  };
  await check();
  // Previously checkpointed with every child receipt incorrectly marked inherited.
  db.prepare('UPDATE statistics_receipts SET inherited=1 WHERE source=?').run(factId('codex','native','first'));
  db.prepare('UPDATE session_statistics_sources SET codec_version=709').run();
  db.prepare('DELETE FROM statistics_native_parents').run();
  refreshDailyStatistics(db);
  expect((await read()).usage.requests).toBe(0);
  const {getAgent}=await import('../src/services/agents/index.js');
  const codex=vi.spyOn(getAgent('codex').statistics.facts!,'discover').mockImplementation(async function*(){
    yield {context:rootContext,path:rootFile};
    yield {context,path:file};
  });
  const claude=vi.spyOn(getAgent('claude').statistics.facts!,'discover').mockImplementation(async function*(){});
  try {
    const sweep=()=>collectSessionStatisticsInventory(new AbortController().signal);
    expect((await sweep()).codex).toMatchObject({checked:2,changed:1,failed:0});
    expect((await sweep()).codex).toMatchObject({checked:2,changed:0,bytes:0});
  } finally { codex.mockRestore(); claude.mockRestore(); }
  refreshDailyStatistics(db);
  await check();
  const {retainTabUsage}=await import('../src/services/session-tab-usage.js');
  retainTabUsage(root);
  db.prepare("UPDATE sessions SET native_session_id='new' WHERE id='parent'").run();
  await check();
});

it('resolves nested native children and late bindings without treating ordinary forks as children',async()=>{
  await childLog('grandchild','child');
  await childLog('child','root');
  await childLog('fork','root',{header:{source:'vscode'}});
  await childLog('conflict','root',{header:{parent_thread_id:'different'}});
  await childLog('elsewhere','root',{environment:'account:other'});
  await childLog('loop-a','loop-b');
  await childLog('loop-b','loop-a');
  const read=()=>readDailyUserUsage(owner,'UTC',childDay);
  expect((await read()).usage.requests).toBe(0);
  const session=tab('parent','root',owner);
  recordSessionBinding(session,'root',null);
  expect((await read()).usage.requests).toBe(2);
  expect(readTabUsage(session)).toMatchObject({total_tokens:200});
  const independent=tab('separate','child',other,'codex','second');
  recordSessionBinding(independent,'child',null);
  expect(readTabUsage(session)).toBeNull();
  expect((await read()).usage.requests).toBe(0);
  expect((await readDailyUserUsage(other,'UTC',childDay)).breakdown?.rows).toMatchObject([{key:'second',usage:{requests:2}}]);
});

it('uses point lookups for a single tab on four shards',()=>{
 const db=getDb(),session=tab('point','point',owner);
 source('codex','point');
 splitStatistics(db,4);
 const spy=vi.spyOn(db,'prepare');
 let sql:string|undefined;
 try{readTabUsage(session);sql=spy.mock.calls.find(([q])=>q.includes('RECURSIVE tabs'))?.[0];}
 finally{spy.mockRestore();}
 expect(sql).toBeDefined();
 const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all({id:session.id,current:'point',project:'one',owner}) as {detail:string}[];
 expect(plan.map(p=>p.detail).filter(d=>/^SCAN usage\d+\.(session_statistics_sources|statistics_native_parents|session_tab_usage_sources)\b/.test(d))).toEqual([]);
});

it('uses clean daily buckets only with complete actor evidence, including attribution changes',async()=>{
 tab('owned','owned',owner);const db=getDb(),key=source('codex','owned');
 const at='2026-12-26T14:14:02Z',now=Date.parse(at);
 db.prepare("INSERT INTO statistics_input_attempts VALUES(?,'a',?,'one','c',NULL,?,'accepted')").run(key,owner,now-10);
 db.prepare("INSERT INTO session_statistics_events VALUES(?,'msg',?,1,'native',NULL,?)")
   .run(key,at,JSON.stringify({action:'input',state:'accepted',turn_id:'turn',message_id:'m',client_id:'c'}));
 for(let i=0;i<60;i++)receipt(key,at,String(i));
 db.prepare("UPDATE statistics_receipts SET input_id='m' WHERE source=?").run(key);
 refreshDailyStatistics(db);
 splitStatistics(db,4);
 db.function('decode_receipt',{varargs:true},()=>{throw Error('expanded a fully attributed bucket');});
 const read=(user:string)=>readDailyUserUsage(user,'UTC',{now});
 expect((await read(owner)).usage.requests).toBe(60);
 db.prepare(`UPDATE ${statisticsSchema(db,key)}.statistics_input_attempts SET actor=? WHERE source=?`).run(other,key);
 expect((await read(owner)).usage.requests).toBe(0);
 expect((await read(other)).usage.requests).toBe(60);
});

it('uses indexed ancestry lookups for a single usage notification even with unrelated history',async()=>{
  const {nativeUsageRoots}=await import('../src/services/native-usage.js');
  const db=getDb();
  const plan=db.prepare(`EXPLAIN QUERY PLAN WITH today(source) AS (VALUES (?)), ${nativeUsageRoots}
    SELECT root FROM native_roots WHERE source=?`).all('child','child') as {detail:string}[];
  // Only the bounded input and recursive rows may be scanned, never the source or parent tables.
  expect(plan.map(step=>step.detail).filter(detail=>/^SCAN (n|p|session_statistics_sources|statistics_native_parents)\b/.test(detail))).toEqual([]);
});

it('repairs verified retained v7 child receipts only with matching ledger evidence and only once', async()=>{
  initAccountUsage();
  const db=getDb();
  const root=tab('root-tab','parent',owner);
  source('codex','parent');
  recordSessionBinding(root,'parent',null);
  const id='verified-child', child=source('codex',id);
  const at=new Date().toISOString();
  db.prepare("UPDATE session_statistics_sources SET codec_version=709,adapter_state=? WHERE source=?")
    .run(JSON.stringify({inherited:true}),child);
  db.prepare("INSERT INTO session_statistics_events VALUES(?,?,?,0,'native',NULL,?)")
    .run(child,factId('create',id),new Date(Date.now()-5000).toISOString(),JSON.stringify({
      action:'create',state:'completed',related_native_id:'parent',
    }));
  const tokens={input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
  for(const request of ['first','last']){
    receipt(child,at,request,{inherited:true});
    db.prepare("UPDATE session_statistics_requests SET fact=json_set(fact,'$.evidence','request') WHERE source=? AND request_id=?")
      .run(child,request);
    db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at) VALUES(?,?,?,?,?,?)')
      .run('native',createHash('sha256').update(JSON.stringify(['request',request])).digest('hex'),at.slice(0,10),
        join(fixture.dir,'one'),JSON.stringify({_session:'parent',...tokens}),at);
  }
  const {restoreVerifiedChildUsage}=await import('../src/services/agents/codex/retained-child-usage.js');
  const verified={environment:'native',parent:'parent',child:id,owner,project:'one',requests:2,totalTokens:120};
  const read=async()=> (await readDailyUserUsage(owner,'UTC',{now:Date.parse(at)})).usage.requests;
  expect(await read()).toBe(0);
  expect(()=>restoreVerifiedChildUsage({...verified,owner:other},true)).toThrow();
  expect(()=>restoreVerifiedChildUsage({...verified,requests:1},true)).toThrow();
  db.prepare('UPDATE codex_usage_records SET cached_input_tokens=24 WHERE account=?').run('native');
  expect(()=>restoreVerifiedChildUsage(verified,true)).toThrow();
  expect(await read()).toBe(0);
  db.prepare('UPDATE codex_usage_records SET cached_input_tokens=25 WHERE account=?').run('native');
  tab('foreign-child',id,other);
  expect(()=>restoreVerifiedChildUsage(verified,false)).toThrow('independently bound');
  db.prepare('DELETE FROM sessions WHERE id=?').run('foreign-child');
  expect(restoreVerifiedChildUsage(verified,false)).toBe(2);
  expect(await read()).toBe(0);
  expect(restoreVerifiedChildUsage(verified,true)).toBe(2);
  expect(restoreVerifiedChildUsage(verified,true)).toBe(0);
  expect(await read()).toBe(2);
  expect((await readDailyUserUsage(other,'UTC',{now:Date.parse(at)})).usage.requests).toBe(0);
  expect(db.prepare('SELECT count(*) FROM codex_usage_records').pluck().get()).toBe(2);
});

it('attributes proven mixed-session receipts to the submitting actor, never the tab owner or a later terminal turn',async()=>{
 const key=source('codex','mixed');
 const session=tab('mixed-tab','mixed',owner);
 const {beginSessionAction}=await import('../src/services/session-statistics.js');
 const at=new Date().toISOString();
 const action=beginSessionAction({...sessionAgentContext(session),actorUserId:other},'input',{client_id:'unique'});
 action('accepted');
 const db=getDb();
 const event=db.prepare("INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)");
 const now=Date.now()+5000;
 for(const [id,client] of [['a','unique'],['b','terminal']]){
  event.run(key,id,at,JSON.stringify({action:'input',state:'accepted',turn_id:id,client_id:client,message_id:id}));
  receipt(key,new Date(now).toISOString(),id);
  db.prepare('UPDATE statistics_receipts SET input_id=? WHERE source=? AND request_id=?').run(id,key,id);
 }
 refreshDailyStatistics(db);
 initAccountUsage();
 const {accountSources}=await import('../src/services/agents/codex/usage-sources.js');
 for(const id of ['a','b']){
   const stamp=new Date(now).toISOString();
   const tokens={_session:'mixed',_turn:id,input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
   db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at) VALUES(?,?,?,?,?,?)')
    .run('native',createHash('sha256').update(JSON.stringify(['request',id])).digest('hex'),stamp.slice(0,10),'/data/teammate/fixture',JSON.stringify(tokens),stamp);
 }
 expect(dailyUsageRecipients(db,key,['a','a'])).toEqual([other]);
 expect(accountSources('native',120)).toEqual({platform:60,pending:60,external:null});
 const {accountCycle}=await import('../src/services/agents/codex/account-cycle.js');
 const users=()=>accountCycle({account:'native',dimension:'user',day:{date:new Date(now).toISOString().slice(0,10),
   checked_at:new Date(now).toISOString(),timezone:'UTC',partial:false,observed:null}}).rows;
 expect(users()).toHaveLength(2);
 expect(users()).toEqual(expect.arrayContaining([expect.objectContaining({name:'daily-other',requests:1}),
   expect.objectContaining({name:'未归属',requests:1,unattributed:true})]));
 const mine=await readDailyUserUsage(other,'UTC',{now,groupBy:'engine'});
 const theirs=await readDailyUserUsage(owner,'UTC',{now});
 expect(mine.usage.tokens?.total_tokens).toBe(60);
 expect(theirs.usage.tokens?.total_tokens??0).toBe(0);
 event.run(key,'overlap',at,JSON.stringify({action:'input',state:'accepted',turn_id:'a',message_id:'another'}));
 expect(accountSources('native',120)).toEqual({platform:0,pending:120,external:null});
 expect(users()).toMatchObject([{name:'未归属',requests:2,actual_quota:null}]);
 expect((await readDailyUserUsage(other,'UTC',{now})).usage.tokens?.total_tokens??0).toBe(0);
});

it.each([0,1,2].flatMap(shards => ['codex','claude'].map(agent => [agent,shards] as const)))(
 'seeks through the %s receipt index without sorting history per price repair batch with %i shards',async (agent,shards)=>{
 const {priceRepairBatch}=agent==='codex' ? await import('../src/services/agents/codex/session-facts.js')
   : await import('../src/services/agents/claude/session-facts.js');
 const db=getDb();
 if(shards)splitStatistics(db,shards);
 const params=agent==='codex' ? [272001,'previous','receipt'] : ['previous','receipt'];
 for(const schema of statisticsSchemas(db)){
   const plan=db.prepare('EXPLAIN QUERY PLAN '+priceRepairBatch(schema)).all(...params) as {detail:string}[];
   const steps=plan.map(row=>row.detail).join('\n');
   expect(steps).not.toMatch(/TEMP B-TREE|SCAN r\b|MATERIALIZE/i);
   if(agent==='claude')expect(steps).toContain('statistics_missing_price');
 }
});

it('serves agent messages while independently repairing retained long-context estimates without touching invoices',async()=>{
 const {initModelPricing}=await import('../src/services/agents/model-pricing.js');
 const {repairSessionPrices}=await import('../src/services/session-statistics.js');
 const db=getDb(),model='gpt-6.2-sol';
 initModelPricing();
 db.prepare('INSERT INTO agent_model_pricing VALUES (?,?,?,?)').run('openai',1,1,JSON.stringify({models:{
   [model]:{bands:[{min_input_tokens:0,rates:{input:2,cached:0.1,output:10}},
     {min_input_tokens:272001,rates:{input:4,cached:0.2,output:15}}]}}}));
 initModelPricing();
 const key=source('codex','retained');
 tab('retained-tab','retained',owner);
 const at='2026-12-26T12:00:00Z';
 for(const basis of ['api','public_usd_reference']){
   receipt(key,at,basis,{model,amount:300000,cost:{amount:0.3151,unit:'USD',basis,complete:true}});
 }
 // Exercise multiple full batches and a final partial batch.
 for(let i=0;i<200;i++)receipt(key,at,'extra-'+i,{model,amount:300000,
   cost:{amount:0.3151,unit:'USD',basis:'public_usd_reference',complete:true}});
 const read=db.prepare('SELECT amount FROM statistics_receipts WHERE source=? AND request_id=?').pluck();
 const run=()=>repairSessionPrices(new AbortController().signal);
 const {agentRoutes}=await import('../src/routes/agent.js');
 const context=await import('../src/services/prompt-context.js');
 setProjectToolAccess({projectId:'one',userId:owner,canSession:true,canTerminal:false,sessionClients:['codex'],grantedBy:owner});
 const app=Fastify();
 const messages=[{role:'assistant' as const,phase:'final' as const,text:'Ready',timestamp:null}];
 vi.spyOn(context,'loadRecentAgentMessages').mockResolvedValue(messages);
 try {
   await app.register(websocket);
   app.addHook('onRequest',authHook);
   await app.register(agentRoutes,{prefix:'/api'});
   await app.ready();
   const headers={cookie:'agentmanager_session='+createSession(owner)};
   // Hold the writer so only an independent connection must wait for the API.
   db.exec('BEGIN IMMEDIATE');
   const repair=run();
   try {
     await new Promise<void>(resolve=>setImmediate(resolve));
     const response=await app.inject({url:'/api/sessions/retained-tab/agent-messages',headers});
     expect(response.statusCode).toBe(200);
     expect(response.json().messages).toEqual(messages);
     expect(read.get(key,'public_usd_reference')).toBe(0.3151);
   } finally {
     db.exec('ROLLBACK');
     // Even delayed work must not issue updates on the request connection.
     db.pragma('query_only=ON');
     try { await expect(repair).resolves.toBe(201); }
     finally { db.pragma('query_only=OFF'); }
   }
 } finally {await app.close();}
 expect(read.get(key,'api')).toBe(0.3151);
 expect(read.get(key,'public_usd_reference')).toBeCloseTo(0.63015,8);
 expect(db.prepare('SELECT sum(requests) FROM statistics_daily WHERE source=?').pluck().get(key)).toBe(202);
 // A second pass can inspect already correct prices despite a waiting writer.
 db.exec('BEGIN IMMEDIATE');
 try { await expect(run()).resolves.toBe(0); }
 finally { db.exec('ROLLBACK'); }
},15000);

it('resumes committed shard batches and pending daily totals after a pricing worker failure',async()=>{
 const {initModelPricing}=await import('../src/services/agents/model-pricing.js');
 const {repairSessionPrices}=await import('../src/services/session-statistics.js');
 const db=getDb(),model='gpt-6.2-sol';
 initModelPricing();
 db.prepare('INSERT INTO agent_model_pricing VALUES (?,?,?,?)').run('openai',1,1,JSON.stringify({models:{
   [model]:{bands:[{min_input_tokens:0,rates:{input:2,cached:0.1,output:10}},
     {min_input_tokens:272001,rates:{input:4,cached:0.2,output:15}}]}}}));
 const key=source('codex','retained-resume');
 const at='2026-12-26T12:00:00Z';
 for(let i=0;i<70;i++)receipt(key,at,'req-'+String(i).padStart(2,'0'),{model,amount:300000,
   cost:{amount:0.3151,unit:'USD',basis:'public_usd_reference',complete:true}});
 refreshDailyStatistics(db);
 splitStatistics(db,2);
 const schema=statisticsSchema(db,key);
 const run=()=>repairSessionPrices(new AbortController().signal);
 const fixed=()=>db.prepare('SELECT count(*) FROM statistics_receipts WHERE source=? AND amount>0.6').pluck().get(key);
 db.exec(`CREATE TRIGGER ${schema}.fail_fixture_repair BEFORE UPDATE ON statistics_receipts
   WHEN NEW.request_id='req-45' BEGIN SELECT RAISE(ABORT,'fixture pricing failure'); END`);
 await expect(run()).rejects.toMatchObject({code:'SQLITE_CONSTRAINT_TRIGGER'});
 expect(fixed()).toBe(32);
 db.exec(`DROP TRIGGER ${schema}.fail_fixture_repair;
   CREATE TRIGGER ${schema}.fail_fixture_totals BEFORE INSERT ON statistics_daily
   BEGIN SELECT RAISE(ABORT,'fixture totals failure'); END`);
 await expect(run()).rejects.toMatchObject({code:'SQLITE_CONSTRAINT_TRIGGER'});
 expect(fixed()).toBe(70);
 db.exec(`DROP TRIGGER ${schema}.fail_fixture_totals`);
 await expect(run()).resolves.toBe(0);
 const totals=db.prepare('SELECT count(*) AS buckets,sum(requests) AS requests FROM statistics_daily WHERE source=?').get(key);
 expect(totals).toEqual({buckets:1,requests:70});
 expect(db.prepare('SELECT count(*) FROM statistics_day_changes WHERE source=?').pluck().get(key)).toBe(0);
},15000);

it('keeps a whole same-actor follow-up turn once, but rejects uncertain input, actor or project',async()=>{
 const key=source('codex','follow');
 tab('follow-tab','follow',owner);
 const db=getDb(),now=Date.parse('2026-12-26T14:14:02Z'),at=new Date(now).toISOString();
 const submit=db.prepare("INSERT INTO statistics_input_attempts VALUES(?,?,?,?,?,NULL,?,'accepted')");
 const event=db.prepare("INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)");
 for(const id of ['first','second']){
   submit.run(key,id,other,'one',id,now-100);
   event.run(key,id,at,JSON.stringify({action:'input',state:'accepted',turn_id:'same',message_id:id,client_id:id}));
   receipt(key,at,id);
   db.prepare('UPDATE statistics_receipts SET input_id=? WHERE source=? AND request_id=?').run(id,key,id);
 }
 refreshDailyStatistics(db);
 const read=async(actor=other)=>(await readDailyUserUsage(actor,'UTC',{now,groupBy:'engine'})).usage;
 expect(await read()).toMatchObject({requests:2,tool_calls:4,tokens:{total_tokens:120},cost:{amount:2}});
 expect((await read(owner)).requests).toBe(0);
 const change=db.prepare("UPDATE statistics_input_attempts SET actor=?,project=?,state=? WHERE source=? AND operation='second'");
 change.run(owner,'one','accepted',key);
 expect((await read()).requests).toBe(0);
 expect((await read(owner)).requests).toBe(0);
 change.run(other,'two','accepted',key);
 expect((await read()).requests).toBe(0);
 change.run(other,'one','requested',key);
 expect((await read()).requests).toBe(0);
 change.run(other,'one','accepted',key);
 expect((await read()).requests).toBe(2);
 db.prepare("UPDATE statistics_input_attempts SET project=NULL WHERE source=? AND operation='second'").run(key);
 expect((await read()).requests).toBe(0);
 db.prepare('UPDATE statistics_input_attempts SET project=NULL WHERE source=?').run(key);
 expect((await read()).requests).toBe(2);
 submit.run(key,'duplicate',other,'one','second',now-50);
 expect((await read()).requests).toBe(0);
});

it('recovers incomplete input evidence only for the bound user on matching account and directory receipts',async()=>{
 initAccountUsage();
 const db=getDb();
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 const {superAgentWorkspaceRoot,legacyTabStorageRoot}=await import('../src/services/tab-storage.js');
 const now=Date.now(),at=new Date(now).toISOString();
 const submit=db.prepare("INSERT INTO statistics_input_attempts VALUES(?,?,?,?,?,?,?,?)");
 const native=db.prepare("INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)");
 const add=(id:string,actor:string,dir:string,channel=false)=>{
   if(!channel)tab(id,id,actor);
   const key=channel?channelTab(id,null,actor):source('codex',id);
   submit.run(key,'op',actor,channel?null:'one','start',null,now-1,'accepted');
   for(const message of ['start','follow'])native.run(key,message,at,JSON.stringify({
     action:'input',state:'accepted',turn_id:'turn',message_id:message,client_id:message}));
   receipt(key,at,id);
   db.prepare("UPDATE statistics_receipts SET input_id='follow' WHERE source=?").run(key);
   db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at) VALUES(?,?,?,?,?,?)')
    .run('native',usageRequestKey(id),at.slice(0,10),dir,JSON.stringify({_session:id,_turn:'turn',
      input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60}),at);
   return key;
 };
 const path=join(fixture.dir,'one');
 const mine=add('mine',owner,path);
 const theirs=add('theirs',other,path);
 submit.run(theirs,'op2',other,'one','follow',null,now,'accepted');
 add('wrong',owner,path+'-other');
 add('web',owner,join(superAgentWorkspaceRoot(),'web'),true);
 add('old',owner,join(legacyTabStorageRoot(),'old','artifacts'),true);
 add('spoof',owner,join(superAgentWorkspaceRoot(),'web'),true);
 refreshDailyStatistics(db);
 const read=(actor:string)=>readDailyUserUsage(actor,'UTC',{now,groupBy:'project',admin:actor===other});
 expect((await read(owner)).usage.requests).toBe(3);
 expect((await read(other)).usage.requests).toBe(1);
 expect((await read(other)).reconciliation).toMatchObject({assigned:4,unassigned:2});
 // Another native thread in the same physical directory has no platform sender.
 const physical=join(fixture.dir,'physical');
 await mkdir(physical);await symlink(physical,path,'dir');
 const orphan=source('codex','unknown');
 receipt(orphan,at,'unknown');
 db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at) VALUES(?,?,?,?,?,?)')
   .run('native',usageRequestKey('unknown'),at.slice(0,10),physical,JSON.stringify({_session:'unknown',
     input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60}),at);
 expect((await read(other)).reconciliation).toMatchObject({projects:[{project:'one',requests:3,
   mine_usd:1,others_usd:1,pending_usd:1,total_usd:3,pending_requests:1}]});
 const personal=()=>readDailyUserUsage(other,'UTC',{now,groupBy:'project',admin:true,personal:true});
 expect((await personal()).breakdown?.rows.some(row=>row.external_usage)).toBe(false);
 db.prepare('UPDATE projects SET owner_id=? WHERE id=?').run(other,'one');
 const personalReport=await personal();
 expect(personalReport.reconciliation).toBeUndefined();
 const extra={requests:1,estimated_usd:1};
 expect(personalReport.breakdown?.rows.find(row=>row.key==='one')?.external_usage).toEqual(extra);
 const byEngine=await readDailyUserUsage(other,'UTC',{now,groupBy:'engine',admin:true,personal:true});
 expect(byEngine.breakdown?.rows.find(row=>row.key==='native')?.children.find(row=>row.key==='one')?.external_usage).toEqual(extra);
 submit.run(orphan,'conflict',owner,'one','missing',null,now-1,'requested');
 expect((await personal()).breakdown?.rows.some(row=>row.external_usage)).toBe(false);
 db.prepare("DELETE FROM statistics_input_attempts WHERE source=?").run(orphan);
 expect((await personal()).breakdown?.rows.find(row=>row.key==='one')?.external_usage).toEqual(extra);
 expect(personalReport.usage.requests).toBe(1);
 expect((await readDailyUserUsage(other,'UTC',{now,groupBy:'project',admin:false,personal:true})).breakdown?.rows.some(row=>row.external_usage)).toBe(false);
 expect((await readDailyUserUsage(other,'UTC',{now,groupBy:'project',admin:true,ranking:true})).breakdown?.rows.some(row=>row.external_usage)).toBe(false);
 db.prepare('UPDATE projects SET owner_id=? WHERE id=?').run(owner,'one');
 expect((await personal()).breakdown?.rows.some(row=>row.external_usage)).toBe(false);
 expect((await read(owner)).reconciliation).toBeUndefined();
 expect((await read(owner)).usage.requests).toBe(3);
 expect((await read(other)).usage.requests).toBe(1);
 submit.run(mine,'op2',owner,'one','follow',null,now,'requested');
 expect((await read(owner)).usage.requests).toBe(3);
 const alter=db.prepare("UPDATE statistics_input_attempts SET actor=?,state=? WHERE source=? AND operation='op2'");
 alter.run(other,'accepted',mine);
 expect((await read(owner)).usage.requests).toBe(2);
 expect((await read(other)).usage.requests).toBe(1);
 alter.run(owner,'failed',mine);
 expect((await read(owner)).usage.requests).toBe(2);
 alter.run(owner,'requested',mine);
 const insights=await import('../src/services/request-insights.js');
 const mineQuery=insights.parseInsights({scope:'mine',from:now-1,until:now+1})!;
 const mineCount=()=>insights.readInsights(mineQuery,{viewer:owner}).summary.requests;
 expect(mineCount()).toBe(3);
 db.prepare("UPDATE codex_usage_records SET total_tokens=65 WHERE event_id=unhex(?)").run(usageRequestKey('mine'));
 db.prepare("INSERT OR REPLACE INTO codex_usage_day_versions VALUES('native','*','corrected')").run();
 expect(mineCount()).toBe(2);
 expect((await read(owner)).usage.requests).toBe(2);
 const before=await read(other);
 splitStatistics(db,4);
 const sql=vi.spyOn(db,'prepare');
 try{
   expect((await read(other)).reconciliation).toEqual(before.reconciliation);
   const queries=sql.mock.calls.map(([q])=>String(q)).filter(q=>q.includes('directories AS MATERIALIZED')||q.includes('matches AS ('));
   expect(queries).toHaveLength(2);
   const steps=queries.flatMap(q=>db.prepare('EXPLAIN QUERY PLAN '+q).all({
     owner:other,start:now-1000,end:now+1000,accounts:'["native"]',paths:'{}',
   }) as {detail:string}[]);
   expect(steps.map(s=>s.detail).filter(d=>/^SCAN (f$|usage\d+\.statistics_templates)/.test(d))).toEqual([]);
 }finally{sql.mockRestore();}
});

it('groups directory users without a platform account, but keeps verified senders on shared projects',async()=>{
 {
  const {startUsageDatabase}=await import('../src/services/agents/codex/usage-database.js');
  startUsageDatabase();
 }
 const {accountCycle}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 initAccountUsage();
 const db=getDb(),checked_at='2026-12-22T13:00:00Z';
 const day={date:checked_at.slice(0,10),checked_at,timezone:'UTC',observed:9,partial:false};
 // A registration for the entire personal workspace must not rename all its projects.
 db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)')
   .run('workspace','My workspace','/home/xlli/ymchen',owner);
 const paths=['/data/alice/shared','/data/alice/docs/english','/home/bob','/home/xlli/bob/app',
   '/home/xlli','/tmp/other','/data/alice/shared','/data/bob/shared','/home/daily-other/work',
   '/home/xlli/ai_backtest','/home/xlli/ymchen/app','/home/xlli/ymchen','/home/xlli/another_project/'];
 for(const [i,cwd] of paths.entries()){
   const id='event-'+i;
   if(i===6)tab(id,id,other);
   if(i!==1)receipt(source('codex',id),checked_at,id);
   const tokens={_session:id,input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
   db.prepare("INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at) VALUES('native',?,?,?,?,?,?)")
     .run(usageRequestKey(id),day.date,cwd,'gpt-6-sol',JSON.stringify(tokens),checked_at);
 }
 refreshDailyStatistics(db);
 const users=accountCycle({account:'native',dimension:'user',day}).rows;
 expect(users.map(r=>r.name).sort()).toEqual(['alice','bob','daily-other','xlli','ymchen','未归属']);
 expect(users.find(r=>r.name==='xlli')).toMatchObject({requests:3,directory_requests:3,
   children:expect.arrayContaining([expect.objectContaining({name:'ai_backtest',requests:1})])});
 expect(users.find(r=>r.name==='ymchen')).toMatchObject({requests:2,directory_requests:2,
   children:expect.arrayContaining([expect.objectContaining({name:'ymchen',requests:1}),expect.objectContaining({name:'app',requests:1})])});
 expect(users.find(r=>r.name==='alice')).toMatchObject({requests:2,directory_requests:2});
 expect(users.find(r=>r.name==='bob')).toMatchObject({requests:3,directory_requests:3});
 expect(users.find(r=>r.name==='未归属')).toMatchObject({requests:1,unattributed:true});
 const shared=accountCycle({account:'native',dimension:'project',day}).rows.find(r=>r.name==='shared')!;
 expect(shared).toMatchObject({requests:3,directory_count:2});
 expect(shared.cwd).toBeUndefined();
 expect(shared.children!.map(r=>r.name).sort()).toEqual(['alice','bob','daily-other']);
 expect(users.find(r=>r.name==='daily-other')).toMatchObject({requests:2,directory_requests:1});
 expect(users.reduce((n,r)=>n+r.requests,0)).toBe(paths.length);
 expect(users.reduce((n,r)=>n+r.actual_quota!,0)).toBeCloseTo(9);
 // Exercise the same evidence join against published files, including a
 // verified sender whose name differs from the owner of the directory.
 const {buildRankingIndex,rankingPage}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {publishUsageIntervals}=await import('../src/services/agents/codex/usage-intervals.js');
 db.prepare("UPDATE codex_usage_dedup_events SET hour=? WHERE account='native'").run('2026-12-22T13:00:00Z');
 db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(usageIdentity(getCodexEnvironment('native')));
 db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checked_at);
 publishUsageIntervals('native');
 const index=buildRankingIndex('native',[day]);
 const read=(dimension:'user'|'project')=>rankingPage(index,{account:'native',dimension,day},false).rows;
 expect(read('user')).toEqual(users);
 expect(read('project').find(row=>row.name==='shared')).toEqual(shared);
 // A later checkpoint closes this day. Rechecking evidence must not reprice
 // an unchanged partition, but a late platform binding must still win.
 const next={...day,checked_at:'2026-12-23T13:00:00Z'};
 db.prepare("UPDATE codex_usage_status SET checked_at=? WHERE account='native'").run(next.checked_at);
 publishUsageIntervals('native');
 const closed=buildRankingIndex('native',[next]);
 // Restore the on-disk signature written before shared receipts were added.
 const previous=JSON.parse(closed.dates[day.date].signature);
 if(previous.length===8)previous.splice(2,1);
 closed.dates[day.date].signature=JSON.stringify(previous);
 const stable=buildRankingIndex('native',[next],closed);
 expect(stable.dates[day.date].orders===closed.dates[day.date].orders).toBe(true);
 tab('late-binding','event-0',other);
 const updated=buildRankingIndex('native',[next],stable);
 const after=rankingPage(updated,{account:'native',dimension:'user',day:next},false).rows;
 expect(after.find(row=>row.name==='daily-other')?.requests).toBe(3);
 expect(after.find(row=>row.name==='alice')?.requests).toBe(1);

});

it('never treats conflicting platform bindings as an external directory user',async()=>{
 const {accountCycle}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 initAccountUsage();
 const db=getDb(),checked_at='2026-12-22T13:00:00Z',id='shared-binding';
 const day={date:checked_at.slice(0,10),checked_at,timezone:'UTC',observed:1,partial:false};
 tab('one-user',id,owner);
 tab('other-user',id,other);
 receipt(source('codex',id),checked_at,id);
 const tokens={_session:id,input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
 db.prepare("INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at) VALUES('native',?,?,?,?,?,?)")
   .run(usageRequestKey(id),day.date,'/data/alice/shared','gpt-6-sol',JSON.stringify(tokens),checked_at);
 refreshDailyStatistics(db);
 expect(accountCycle({account:'native',dimension:'user',day}).rows).toMatchObject([{unattributed:true,requests:1}]);
});

it('splits daily and weekly quota by USD when users have identical request and token counts',async()=>{
 const {accountCycle}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 initAccountUsage();initAccountStatus();
 const db=getDb(),identity=usageIdentity(getCodexEnvironment('native'));
 const now=Math.floor(Date.now()/1000),checked_at=new Date(now*1000).toISOString();
 const day={date:checked_at.slice(0,10),checked_at,timezone:'UTC',partial:false,observed:6};
 db.prepare("INSERT INTO codex_account_status VALUES('native',?,?,?,NULL)").run(identity,JSON.stringify({
   account:{email:'fixture@example.invalid'},quota:{windowDurationMins:10080,resetsAt:now+86400,usedPercent:12,remainingPercent:88}
 }),checked_at);
 db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(identity);
 db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checked_at);
 db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
 for(const [id,actor,model] of [['first',owner,'gpt-6-sol'],['second',other,'gpt-6-astra']]){
   tab(id,id,actor);
   receipt(source('codex',id),checked_at,id);
   const tokens={_session:id,input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
   db.prepare("INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at) VALUES('native',?,?,?,?,?,?)")
     .run(usageRequestKey(id),day.date,'/same',model,JSON.stringify(tokens),checked_at);
 }
 refreshDailyStatistics(db);
 const users=accountCycle({account:'native',dimension:'user',day});
 expect(users.rows).toMatchObject([{name:'daily-other',requests:1,tokens:{total_tokens:60}},
   {name:'daily-owner',requests:1,tokens:{total_tokens:60}}]);
 expect(users.rows[0].estimated_usd).toBeCloseTo(users.rows[1].estimated_usd!*5,10);
 expect(users.rows[0].actual_quota).toBeCloseTo(5);
 expect(users.rows[1].actual_quota).toBeCloseTo(1);
 const weekly=accountCycle({account:'native',dimension:'user'});
 expect(weekly.rows[0].actual_quota).toBeCloseTo(10);
 expect(weekly.rows[1].actual_quota).toBeCloseTo(2);
 const projects=accountCycle({account:'native',dimension:'project'});
 expect(projects.rows).toMatchObject([{name:'same',requests:2,children:[
   {name:'daily-other',requests:1},
   {name:'daily-owner',requests:1}]}]);
 expect(projects.rows[0].children![0].actual_quota).toBeCloseTo(10);
 expect(projects.rows[0].children![0]).not.toHaveProperty('children');
 expect(weekly.rows[0]).toMatchObject({name:'daily-other',children:[{name:'same',requests:1}]});
 expect(weekly.rows[0].children![0]).not.toHaveProperty('children');

 const project=accountCycle({account:'native'}).rows[0];
 expect(project.actual_quota).toBe(12);
 for(const row of [...weekly.rows,...users.rows,project]){
   const {input,cache,output}=row.usd_breakdown!;
   expect(input+cache+output).toBeCloseTo(row.estimated_usd!,10);
 }
 expect(project.estimated_usd).toBeCloseTo(weekly.rows[0].estimated_usd!+weekly.rows[1].estimated_usd!,10);
});

it('discards temporary reset readings when the previous weekly deadline returns',async()=>{
 const {quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
 initAccountUsage();
 const at=(minute:number)=>new Date(Date.parse('2026-12-28T08:00:01Z')+minute*60000).toISOString();
 const samples=[63,64,0,64,0,64,64,0,0,1].map((used,i)=>({
   checked_at:at(i+5),email:'fixture@example.invalid',used,
   reset_at:i>=7?Date.parse(at(12))/1000+604800-11:used===0?Date.parse(at(i+5))/1000+604800:Date.parse(at(0))/1000+500000
 }));
 const read=(n:number)=>quotaSummary('native','UTC','fixture',samples.slice(0,n),at(14),[],at(14)).segments;
 expect(read(7)).toBeUndefined();
 expect(read(10)).toMatchObject([{start:'00:00',end:'08:11',quota:1},{start:'08:11',end:'08:14',quota:1}]);
});

it('splits at the reported weekly start even when old readings persist after it',async()=>{
 const {quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
 initAccountUsage();
 const at=(minute:number)=>new Date(Date.parse('2026-12-29T07:00:00Z')+minute*60000).toISOString();
 const reset=Date.parse(at(29))+32000,week=604800,old=reset/1000+week-86400;
 const samples=[25,26,0,0,26,26,26,0,0].map((used,i)=>({
   checked_at:at(i+25),email:'fixture@example.invalid',used,
   reset_at:i>=7?reset/1000+week:used===0?Date.parse(at(i+25))/1000+week:old
 }));
 const read=()=>quotaSummary('native','UTC','fixture',samples,at(33),[],at(33));
 expect(read().segments).toMatchObject([
   {start:'00:00',end:'07:29',quota:1},{start:'07:29',start_ms:reset,end:'07:33',quota:0}
 ]);
 expect(read().range.observed).toBe(1);
 samples[7].reset_at=samples[8].reset_at=old;
 expect(read().segments).toBeUndefined();
});

it('counts both sides of a same-day reset for today but only post-reset receipts for the cycle',async()=>{
 const {accountCycle}=await import('../src/services/agents/codex/account-cycle.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {computeIntervals,quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
 initAccountUsage();initAccountStatus();
 const db=getDb(),identity=usageIdentity(getCodexEnvironment('native'));
 const date='2026-12-28',at=(minute:string)=>date+'T07:'+minute+':00.000Z';
 const reset=Date.parse(at('07'))/1000,next=reset+604800,email='fixture@example.invalid';
 const samples=['01','06','07','12'].map((minute,i)=>({checked_at:at(minute),email,reset_at:i<2?reset:next,used:[80,83,0,2][i]}));
 const intervals=[...computeIntervals(samples,[],at('12'),'UTC')];
 expect(intervals.map(item=>item.change)).toEqual([3,null,2]);
 const observed=intervals.flatMap(item=>item.hours).reduce((sum,[,value])=>sum+value,0);
 expect(observed).toBe(5);
 const split=quotaSummary('native','UTC',identity,samples,at('12'),[],at('12')).segments;
 expect(split).toMatchObject([{start:'00:00',end:'07:07',quota:3},{start:'07:07',end:'07:12',quota:2}]);
 expect(quotaSummary('native','UTC',identity,samples.slice(0,3),at('07'),[],at('07')).segments?.[1].quota).toBeNull();
 expect(quotaSummary('native','UTC',identity,samples.slice(0,2),at('06'),[],at('06')).segments).toBeUndefined();
 db.prepare("INSERT INTO codex_account_status VALUES('native',?,?,?,NULL)").run(identity,JSON.stringify({
   account:{email},quota:{windowDurationMins:10080,resetsAt:next,usedPercent:2,remainingPercent:98}
 }),at('12'));
 db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(identity);
 db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(at('12'));
 db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
 for(const minute of ['05','07','11']){
   const tokens={input_tokens:50,cached_input_tokens:25,output_tokens:10,total_tokens:60};
   db.prepare("INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at) VALUES('native',?,?,?,'gpt-6-sol',?,?)")
     .run(minute,date,'/same',JSON.stringify(tokens),at(minute));
 }
 const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(at('12')));
 try{
   const query={account:'native',dimension:'user' as const};
   expect(accountCycle(query)).toMatchObject({cycle:{start_at:at('07')},rows:[{requests:2,actual_quota:2}]});
   const {buildRankingIndex,rankingPage}=await import('../src/services/agents/codex/account-cycle.js');
   const day={date,observed,timezone:'UTC',checked_at:at('12'),partial:false,quota_segments:split};
   const index=buildRankingIndex('native',[day]);
   expect(rankingPage(index,{...query,day},false)).toMatchObject({rows:[{requests:3,actual_quota:5}],
     quota_segments:[{rows:[{requests:1,actual_quota:3}]},{rows:[{requests:2,actual_quota:2}]}]});
   expect(accountCycle({...query,day}))
     .toMatchObject({rows:[{requests:3,actual_quota:5}]});
 }finally{clock.mockRestore();}
});

it('uses one period USD denominator across jump, flat and pending intervals for daily totals, project splits and conversation boundaries',async()=>{
 vi.stubEnv('TZ','UTC');
 const {initModelPricing,refreshModelPricing,pricingSources}=await import('../src/services/agents/model-pricing.js');
 const {publishUsageIntervals}=await import('../src/services/agents/codex/usage-intervals.js');
 const {usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {agentContext}=await import('../src/services/agents/index.js');
 const {nativeBoundaryUsage}=await import('../src/services/conversation-boundary-usage.js');
 initAccountUsage();initAccountStatus();
 const db=getDb(),identity=usageIdentity(getCodexEnvironment('native'));
 const day='2027-01-01', time=(minute:string)=>day+'T08:'+minute+':00.000Z',end=time('20');
 db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run('native',identity);
 db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run('native',time('15'));
 for(const [i,minute] of ['05','10','15','20'].entries())db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)')
   .run('native',identity,'test@example.invalid',time(minute),2000000000,[0,4,4,8][i]);
 const session=tab('first','first',other);
 tab('second','second',other,'codex','two');
 const first=source('codex','first'),second=source('codex','second');
 const cost={unit:'credits',amount:50,complete:true};
 for(const [id,minute] of [['first','06'],['outside','07'],['second','11'],['pending','16']]){
   if(id!=='outside')receipt(id==='first'?first:second,time(minute),id,id==='first'?{cost}:{});
   const tokens={input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60,_session:id==='pending'?'second':id};
   db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('native',usageRequestKey(id),day,id==='first'?'/one':'/test','gpt-6.1-sol',null,JSON.stringify(tokens),day+'T08:00:00+00:00',time(minute));
 }
 initModelPricing();
 // The main thread uses the fixture clock while the reader worker uses wall time.
 // Publish the same tariff before either thread reads the receipt.
 await refreshModelPricing(async url=>String(url)===pricingSources.openai
   ?new Response('### Standard pricing data\n| gpt-6.1-sol | $2 | $10 | $0.10 |')
   :new Response(null,{status:404}),undefined,Date.parse(time('00')));
 db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(end);
 db.prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
 db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
 db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day,usageTimezone());
 publishUsageIntervals('native');
 const app=Fastify();
 try{
   await usageReports.refreshUsageReports();
   const report=await usageReports.readUsageReport(usageReports.usageReportTarget(['native'],false),'day');
   expect(report.rows.reduce((sum,row)=>sum+(row.actual_quota??0),0)).toBeCloseTo(4);
   app.addHook('onRequest',authHook);
   await app.register(authRoutes,{prefix:'/api'});
   const {codexEnvironmentRoutes}=await import('../src/routes/codex-environments.js');
   await app.register(codexEnvironmentRoutes,{prefix:'/api'});
   const queries=await import('../src/services/usage-queries.js');
   const stop=queries.startUsageQueries();
   const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(end));
   try{
     const ranking=(to:string)=>app.inject({url:'/api/codex/environments/native/insights?dimension=user&from='+day+'&to='+to,
       headers:{cookie:'agentmanager_session='+createSession(other)}});
     expect((await ranking('2027-01-02')).statusCode).toBe(400);
     // A newly scanned request must not run ahead of the published project report.
     db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at)
       VALUES('native','later',?,'/test','gpt-6.1-sol',?,?)`)
       .run(day,JSON.stringify({input_tokens:50,cached_input_tokens:25,output_tokens:10,total_tokens:60}),time('21'));
     const result=await ranking(day);
     db.prepare("DELETE FROM codex_usage_dedup_events WHERE event_key='later'").run();
     expect(result.statusCode,result.body).toBe(200);
     expect(result.json().usage).toMatchObject({dimension:'user',observed:4,partial:true,total_rows:2,
       rows:[{name:'daily-other',requests:3,tokens:{total_tokens:180},actual_quota:expect.closeTo(3,10),
         children:[{name:'test',requests:2,actual_quota:expect.closeTo(2,10)},{name:'one',requests:1,actual_quota:expect.closeTo(1,10)}]},
         {name:'未归属',requests:1,tokens:{total_tokens:60},actual_quota:expect.closeTo(1,10)}]});
     const url='/api/auth/me/daily-usage?timezone=UTC';
     const fetchAs=(id:string)=>app.inject({url,headers:{cookie:'agentmanager_session='+createSession(id)}});
     expect((await fetchAs(other)).json()).toMatchObject({estimated_quota_percent:expect.closeTo(3,10)});
     expect((await fetchAs(owner)).json()).toMatchObject({estimated_quota_percent:null});
     expect((await app.inject({url})).statusCode).toBe(401);
     const options={now:Date.parse(end),groupBy:'engine' as const,admin:true};
     expect(await queries.queryDailyUsage(other,'UTC',options)).toEqual(await readDailyUserUsage(other,'UTC',options));
   }finally{clock.mockRestore();await stop();}
   const read=()=>readDailyUserUsage(other,'UTC',{now:Date.parse(end),groupBy:'engine'});
   const data=await read();
   expect(data.estimated_quota_percent).toBeCloseTo(3);
   const engine=data.breakdown?.rows.find(row=>row.key==='native');
   expect(engine?.estimated_quota_percent).toBeCloseTo(3);
   expect(engine?.children.find(row=>row.key==='one')?.estimated_quota_percent).toBeCloseTo(1);
   expect(engine?.children.find(row=>row.key==='two')?.estimated_quota_percent).toBeCloseTo(2);
   // The real matched share moves with the project, including receipts in flat intervals.
   db.prepare("UPDATE sessions SET project_id=NULL WHERE id='first'").run();
   db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id,session_id)
     VALUES('quota-web',?,'manager:quota','quota','first')`).run(other);
   const regrouped=(await read()).breakdown!.rows.find(row=>row.key==='native')!;
   expect(regrouped.children.find(row=>row.name==='superAgent')?.estimated_quota_percent).toBeCloseTo(1);
   expect(regrouped.children.find(row=>row.name==='two')?.estimated_quota_percent).toBeCloseTo(2);
   expect(regrouped.usage).toEqual(engine!.usage);
   db.prepare("UPDATE sessions SET project_id='one' WHERE id='first'").run();
   const boundary=()=>nativeBoundaryUsage(agentContext(session),[Number.MAX_SAFE_INTEGER]);
   expect((await boundary())?.get(Number.MAX_SAFE_INTEGER)?.estimated_quota_percent).toBeCloseTo(1);
   db.prepare('UPDATE codex_usage_records SET total_tokens=61 WHERE account=? AND event_id=unhex(?)').run('native',usageRequestKey('first'));
   expect((await read()).estimated_quota_percent).toBeCloseTo(2);
   expect((await boundary())?.get(Number.MAX_SAFE_INTEGER)?.estimated_quota_percent).toBeNull();
   db.prepare('UPDATE codex_usage_records SET total_tokens=60 WHERE account=? AND event_id=unhex(?)').run('native',usageRequestKey('first'));
   const {beginSessionAction}=await import('../src/services/session-statistics.js');
   beginSessionAction({...sessionAgentContext(session),actorUserId:other},'input',{client_id:'verified'})('accepted');
   db.prepare('UPDATE statistics_input_attempts SET started=? WHERE source=?').run(Date.parse(time('05')),first);
   // A later terminal input on a tracked source is outside this user’s share.
   expect((await read()).estimated_quota_percent).toBeCloseTo(2);
   db.prepare("INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)").run(first,'msg',time('05'),
    JSON.stringify({action:'input',state:'accepted',turn_id:'turn',client_id:'verified',message_id:'msg'}));
   db.prepare('UPDATE statistics_receipts SET input_id=? WHERE source=?').run('msg',first);
   expect((await read()).estimated_quota_percent).toBeCloseTo(3);
   beginSessionAction({...sessionAgentContext(session),actorUserId:other},'input',{client_id:'followup'})('accepted');
   db.prepare("INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)").run(first,'more',time('06'),
    JSON.stringify({action:'input',state:'accepted',turn_id:'turn',client_id:'followup',message_id:'more'}));
   expect((await read()).estimated_quota_percent).toBeCloseTo(3);
   const {accountSources}=await import('../src/services/agents/codex/usage-sources.js');
   expect(accountSources('native',240)?.platform).toBe(60);
   db.prepare("UPDATE codex_usage_records SET cwd=?,metadata=json_set(metadata,'$._turn','turn') WHERE event_id=unhex(?)").run(join(fixture.dir,'one'),usageRequestKey('first'));
   db.prepare("UPDATE statistics_input_attempts SET state='requested' WHERE source=? AND client='followup'").run(first);
   const recovered=await read();
   expect(recovered.estimated_quota_percent).toBeCloseTo(3);
   expect(recovered.breakdown!.rows.find(row=>row.key==='native')?.children.find(row=>row.key==='one')?.estimated_quota_percent).toBeCloseTo(1);
   expect(accountSources('native',240)?.platform).toBe(0);
   db.prepare("UPDATE statistics_input_attempts SET state='accepted' WHERE source=? AND client='followup'").run(first);
   db.prepare("UPDATE statistics_input_attempts SET actor=? WHERE source=? AND client='followup'").run(owner,first);
   expect((await read()).estimated_quota_percent).toBeCloseTo(2);
   expect(accountSources('native',240)?.platform).toBe(0);
   db.prepare("UPDATE statistics_input_attempts SET actor=? WHERE source=? AND client='followup'").run(other,first);
   const original=db.prepare("SELECT shape FROM statistics_templates WHERE id=(SELECT template FROM statistics_receipts WHERE source=?)").pluck().get(first);
   db.prepare("UPDATE statistics_templates SET shape=json_set(shape,'$.cost.unit','USD','$.cost.basis','api') WHERE id=(SELECT template FROM statistics_receipts WHERE source=?)").run(first);
   expect((await read()).estimated_quota_percent).toBeCloseTo(2);
   splitStatistics(db,4);
   const sql=vi.spyOn(db,'prepare');
   try{
     const {prepareDailyUsage}=await import('../src/services/user-daily-usage.js');
     const plans=()=>sql.mock.calls.filter(([q])=>String(q).includes('FROM eligible s CROSS JOIN'));
     prepareDailyUsage(db);
     expect(plans()).toHaveLength(1);
     const summary=()=>readDailyUserUsage(other,'UTC',{now:Date.parse(end)});
     expect((await summary()).estimated_quota_percent).toBeCloseTo(2);
     const shard=statisticsSchema(db,first);
     db.prepare(`UPDATE ${shard}.statistics_templates SET shape=? WHERE id=(SELECT template FROM ${shard}.statistics_receipts WHERE source=?)`)
       .run(original,first);
     expect((await summary()).estimated_quota_percent).toBeCloseTo(3);
     expect(plans()).toHaveLength(1);
     expect((await read()).estimated_quota_percent).toBeCloseTo(3);
     const statement=plans()[0]?.[0];
     expect(statement).toBeDefined();
     const steps=db.prepare('EXPLAIN QUERY PLAN '+statement).all({
       account:'native',identity,published:end,owner:other,rate:'test',start:Date.parse(time('00')),end:Date.parse(end),
     }) as {detail:string}[];
     expect(steps.map(step=>step.detail).filter(d=>/^SCAN (price\b|usage\d+\.statistics_templates)/.test(d))).toEqual([]);
   }finally{sql.mockRestore();}
 }finally{await app.close();await usageReports.stopUsageReports();}
},30000);

// A verified projectless platform conversation is a virtual project, even when
// the Engine has no matching ledger or the session has since changed Engines.
function channelTab(id:string, channel:string|null, user:string, agent='codex', bound=true) {
  const db=getDb();
  tab(id,id,user,agent);
  db.prepare('UPDATE sessions SET project_id=NULL WHERE id=?').run(id);
  if(channel) db.prepare('INSERT OR IGNORE INTO platform_ai_channels(id,name,kind) VALUES(?,?,?)').run(channel,'private bot',channel);
  db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,session_id,title)
    VALUES(?,?,?,?,?,?,'private chat')`).run(id,user,channel,channel?id:'manager:'+id,'private recipient',id);
  if(bound)recordSessionBinding(getSession(id)!,id,null);
  return source(agent,id);
}

it.each(['codex','claude'])('attributes verified %s superAgent requests across dimensions, retained bindings and daily rollups',async agent=>{
  const db=getDb(), at='2026-12-26T01:00:00.000Z', now=Date.parse(at);
  const web=channelTab('private-web',null,other,agent);
  const qq=channelTab('private-qq','qq',other,agent,false);
  const work=channelTab('private-work','wecom_bot',other,agent);
  const foreign=channelTab('private-foreign','qq',owner,agent);
  receipt(foreign,at,'foreign',{model:'foreign-model'});
  receipt(web,at,'old',{model:'astra'});
  receipt(qq,at,'qq',{model:'luna'});
  receipt(work,at,'work',{model:'luna'});
  receipt(web,at,'copy',{inherited:true});
  db.prepare("UPDATE sessions SET native_session_id='replacement' WHERE id='private-web'").run();
  if(agent==='codex'){
    initAccountUsage();
    for(const [id,native,folder] of [['old','private-web','tab-memory/private-web/artifacts'],['work','private-work','workspaces/private-work']]){
      db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at) VALUES(?,?,?,?,?,?)')
        .run('native',createHash('sha256').update(JSON.stringify(['request',id])).digest('hex'),at.slice(0,10),
          join(fixture.dir,folder),JSON.stringify({_session:native}),at);
    }
    const child=source(agent,'child');
    db.prepare('INSERT INTO statistics_native_parents VALUES(?,?,?)').run(child,web,'private-web');
    receipt(child,at,'fresh',{model:'astra'});
  }
  const total=agent==='codex'?4:3;
  for(const groupBy of ['project','engine','model'] as const){
    if(groupBy==='engine')refreshDailyStatistics(db);
    const data=await readDailyUserUsage(other,'UTC',{now,groupBy,admin:true});
    const projects=groupBy==='project'?data.breakdown!.rows:data.breakdown!.rows.flatMap(row=>row.children);
    expect(projects.map(p=>p.name)).toEqual(groupBy==='model'?['superAgent','superAgent']:['superAgent']);
    expect(data.usage).toMatchObject({requests:total,tokens:{total_tokens:total*60},tool_calls:total*2});
    expect(data.reconciliation).toMatchObject({assigned:total+1,missing_project:0,inherited:1});
    expect(JSON.stringify(data)).not.toMatch(/private|foreign-model|tab-memory|workspaces|manager:/);
    expect(projects.flatMap(p=>p.channels!).map(c=>c.name).sort()).toEqual(['网页 superAgent','QQ','企微'].sort());
    for(const project of projects){
      expect(project.key).toBe('virtual:superAgent');
      expect(project.children.reduce((n,g)=>n+g.usage.requests,0)).toBe(project.usage.requests);
      expect(project.channels!.reduce((n,g)=>n+g.usage.requests,0)).toBe(project.usage.requests);
      for(const channel of project.channels!)expect(channel.children.reduce((n,g)=>n+g.usage.requests,0)).toBe(channel.usage.requests);
    }
  }
  const member=await readDailyUserUsage(owner,'UTC',{now,groupBy:'project'});
  expect(member.breakdown?.rows).toMatchObject([{name:'superAgent',usage:{requests:1},channels:[{name:'QQ'}]}]);
  expect(member.reconciliation).toBeUndefined();
});

it('keeps real projects and ambiguous, unbound or foreign channel identities out of superAgent',async()=>{
  const db=getDb(),at='2026-12-26T02:00:00.000Z',now=Date.parse(at);
  for(const id of ['removed','foreign','ambiguous','ordinary']){
    const key=channelTab(id,'qq',owner,'codex',id!=='ambiguous');
    receipt(key,at,id);
  }
  db.prepare("UPDATE platform_ai_conversations SET session_id=NULL WHERE id='removed'").run();
  db.prepare("UPDATE platform_ai_conversations SET user_id=? WHERE id='foreign'").run(other);
  db.prepare("UPDATE sessions SET project_id='one' WHERE id='ordinary'").run();
  db.prepare("INSERT INTO session_tab_usage_sources(tab_id,source,owner_id) VALUES('second',?,?)").run(factId('codex','native','ambiguous'),owner);
  const result=await readDailyUserUsage(owner,'UTC',{now,groupBy:'project',admin:true});
  expect(result.breakdown?.rows.map(p=>[p.name,p.usage.requests])).toEqual([['未归属项目',3],['one',1]]);
  expect(result.reconciliation).toMatchObject({assigned:4,missing_project:3});
});

it.each(['codex','claude'])('splits %s daily channel totals by visible sidebar names without leaking revoked chats',async agent=>{
  const db=getDb(),at='2026-12-26T01:00:00.000Z',now=Date.parse(at);
  for(const [id,name] of [['hidden-a','平台'],['hidden-b','JIRA'],['hidden-c','JIRA']]){
    const key=channelTab(id,null,owner,agent);
    db.prepare('INSERT INTO platform_ai_channel_tabs(id,user_id,conversation_id,name) VALUES(?,?,?,?)').run(id,owner,id,name);
    receipt(key,at,id,{model:'astra'});
  }
  const chat=channelTab('hidden-chat','qq',owner,agent);
  db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,user_id,external_user_id) VALUES('bind','qq',?,'private recipient')").run(owner);
  db.prepare("INSERT INTO platform_ai_channel_tabs(id,user_id,channel_id,name) VALUES('bot',?,'qq','工作机器人')").run(owner);
  db.prepare("UPDATE platform_ai_conversations SET title='运维' WHERE id='hidden-chat'").run();
  receipt(chat,at,'chat',{model:'astra'});
  const read=async(groupBy:'model'|'engine'|'project')=>{
    const data=await readDailyUserUsage(owner,'UTC',{now,groupBy});
    expect(JSON.stringify(data)).not.toMatch(/hidden-|private recipient|private bot|manager:/);
    expect(data.usage.requests).toBe(4);
    const root=data.breakdown!.rows[0];
    return (groupBy==='project'?root:root.children[0]).channels!;
  };
  for(const groupBy of ['engine','project','model'] as const){
    const channels=await read(groupBy);
    const web=channels.find(c=>c.key==='web')!;
    expect(web.agents?.map(a=>a.name).sort()).toEqual(['JIRA (1)','JIRA (2)','平台']);
    expect(new Set(web.agents!.map(a=>a.key)).size).toBe(3);
    for(const row of web.agents!) expect(row.children[0].usage.requests).toBe(1);
    expect(web.usage.requests).toBe(3);
    expect(channels.find(c=>c.key==='qq')?.agents).toMatchObject([{name:'工作机器人 / 运维',usage:{requests:1}}]);
    refreshDailyStatistics(db);
  }
  db.prepare("UPDATE platform_ai_channel_tabs SET name='巡检' WHERE id='hidden-b'").run();
  db.prepare("DELETE FROM platform_ai_bindings WHERE id='bind'").run();
  const renamed=await read('project');
  expect(renamed.find(c=>c.key==='web')?.agents?.map(a=>a.name).sort()).toEqual(['JIRA','巡检','平台']);
  expect(JSON.stringify(renamed)).not.toMatch(/运维|工作机器人/);
  db.prepare('DELETE FROM rbac_user_roles WHERE user_id=?').run(owner);
  const restricted=await read('project');
  expect(JSON.stringify(restricted)).not.toMatch(/巡检|JIRA|工作机器人|运维/);
  expect(restricted.every(c=>!c.agents)).toBe(true);
});
it('keeps daily and tab aggregation off the request connection and observes commits',async()=>{
  const session=tab('usage-worker','native-worker',owner);
  const key=source('codex','native-worker');
  const now=Date.now(),at=new Date(now).toISOString();
  receipt(key,at,'first');
  const options={now,groupBy:'project' as const};
  const expected=await readDailyUserUsage(owner,'UTC',options);
  const tabExpected=readTabUsage(session);
  const prepare=vi.spyOn(getDb(),'prepare');
  const service=await import('../src/services/usage-queries.js');
  const stop=service.startUsageQueries();
  try{
    const daily=()=>service.queryDailyUsage(owner,'UTC',options);
    const first=daily(),second=daily();
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(await service.queryTabUsage(session)).toEqual(tabExpected);
    expect(prepare.mock.calls.filter(([sql])=>/tab_usage_aggregate|RECURSIVE tabs\(id\)|statistics_daily/.test(sql))).toHaveLength(0);
    receipt(key,at,'second');
    expect((await daily()).usage.requests).toBe(2);
    expect((await service.queryDailyUsage(other,'UTC',{now,admin:true})).usage.requests).toBe(0);
    const pressure=Array.from({length:33},(_,i)=>service.queryDailyUsage(owner,'UTC',{now:now+i}));
    // Dispatch before yielding. All daily slots are still occupied.
    const list=Promise.allSettled([service.querySessionListUsage([session])]);
    await expect(pressure[32]).rejects.toMatchObject({statusCode:503});
    expect(await service.queryTabUsage(session)).toEqual(tabExpected);
    await Promise.all(pressure.slice(0,32));
    const [result]=await list;
    expect(result.status).toBe('fulfilled');
    if(result.status==='fulfilled')expect(result.value.get(session.id)?.requests).toBe(2);
    const pending=daily();
    getDb().prepare("UPDATE users SET disabled=1 WHERE id=?").run(owner);
    await expect(pending).rejects.toMatchObject({statusCode:403});
  }finally{
    prepare.mockRestore();
    await stop();
  }
},15000);

it('precompiles the sharded summary without reading receipts and reuses it across users and writes',async()=>{
 tab('prepared','prepared',owner);
 const key=source('codex','prepared'),db=getDb(),at='2026-11-01T17:20:00.000Z';
 receipt(key,at,'first');
 splitStatistics(db,4);
 const {prepareDailyUsage}=await import('../src/services/user-daily-usage.js');
 const sql=vi.spyOn(db,'prepare');
 try {
   prepareDailyUsage(db);
   const summaryPlans=()=>sql.mock.calls.filter(([query])=>String(query).includes('credited AS MATERIALIZED'));
   expect(summaryPlans()).toHaveLength(1);
   const options={now:Date.parse(at)};
   expect((await readDailyUserUsage(owner,'UTC',options)).usage.requests).toBe(1);
   receipt(key,at,'second');
   expect((await readDailyUserUsage(owner,'UTC',options)).usage.requests).toBe(2);
   expect((await readDailyUserUsage(other,'UTC',options)).usage.requests).toBe(0);
   expect(summaryPlans()).toHaveLength(1);
 } finally {sql.mockRestore();}
});

it('shares the same verified reconciliation across dimensions only until a write or day change', async () => {
  const now = Date.parse('2026-12-01T12:00Z');
  const first = await readDailyUserUsage(other,'UTC',{now,admin:true,groupBy:'engine'});
  expect(first.reconciliation).toBeDefined();
  const regrouped = await readDailyUserUsage(other,'UTC',{now,admin:true,groupBy:'project'});
  expect(regrouped.reconciliation).toBe(first.reconciliation);
  expect(regrouped.breakdown?.dimensions[0]).toBe('project');
  expect((await readDailyUserUsage(other,'UTC',{now,groupBy:'model'})).reconciliation).toBeUndefined();
  expect((await readDailyUserUsage(other,'UTC',{now:now+86400000,admin:true,groupBy:'model'})).reconciliation)
    .not.toBe(first.reconciliation);
  tab('unrelated','new-thread',owner);
  expect((await readDailyUserUsage(other,'UTC',{now,admin:true,groupBy:'model'})).reconciliation)
    .not.toBe(first.reconciliation);
});

it('shares daily totals between the label and breakdowns only while the same user snapshot is valid', async()=>{
 const facts=await import('../src/services/daily-usage-facts.js');
 tab('regroup','regroup',owner);
 const key=source('codex','regroup'),at='2026-11-01T17:20:00.000Z',now=Date.parse(at);
 receipt(key,at,'one');
 const statements=vi.spyOn(facts,'dailyStatement');
 const totals=()=>statements.mock.calls.filter(([,sql])=>sql.includes('AS credit_engines')).length;
 try {
   for(const groupBy of [undefined,'engine','project','model'] as const){
     expect((await readDailyUserUsage(owner,'UTC',{now,groupBy})).usage.requests).toBe(1);
   }
   expect(totals()).toBe(1);
   expect((await readDailyUserUsage(other,'UTC',{now,groupBy:'model'})).usage.requests).toBe(0);
   receipt(key,at,'two');
   expect((await readDailyUserUsage(owner,'UTC',{now,groupBy:'project'})).usage.requests).toBe(2);
   expect(totals()).toBe(3);
 }finally{statements.mockRestore();}
});

it('reuses the closed day when the current quota window moves forward at zero',async()=>{
 (await import('../src/services/agents/codex/usage-database.js')).startUsageDatabase();
 vi.stubEnv('TZ','UTC');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {buildRankingIndex}=await import('../src/services/agents/codex/account-cycle.js');
 initAccountUsage();initAccountStatus();
 const db=getDb(),identity=usageIdentity(getCodexEnvironment('native'));
 const date='2026-12-27',checked_at='2026-12-28T08:00:01.000Z';
 const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(checked_at));
 try{
  db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(identity);
  db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checked_at);
  db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
  const status=(seconds:number)=>db.prepare("INSERT OR REPLACE INTO codex_account_status VALUES('native',?,?,?,NULL)").run(identity,JSON.stringify({
   account:{email:'fixture@example.invalid'},quota:{windowDurationMins:10080,resetsAt:Date.now()/1000+604800-seconds,usedPercent:0,remainingPercent:100}
  }),checked_at);
  const at=date+'T20:00:00Z';
  const tokens={input_tokens:10,cached_input_tokens:0,output_tokens:5,total_tokens:15};
  db.prepare("INSERT INTO codex_usage_dedup_events VALUES('native','event',?,'/app','gpt-6-sol',NULL,NULL,?,?,?)")
    .run(date,JSON.stringify({...tokens,_session:'existing'}),at,at);
  tab('existing','existing',owner);
  const days=[{date,checked_at,timezone:'UTC',observed:2,partial:false}];
  status(70);
  const first=buildRankingIndex('native',days);
  status(10);
  const moved=buildRankingIndex('native',days,first);
  expect(moved.cycle.flat.cycle?.start_at).not.toEqual(first.cycle.flat.cycle?.start_at);
  expect(moved.cycle.flat.rows).toEqual([]);
  expect(moved.dates[date].orders).toBe(first.dates[date].orders);
  const detailed=buildRankingIndex('native',days);
  const key=source('codex','unrelated');
  receipt(key,at,'unrelated');
  refreshDailyStatistics(db);
  tab('unrelated-tab','unrelated',other);
  const unrelated=buildRankingIndex('native',days,detailed);
  expect(unrelated.dates[date].orders).toEqual(detailed.dates[date].orders);
  receipt(source('codex','existing'),at,'existing');
  refreshDailyStatistics(db);
  const affected=buildRankingIndex('native',days,unrelated);
  expect(affected.dates[date].orders).not.toBe(unrelated.dates[date].orders);
 }finally{clock.mockRestore();vi.unstubAllEnvs();}
});

it('rechecks sender bindings and corrected receipts while appending to a warm account day',async()=>{
 const {engine}=await import('../src/services/agents/usage-native.js');
 const {buildRankingIndex,rankingPage}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 vi.stubEnv('TZ','UTC');
 vi.useFakeTimers({toFake:['Date']});
 vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
 const account='native',date='2026-12-24',checked_at=date+'T12:00:00Z',at=date+'T10:00:00Z';
 const db=getDb();
 try{
  initAccountUsage();
  db.prepare('INSERT INTO codex_usage_sources VALUES(?,?)').run(account,usageIdentity(getCodexEnvironment(account)));
  db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,checked_at);
  db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,date,'UTC');
  const day={date,checked_at,timezone:'UTC',observed:4,partial:false};
  const add=(id:string)=>{
   const key=source('codex',id);
   receipt(key,at,id);
   const tokens={_session:id,_timezone:'UTC',input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
   db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?)')
    .run(account,usageRequestKey(id),date,'/data/alice/shared','gpt-6-sol',JSON.stringify(tokens),at,at);
   refreshDailyStatistics(db);
   return key;
  };
  const first=add('first');
  let prior:ReturnType<typeof buildRankingIndex>|undefined;
  const read=(expectedReuse=0)=>{
   prior=buildRankingIndex(account,[day],prior);
   const rows=rankingPage(prior,{account,dimension:'user',day},false).rows;
   const fresh=buildRankingIndex(account,[day]);
   expect(rows).toEqual(rankingPage(fresh,{account,dimension:'user',day},false).rows);
   return rows;
  };
  add('second');
  expect(read()).toMatchObject([{name:'alice',requests:2}]);
  expect(read(2)).toMatchObject([{name:'alice',requests:2}]);
  add('third');
  expect(read(2)).toMatchObject([{name:'alice',requests:3}]);
  tab('late','first',other);
  expect(read().find(r=>r.name==='daily-other')?.requests).toBe(1);
  db.prepare('UPDATE statistics_receipts SET total_tokens=80 WHERE source=?').run(first);
  expect(read().find(r=>r.name==='daily-other')).toBeUndefined();
  expect(read(3).find(r=>r.unattributed)?.requests).toBe(1);
 }finally{vi.useRealTimers();}
});

it('limits the sharded sender check to active account sessions and tracks late binding changes',async()=>{
 const {accountSenderVersions,accountSenders}=await import('../src/services/agents/codex/daily-ledger.js');
 const db=getDb(),at='2026-12-28T12:00:00Z',now=Date.parse(at);
 initAccountUsage();
 for(const native of ['first','elsewhere','old']){
  const key=source('codex',native);
  receipt(key,native==='old'?'2026-10-01T12:00:00Z':at,native);
 }
 refreshDailyStatistics(db);
 splitStatistics(db,4);
 const bind={account:'native',start:now-86400000,end:now+86400000,receiptStart:now-1000,receiptEnd:now+86400000,
  sessions:JSON.stringify(['first','old','first',null])};
 const query=accountSenderVersions(db);
 const versions=()=>db.prepare(query).all(bind) as {id:string;version:string}[];
 const before=versions();
 expect(before.map(r=>r.id)).toEqual(['first']);
 tab('new-binding','first',other);
 expect(versions()[0].version).not.toBe(before[0].version);
 const sql=accountSenders(db,true,true)+' SELECT * FROM senders UNION ALL SELECT native_id,NULL,NULL FROM platform_sessions';
 for(const q of [query,sql]){
  const plan=(db.prepare('EXPLAIN QUERY PLAN '+q).all(bind) as {detail:string}[]).map(r=>r.detail);
  expect(plan.filter(line=>/SCAN usage\d+\.(statistics_report_versions|session_statistics_sources|session_statistics_events)/.test(line))).toEqual([]);
 }
});

it('serves personal usage across workers when only the server has subscription models', async()=>{
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
  const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
  const balance=await import('../src/services/agents/codex/engine-balance.js');
  const {subscriptionAccounts}=await import('../src/services/agents/codex/subscription.js');
  const {startUsageQueries}=await import('../src/services/usage-queries.js');
  initAccountUsage();
  initAccountStatus();
  const db=getDb(),at=new Date().toISOString();
  db.prepare("INSERT INTO codex_account_status VALUES('native',?,?,?,NULL)").run(
    usageIdentity(getCodexEnvironment('native')),
    JSON.stringify({official_subscription:true,account:{email:'fixture@example.invalid'}}),at);
  const env='claude-provider:_codex__sub_native';
  tab('shared','shared-thread',other,'claude','one',env);
  receipt(source('claude','shared-thread',env),at,'shared-receipt');
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(authRoutes,{prefix:'/api'});
  const read=(user:string,group='')=>app.inject({
    url:'/api/auth/me/daily-usage?timezone=Asia%2FShanghai'+(group?'&view=personal&group_by='+group:''),
    headers:{cookie:'agentmanager_session='+createSession(user)},
  });
  const stop=startUsageQueries();
  try {
    const catalog=vi.spyOn(balance,'cachedEngineModelCatalog').mockReturnValue({
      state:'ready',checked_at:at,default_model:'test',
      models:[{model:'test',name:'test',description:'',defaultEffort:'high',efforts:[{value:'high',description:''}]}],
    });
    expect(subscriptionAccounts(other)).toHaveLength(1);
    for(const group of ['engine','','model','project']){
      const response=await read(other,group);
      expect(response.statusCode).toBe(200);
      expect(response.json().usage).toMatchObject({requests:1,tokens:{total_tokens:60}});
      if(group==='engine')expect(response.json().breakdown.rows).toContainEqual(
        expect.objectContaining({key:env,usage:expect.objectContaining({requests:1})}));
    }
    catalog.mockRestore();
    expect(subscriptionAccounts(other)).toHaveLength(0);
    expect((await read(owner,'engine')).body).toContain(env);
    db.prepare("INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES('native',?,0)").run(owner);
    const restricted=await read(owner,'engine');
    expect(restricted.statusCode).toBe(200);
    expect(restricted.body).not.toContain(env);
    expect(restricted.json().usage.requests).toBe(0);
  } finally {
    await stop();
    await app.close();
  }
},15000);

it('rebuilds historical rankings without reopening daily partitions for interleaved sessions',async()=>{
 const {buildRankingIndex,rankingPage,accountCycle}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 vi.stubEnv('TZ','Asia/Taipei');
 vi.useFakeTimers({toFake:['Date']});
 const checked_at='2026-12-24T04:00:00.000Z',account='native',timezone='Asia/Taipei';
 vi.setSystemTime(new Date(checked_at));
 const days=Array.from({length:8},(_,i)=>({date:'2026-12-'+(18-i),checked_at,timezone,observed:4,partial:false}));
 try{
  initAccountUsage();
  const db=getDb();
  db.prepare('INSERT INTO codex_usage_sources VALUES(?,?)').run(account,usageIdentity(getCodexEnvironment(account)));
  db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,checked_at);
  db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,'2026-12-24',timezone);
  const insert=db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?)');
  for(let i=0;i<12;i++){
   const session='multi-'+i,key=source('codex',session);
   tab(session,session,i%2?owner:other);
   for(const {date} of days){
    const id=session+date,at=new Date(date+(i%2?'T00:00:00':'T23:59:59')+'+08:00').toISOString();
    receipt(key,at,id);
    const tokens={_session:session,_timezone:timezone,input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
    insert.run(account,usageRequestKey(id),date,'/data/alice/shared','gpt-6-sol',JSON.stringify(tokens),at,at);
   }
  }
  refreshDailyStatistics(db);
  const expected=days.map(day=>accountCycle({account,day,dimension:'user'}).rows);
  expect(expected[0]).toMatchObject([{requests:6},{requests:6}]);
   const index=buildRankingIndex(account,days);
   for(const [i,day] of days.entries()){
    expect(rankingPage(index,{account,day,dimension:'user'},false).rows).toEqual(expected[i]);
    expect(rankingPage(index,{account,day,dimension:'project'},false).rows).toMatchObject([{requests:12}]);
   }
   expect(accountCycle({account,day:days[0],dimension:'user'}).rows).toEqual(expected[0]);
 }finally{vi.useRealTimers();}
});

it('counts confirmed API gateway receipts once in all five personal views and collapses authorized bindings', async()=>{
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  const {insertReceipt}=await import('../src/services/agents/gateway-receipts.js');
  const {sealAgentSecret}=await import('../src/services/agents/management-store.js');
  const db=getDb();
  initSubscriptionUsage(db);
  const ids=Array.from({length:9},(_,i)=>'daily'+i);
  updateAgentManagement('codex',state=>({...state,providers:ids.map(id=>({
    id,name:'gpt',kind:'responses',enabled:true,fields:{baseUrl:'https://example.invalid/v1',models:['m']},
  }))}));
  for(const id of ids)db.prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_codex_provider_secret:'+id,sealAgentSecret(id===ids[8]?'distinct':'fixture','codex-provider:'+id));
  tab('gateway','session',owner);
  const start=Date.parse('2026-12-30T16:00:00Z'),end=start+86400000;
  const add=(i:number,at:number,actor:string|null,event=String(i))=>{
    const total_tokens=i===0?62413:62400;
    db.prepare(insertReceipt).run('provider:daily'+i,'api',event,at,join(fixture.dir,'one'),actor,'m',3,
      JSON.stringify({input_tokens:total_tokens-10,cached_input_tokens:0,output_tokens:10,reasoning_output_tokens:0,total_tokens}),
      JSON.stringify({unit:'USD',amount:0.034821072/4}),null);
  };
  add(0,start,owner);add(2,start+1,owner);add(4,end-2,owner);add(7,end-1,owner);
  add(1,start-1,owner);add(3,end,owner);add(5,start,null);add(8,start,other);
  const read=(actor=owner,groupBy?:'project'|'engine'|'model',ranking=false)=>
    readDailyUserUsage(actor,'Asia/Shanghai',{now:start+100,groupBy,ranking,personal:!ranking,includeEngines:groupBy==='engine'});
  for(const [group,ranking] of [[undefined,false],['engine',false],['project',false],['model',false],['project',true]] as const){
    const data=await read(owner,group,ranking);
    expect(data.usage).toMatchObject({requests:12,tokens:{total_tokens:249613},cost:{amount:0.034821072,unit:'USD',complete:true}});
    if(!group)continue;
    const used=data.breakdown!.rows.filter(row=>row.usage.requests);
    expect(used).toMatchObject([{key:group==='project'?'one':group==='model'?'m':'provider:daily0',
      usage:{requests:12,tokens:{total_tokens:249613}},estimated_api_costs:[{unit:'USD',amount:0.034821072}]}]);
    if(group==='engine'){
      expect(data.engines!.filter(e=>e.name.includes('gpt')).map(e=>e.environment_id)).toEqual(['provider:daily0','provider:daily8']);
      expect(used[0].children).toMatchObject([{key:'one',usage:{requests:12}}]);
    }
  }
  expect((await read(other,'engine')).breakdown!.rows.filter(row=>row.usage.requests)).toMatchObject([
    {key:'provider:daily8',usage:{requests:3}}]);
  add(0,start,owner);
  expect((await read()).usage.requests).toBe(12);
  const native=source('claude','session2','claude-provider:_codex_daily2');
  tab('bridge','session2',owner,'claude','one','claude-provider:_codex_daily2');
  add(2,start,owner,'claude:'+JSON.stringify([native,'bridge']));
  expect((await read()).usage.requests).toBe(15);
  receipt(native,new Date(start).toISOString(),'bridge',{cost:{basis:'api',amount:1,complete:true,unit:'USD'}});
  expect((await read(owner,'engine')).breakdown!.rows.filter(row=>row.usage.requests)).toMatchObject([
    {key:'provider:daily0',usage:{requests:13}}]);

  // Exercise the web-only route with the real read-only statistics worker.
  db.prepare("DELETE FROM subscription_receipts").run();
  add(2,Date.now(),owner);
  const {startUsageQueries}=await import('../src/services/usage-queries.js');
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(authRoutes,{prefix:'/api'});
  const stop=startUsageQueries();
  try {
    const headers={cookie:'agentmanager_session='+createSession(owner)};
    const root='/api/auth/me/daily-usage?timezone=Asia%2FShanghai';
    for(const suffix of ['','&group_by=model','&group_by=project','&group_by=project&view=ranking','&group_by=engine&view=personal']){
      const res=await app.inject({url:root+suffix,headers});
      expect(res.statusCode).toBe(200);
      expect(res.json().usage.requests).toBe(3);
      if(suffix.includes('engine'))expect(res.json().breakdown.rows).toContainEqual(
        expect.objectContaining({key:'provider:daily0',binding_aliases:expect.arrayContaining(['provider:daily2'])}));
    }
    expect((await app.inject({url:root})).statusCode).toBe(401);
  } finally {
    await stop();
    await app.close();
  }
},15000);

it.each(['codex','claude'])('scopes %s request analysis to the daily sender, including tools, and excludes inherited records', async engine=>{
 const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
 const now=Date.now();
 for(const [i,id] of [owner,other].entries()){
  tab('bound-'+i,'native-'+i,id,engine,'project-'+i);
  const key=source(engine,'native-'+i);
  receipt(key,new Date(now).toISOString(),'request-'+i,{model:'model-'+i});
  receipt(key,new Date(now).toISOString(),'fork-'+i,{inherited:true});
 }
 const q=parseInsights({scope:'mine',from:now-1,until:now+1,group:'project'});
 expect(q).toBeTruthy();
 const report=readInsights(q!,{viewer:owner});
 expect(report.summary).toMatchObject({requests:1,total:60,tools:2,timed:0,unknown:1});
 expect(report.options.model).toEqual(['model-0']);
 expect(JSON.stringify(report)).not.toContain('native-1');
 expect(readInsights({...q!,scope:'platform'},{viewer:other}).summary.requests).toBe(2);
});

it('reuses unchanged request projections across filters, then refreshes corrected facts and ownership',async()=>{
 const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
 const now=Date.now(),db=getDb();
 tab('a','native-a',owner);
 const key=source('codex','native-a');
 receipt(key,new Date(now).toISOString(),'r',{model:'first'});
 const q=parseInsights({scope:'platform',from:now-60000,until:now+1,group:'user',interval:'request'})!;
 const read=()=>readInsights(q,{viewer:other});
 expect(read().summary.requests).toBe(1);
 const plan=vi.spyOn(db,'prepare');
 try{
   expect(readInsights({...q,group:'project',model:'first',interval:'minute'},{viewer:other}).summary.total).toBe(60);
   expect(plan.mock.calls.some(([sql])=>String(sql).includes('statistics_request_details'))).toBe(false);
 }finally{plan.mockRestore();}
 db.prepare('UPDATE statistics_receipts SET input_tokens=90,total_tokens=100 WHERE source=?').run(key);
 expect(read().summary.total).toBe(100);
 db.prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(other,'a');
 expect(read().groups[0].id).toBe(other);
 expect(readInsights({...q,scope:'mine',group:'model'},{viewer:owner}).summary.requests).toBe(0);
 db.prepare('DELETE FROM statistics_receipts WHERE source=?').run(key);
 expect(read().summary.requests).toBe(0);
});


it('joins account requests to unbound native files once and never grants access by directory',async()=>{
  initAccountUsage();
  const db=getDb(), now=Date.now(), at=new Date(now).toISOString();
  const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
  const {parseInsights,readInsights}=await import('../src/services/request-insights.js');
  const q=parseInsights({scope:'platform',from:now-100,until:now+1,interval:'request'})!;
  const external=source('codex','standalone');
  tab('chat','bound',owner);
  const bound=source('codex','bound');
  const add=(id:string,native:string,sourceKey:string|null,cache=25)=>{
    if(sourceKey)receipt(sourceKey,at,id);
    const tokens={_session:native,_turn:'turn-'+id,input_tokens:50,cached_input_tokens:cache,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
    db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at) VALUES(?,?,?,?,?,?)')
      .run('native',usageRequestKey(id),at.slice(0,10),join(fixture.dir,'one'),JSON.stringify(tokens),at);
  };
  add('platform','bound',bound);
  add('outside','standalone',external);
  add('ledger-only','standalone',null);
  add('conflicting','standalone',external,9);
  const read=()=>readInsights(q,{viewer:other});
  for(const report of [read(),read()]){
    expect(report.summary.requests).toBe(4);
    expect(report.rows.filter(r=>r.origin==='平台外')).toHaveLength(2);
    expect(report.rows.find(r=>r.turn==='turn-outside')).toMatchObject({project:'one',origin:'平台外'});
    expect(report.rows.find(r=>r.turn==='turn-platform')).toMatchObject({origin:'平台内'});
    expect(report.rows.find(r=>r.origin==='未确认')?.turn).toBeUndefined();
    expect(report.partial).toBe(true);
  }
  expect(readInsights({...q,scope:'mine'},{viewer:owner}).summary.requests).toBe(1);
  expect(readInsights({...q,origin:'平台外'},{viewer:other}).summary.requests).toBe(2);
});

it('skips registered Codex imports even after archival, keeping the active fork', async()=>{
  const {recordUsageImports,recordUsageFork}=await import('../src/services/agents/codex/usage-provenance.js');
  const {codexSessionFacts}=await import('../src/services/agents/codex/session-facts.js');
  const copy='aaaaaaaa-0000-4000-8000-000000000001', fork='bbbbbbbb-0000-4000-8000-000000000002';
  recordUsageImports('native',[copy]);
  recordUsageFork('native',fork,new Date().toISOString());
  for(const dir of ['sessions','archived_sessions']){
    const root=join(fixture.dir,'codex-home',dir);
    await mkdir(root,{recursive:true});
    for(const id of [copy,fork])await writeFile(join(root,`rollout-test-${id}.jsonl`),'');
  }
  const ids=[];
  for await(const file of codexSessionFacts.discover!())if(file)ids.push(file.context.nativeId);
  expect(ids).toEqual([fork,fork]);
});

it.each([0,2])('corrects historical Codex imports without removing original or fork usage (%i shards)',async shards=>{
  const provenance=await import('../src/services/agents/codex/usage-provenance.js');
  const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
  const now=Date.now(),at=new Date(now).toISOString(),db=getDb();
  const copy=source('codex','copy','provider:target');
  const original=source('codex','copy','provider:original');
  const fork=source('codex','fork','provider:target');
  const unrelated=source('claude','copy','provider:target');
  for(const key of [copy,original,fork,unrelated])receipt(key,at,'same',{model:key===copy?'wrong':'real'});
  for(let i=1;i<372;i++)receipt(copy,at,`copy-${i}`,{model:'wrong'});
  provenance.recordUsageImports('provider:target',['copy']);
  provenance.recordUsageFork('provider:target','fork',at);
  if(shards){
    initAccountUsage();
    db.exec(`INSERT INTO codex_usage_archives(account,archive) VALUES('provider:target','archived:old');
      UPDATE codex_usage_origins SET account='archived:old' WHERE account='provider:target'`);
    expect(provenance.usageOrigins('provider:target')).toEqual({copy:{exclude:true}});
    splitStatistics(db,shards);
  }
  const q=parseInsights({scope:'platform',from:now-100,until:now+1,interval:'request'})!;
  const read=()=>readInsights(q,{viewer:other});
  expect(read().summary.requests).toBe(375);
  expect(provenance.repairImportedReceipts()).toBe(372);
  expect(provenance.repairImportedReceipts()).toBe(0);
  expect(read().summary.requests).toBe(3);
  expect(read().options.model).toEqual(['real']);
  refreshDailyStatistics(db);
  expect(db.prepare('SELECT sum(requests) FROM statistics_daily').pluck().get()).toBe(3);
  expect(db.prepare("SELECT fact FROM session_statistics_requests WHERE source=?").pluck().get(copy)).toContain('"inherited":true');
});

it('never allocates a later subscription to historical native API or gateway receipts',async()=>{
  initAccountUsage();
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  initSubscriptionUsage(getDb());
  const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
  const {parseInsights,readInsights}=await import('../src/services/request-insights.js');
  const start=Date.parse('2026-12-31T01:00:00Z');
  const key=source('codex','old-api');
  tab('api','old-api',owner);
  const cost={unit:'USD',amount:0.01,basis:'api',complete:true};
  receipt(key,new Date(start).toISOString(),'first',{cost});
  recordApiReceipt('provider:native',start+1,'',owner,'test',{total_tokens:30},'gateway',cost,undefined,{engine:'freehand'});
  const basis={through:start+2*86400000,amount:0.06,points:8,timezone:'UTC',kind:'subscription',
    days:new Map([['2027-01-01',{amount:0.06,points:8}]])} as const;
  const quota={revision:1,priceVersion:'test',accounts:new Map([['native',basis]])};
  for(const scope of ['platform','mine']) {
    const q=parseInsights({scope,from:start,until:basis.through,interval:'day',group:'model'})!;
    const r=readInsights(q,{viewer:owner,quota});
    expect(r.summary).toMatchObject({requests:2,cost:0.02,total:90});
    for(const item of [r.summary,...r.points,...r.groups,...r.rows])expect(item.weeklyQuota).toBeUndefined();
  }
});

it('uses matched ledger weights for native subscriptions, not a historical display price or an unmatched receipt',async()=>{
  initAccountUsage();
  const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
  const {estimateUsageUsd}=await import('../src/services/agents/codex/usage-credits.js');
  const {parseInsights,readInsights}=await import('../src/services/request-insights.js');
  const date='2027-01-01',at=date+'T12:00:00.000Z',start=Date.parse(at),model='gpt-6-luna';
  const tokens={_session:'new-sub',input_tokens:50,cached_input_tokens:25,output_tokens:10,reasoning_output_tokens:2,total_tokens:60};
  const session=tab('sub','new-sub',owner);
  const key=source('codex','new-sub');
  for(const id of ['matched','pending'])receipt(key,at,id,{model});
  getDb().prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens,at,model,provider) VALUES(?,?,?,?,?,?,?,?)')
    .run('native',usageRequestKey('matched'),date,join(fixture.dir,'one'),JSON.stringify(tokens),at,model,'openai');
  const amount=estimateUsageUsd(model,null,tokens)!;
  expect(amount).toBeGreaterThan(0);
  const days=new Map([[date,{amount:amount*2,points:4}]]);
  const quota={revision:1,priceVersion:'test',accounts:new Map([['native',{through:start,timezone:'UTC',kind:'subscription' as const,days}]])};
  const {agentContext}=await import('../src/services/agents/index.js');
  for(const scope of ['platform','mine','tab']) {
    const q=parseInsights({scope,from:start,until:start+5,interval:'request',...(scope==='tab'?{agent:'sub'}:{})})!;
    const r=readInsights(q,{viewer:owner,quota,context:agentContext(session)});
    expect(r.summary).toMatchObject({requests:2,cost:2,weeklyQuota:2,weeklyQuotaPartial:true});
    expect(r.points.map(p=>p.weeklyQuota)).toEqual(expect.arrayContaining([null,2]));
  }
});

it('includes shared subscription receipts once, keeping private and customer traffic out of other personal views',async()=>{
  initAccountUsage();
  const db=getDb();
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  initSubscriptionUsage(db);
  const {parseInsights,readInsights}=await import('../src/services/request-insights.js');
  const start=Date.parse('2027-01-01T02:00:00Z');
  db.prepare("INSERT OR REPLACE INTO codex_usage_sources(account,identity) VALUES('native','active')").run();
  const insert=db.prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id)
    VALUES('native',?,?,?,'',?,'gpt-6-luna',1,'{"total_tokens":60}','{"unit":"USD","amount":1}',?)`);
  insert.run('active','my-call',start,owner,null);
  insert.run('active','client',start+1,null,'client-fixture');
  insert.run('retired','old',start+2,owner,null);
  const days=new Map([['2027-01-01',{amount:2,points:4}]]);
  const quota={revision:1,priceVersion:'test',accounts:new Map([['native',{through:start+5,timezone:'UTC',kind:'subscription' as const,days}]])};
  const read=(scope:string,viewer:string)=>readInsights(parseInsights({scope,from:start,until:start+10,interval:'request'})!,{viewer,quota});
  expect(read('platform',other).summary).toMatchObject({requests:2,cost:2,weeklyQuota:4});
  expect(read('platform',other).rows.map(r=>r.origin).sort()).toEqual(['平台内','外部 API'].sort());
  expect(read('mine',owner).rows[0].origin).toBe('平台内');
  expect(read('mine',owner).summary).toMatchObject({requests:1,cost:1,weeklyQuota:2});
  expect(read('mine',other).summary.requests).toBe(0);
});


it.each(['codex','claude'])('keeps %s native engine independent of platform binding, origin and viewer',async engine=>{
  initAccountUsage();
  const {parseInsights,readInsights}=await import('../src/services/request-insights.js');
  const at=Date.now();
  const read=(filters={})=>readInsights({...parseInsights({scope:'platform',from:at-1,until:at+2,
    breakdowns:'1',interactive:'1',interval:'request'})!,...filters},{viewer:other});
  receipt(source(engine,'external'),new Date(at).toISOString(),'a');
  tab('tab','internal',owner,engine);
  receipt(source(engine,'internal'),new Date(at+1).toISOString(),'b');
  const report=read();
  expect(report.breakdowns?.engine?.groups).toMatchObject([{id:engine,requests:2}]);
  expect(report.breakdowns?.origin?.groups.map(g=>g.id).sort()).toEqual(['平台内','平台外'].sort());
  const outside=read({origin:'平台外',engine});
  expect(outside.rows).toMatchObject([{engine,origin:'平台外',session:'external'}]);
  expect(outside.rows[0].user).toBeUndefined();
  expect(outside.choices?.origin?.length).toBe(2);
  expect(read({scope:'mine',origin:'平台外'}).summary.requests).toBe(0);
  tab('later','external',owner,engine);
  expect(read({origin:'平台内'}).summary.requests).toBe(2);
});

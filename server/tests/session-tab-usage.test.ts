import Database from 'better-sqlite3';
import {agentDescriptors,getAgent} from '../src/services/agents/index.js';
import {Journal, homeFor} from '../src/services/agents/stdio/history.js';
import {splitStatistics,statisticsSchema} from '../src/db/statistics-database.js';
import {registerStatisticsCodec} from '../src/db/statistics-storage.js';
import { unlink, writeFile } from 'node:fs/promises';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, setProjectToolAccess } from '../src/auth.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { agentRoutes } from '../src/routes/agent.js';
import { factId } from '../src/services/agents/session-fact-values.js';
import { activateFreshConversation, snapshotConversation } from '../src/services/conversation-history.js';
import { subscribe } from '../src/services/event-store.js';
import { getSession, purgeSessionRecord } from '../src/services/session-manager.js';
import { sessionAgentContext } from '../src/services/agents/session.js';
import { beginSessionAction, readSessionListUsage, readTabUsageReport, recordSessionBinding, updateSessionFacts } from '../src/services/session-statistics.js';
import { tabUsageReportQuery } from '../src/services/session-usage-report.js';
import { affectedUsageTabs, notifyTabUsage, readTabUsage } from '../src/services/session-tab-usage.js';
import { createTestDatabase } from './helpers/database.js';

let fixture:ReturnType<typeof createTestDatabase>, owner:string;
beforeEach(()=>{
  fixture=createTestDatabase();
  vi.stubEnv('CODEX_HOME',`${fixture.dir}/codex`);
  vi.stubEnv('CLAUDE_CONFIG_DIR',`${fixture.dir}/claude`);
  owner=createUser({username:'usage-owner',password:'password1',role:'admin'}).id;
  const addProject=getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)');
  for(const project of ['own','other'])addProject.run(project,project,`${fixture.dir}/${project}`,owner);
  setProjectToolAccess({projectId:'own',userId:owner,canSession:true,canTerminal:true,sessionClients:['codex','claude'],grantedBy:owner});
});
afterEach(()=>{vi.unstubAllEnvs();fixture.cleanup();});

function tab(id:string,native:string,parent:string|null=null,project='own',agent='codex') {
  getDb().prepare(`INSERT INTO sessions(id,task,project_id,created_by_user_id,agent_id,cli_type,native_session_id,parent_session_id,status,mode)
    VALUES(?,?,?,?,?,?,?,?,'completed','session')`).run(id,id,project,owner,agent,agent,native,parent);
  return getSession(id)!;
}
function receipt(native:string,tokens:number,amount:number,unit='credits',agent='codex',env='native',inheritedTokens=0){
  const db=getDb(),source=factId(agent,env,native),cost={amount,unit,complete:true};
  const summary={native_id:native,status:'complete',totals:{tokens:{total_tokens:tokens+inheritedTokens},cost:{...cost,amount:amount+(inheritedTokens?20:0)},requests:inheritedTokens?2:1}};
  db.prepare(`INSERT OR REPLACE INTO session_statistics_sources VALUES(?,?,?,?,100,'file',0,0,'','','',0,1,1,'null','{}',?)`)
    .run(source,agent,native,env,JSON.stringify(summary));
  if(inheritedTokens){
    const add=db.prepare(`INSERT OR REPLACE INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,0,?)`);
    add.run(source,'own',JSON.stringify({tokens:{total_tokens:tokens},cost}));
    add.run(source,'imported',JSON.stringify({tokens:{total_tokens:inheritedTokens},cost:{...cost,amount:20},inherited:true}));
  }
  return source;
}

it('attributes legacy account notifications and child totals to the same engine as session recovery',()=>{
  const root=tab('work','root');
  tab('legacy','thread','work');
  getDb().prepare("UPDATE sessions SET agent_id=NULL,cli_type=NULL,native_session_id=NULL,codex_session_id='thread' WHERE id='legacy'").run();
  expect(getSession('legacy')).toMatchObject({agent_id:'codex',native_session_id:'thread'});
  getDb().prepare("UPDATE sessions SET agent_id=NULL,native_session_id=NULL WHERE id='legacy'").run();
  const source=receipt('thread',50,1);
  const other=receipt('thread',900,80,'credits','claude');
  expect(affectedUsageTabs(source,'codex','native','thread').map(row=>row.id).sort()).toEqual(['legacy','work']);
  expect(affectedUsageTabs(other,'claude','native','thread')).toEqual([]);
  expect(readTabUsage(root)).toMatchObject({total_tokens:50});
});

it.each(['codex','claude'])('totals %s forks without expanding compressed request bodies',agent=>{
  const session=tab('fork','native-fork',null,'own',agent);
  receipt('native-fork',25,2,'credits',agent,'native',100);
  getDb().function('decode_receipt',{varargs:true},()=>{throw new Error('decoded request body');});
  expect(readTabUsage(session)).toEqual({total_tokens:25,costs:[{unit:'credits',amount:2,complete:true}],complete:true});
});

it.each(agentDescriptors().filter(agent=>agent.capabilities.newConversation).map(agent=>agent.id))(
  'switches %s without locking unrelated usage shards or losing the old binding',agent=>{
    const db=getDb();
    const session=tab('work','original',null,'own',agent);
    splitStatistics(db,2);
    const source=getAgent(agent).statistics.facts?factId(agent,'native','original'):'';
    const shard=statisticsSchema(db,source);
    const other=db.prepare("SELECT file FROM pragma_database_list WHERE name LIKE 'usage%' AND name<>?")
      .pluck().get(shard) as string;
    const writer=new Database(other,{fileMustExist:true});
    const rival=new Database(db.name,{fileMustExist:true,timeout:0});
    try{
      writer.exec('BEGIN IMMEDIATE');
      db.pragma('busy_timeout = 0');
      // Try to commit to main while the old binding is being retained in its own WAL.
      let attempted=false;
      db.function('compete',()=>{
        attempted=true;
        try{rival.prepare("UPDATE projects SET name='Changed' WHERE id='own'").run();}
        catch(error){if(!(error instanceof Database.SqliteError && error.code==='SQLITE_BUSY'))throw error;}
        return null;
      });
      db.exec(`CREATE TEMP TRIGGER compete BEFORE INSERT ON ${shard}.session_tab_usage_sources
        BEGIN SELECT compete(); END`);
      const archive=snapshotConversation(session.id);
      activateFreshConversation(session.id,archive,'fresh');
      expect(attempted).toBe(true);
      expect(getSession(session.id)).toMatchObject({agent_id:agent,native_session_id:'fresh'});
      expect(getSession(archive)).toMatchObject({agent_id:agent,native_session_id:'original'});
      expect(db.prepare('SELECT source FROM session_tab_usage_sources WHERE tab_id=?').pluck().all(session.id)).toEqual([source]);
    }finally{rival.close();writer.close();}
  },
);

it('keeps lifetime usage through a native restart, account fork, transcript cleanup and database reopen',async()=>{
  tab('work','original');
  receipt('original',100,20);
  const archive=snapshotConversation('work');
  activateFreshConversation('work',archive,'forked');
  getDb().prepare("UPDATE sessions SET agent_environment_id='account:changed' WHERE id='work'").run();
  receipt('forked',50,10,'credits','codex','account:changed',100);
  expect(readTabUsage(getSession('work')!)).toEqual({total_tokens:150,costs:[{unit:'credits',amount:30,complete:true}],complete:true});
  expect(await purgeSessionRecord(archive)).toEqual({ok:true});
  closeDb();await initDb();
  expect(readTabUsage(getSession('work')!)).toMatchObject({total_tokens:150,costs:[{unit:'credits',amount:30}],complete:true});
  const independent=tab('plus','blank');
  expect(readTabUsage(independent)).toBeNull();
});

it.each(['freehand','pi','opencode','deepseek'])('keeps retained receipts visible after switching to %s',agent=>{
  tab('switch','native-first');
  const old=receipt('native-first',100,1,'USD');
  const archived=snapshotConversation('switch');
  activateFreshConversation('switch',archived,'native-next');
  const insert=getDb().prepare(`INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)`);
  insert.run(old,'old',1,JSON.stringify({id:'old',at:'2026-12-01T02:00:00Z',tokens:{total_tokens:100},cost:{unit:'USD',amount:1,complete:true}}));
  getDb().prepare('UPDATE sessions SET agent_id=?,cli_type=? WHERE id=?').run(agent,agent,'switch');
  const current=sessionAgentContext(getSession('switch')!);
  const query=tabUsageReportQuery.parse({view:'total',timezone:'Asia/Shanghai',from:'2026-12-01',to:'2026-12-01'});
  expect(readTabUsageReport(current,query)?.rows[0]?.usage).toMatchObject({tokens:{total_tokens:100},requests:1,cost:{amount:1}});
});

it.each(['freehand','pi','opencode','deepseek'])('adds settled %s turns once to retained receipts and isolates ownership',agent=>{
  const id='acfe0000-0000-0000-0000-000000000001';
  tab('journal','native-first');
  const old=receipt('native-first',100,1,'USD');
  const archived=snapshotConversation('journal');
  activateFreshConversation('journal',archived,id);
  const at='2026-12-01T16:01:00Z';
  getDb().prepare(`INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)`)
    .run(old,'old',1,JSON.stringify({id:'old',at,tokens:{total_tokens:100},cost:{unit:'USD',amount:1,complete:true}}));
  getDb().prepare("UPDATE sessions SET agent_id=?,cli_type=?,agent_environment_id='fixture' WHERE id='journal'").run(agent,agent);
  const context=sessionAgentContext(getSession('journal')!);
  const log=new Journal(homeFor(agent,id),true);
  const query=tabUsageReportQuery.parse({view:'total',timezone:'Asia/Shanghai',from:'2026-12-02',to:'2026-12-02'});
  const read=()=>readTabUsageReport(context,query)?.rows[0]?.usage;
  try {
    log.bind({owner,remote:'fixture',environment:'fixture',model:'test'});
    const stats={turn_id:'turn',sequence:1,item_at:at,requests:3,tokens:{total_tokens:200},cost:{amount:2,unit:'USD',complete:true},complete:true,tool_calls:1,tool_rounds:1};
    const reply={id:'reply',role:'assistant',content:'',statistics:stats} as const;
    log.save({...reply,id:'progress',phase:'commentary'});
    log.save({...reply,id:'yesterday',statistics:{...stats,turn_id:'previous',item_at:'2026-12-01T15:59:00Z'}});
    expect(read()).toMatchObject({requests:1,tokens:{total_tokens:100}});
    log.save(reply);
    for(let n=0;n<2;n++) expect(read()).toMatchObject({requests:4,tokens:{total_tokens:300},cost:{amount:3}});
    expect(readTabUsageReport({...context,session:{...context.session,created_by_user_id:'not-owner'}},query)).toBeNull();
  } finally {log.close();}
});

it('returns lifetime list usage matching the agent usage report across retained and inherited bindings', () => {
  tab('lifetime','native-first');
  const old=receipt('native-first',100,1,'USD');
  const archived=snapshotConversation('lifetime');
  activateFreshConversation('lifetime',archived,'native-next');
  const next=receipt('native-next',250,2,'USD', 'codex','native');
  const insert=getDb().prepare(`INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)`);
  const fact=(id:string,total:number,amount:number,inherited=false)=>JSON.stringify({id,inherited,
    at:id==='old'?'2026-11-01T00:00:00Z':'2026-12-01T00:00:00Z',
    tokens:{total_tokens:total,input_tokens:total-10,cached_input_tokens:total-20,output_tokens:10,reasoning_output_tokens:5},
    cost:{unit:'USD',amount,complete:true,breakdown:{input:amount/2,cache:amount/4,output:amount/4,reasoning:amount/8}}});
  insert.run(old,'old',1,fact('old',100,1));
  insert.run(next,'copied',1,fact('copied',100,1,true));
  insert.run(next,'new',2,fact('new',150,2));
  const current=getSession('lifetime')!;
  const list=readSessionListUsage([current]).get(current.id);
  const report=readTabUsageReport(sessionAgentContext(current),tabUsageReportQuery.parse({view:'total'}))!.rows[0].usage;
  expect(list).toMatchObject({tokens:{total_tokens:250},requests:2,tool_calls:3,cost:{amount:3}});
  expect(list).toEqual(report);
  expect(readSessionListUsage([getSession(archived)!]).get(archived)).toMatchObject({tokens:{total_tokens:100},requests:1});
});

it('does not count inherited-only history as new agent usage', () => {
  const work=tab('inherited-only','inherited-native');
  const source=receipt('inherited-native',100,1);
  getDb().prepare(`INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,0,?)`)
    .run(source,'inherited',JSON.stringify({inherited:true,tokens:{total_tokens:100},cost:{unit:'USD',amount:1,complete:true}}));
  expect(readSessionListUsage([work]).get(work.id)).toBeUndefined();
});

it.each([0,2,4])('includes live and deleted descendants once while isolating agents and units with %i statistics files',async count=>{
  const root=tab('root','root-native');
  tab('child','child-native','root');
  tab('grandchild','grand-native','child','own','claude');
  tab('unrelated','hidden-native','root','other');
  receipt('root-native',100,20);
  receipt('child-native',50,10);
  const grand=receipt('grand-native',80,2,'USD','claude');
  receipt('hidden-native',1000,200);
  if(count)splitStatistics(getDb(),count);
  expect(readTabUsage(root)).toMatchObject({total_tokens:230,costs:[{unit:'credits',amount:30},{unit:'USD',amount:2}]});
  expect(readTabUsage(getSession('child')!)).toMatchObject({total_tokens:130});
  expect(await purgeSessionRecord('child')).toEqual({ok:true});
  expect(readTabUsage(root)).toMatchObject({total_tokens:230});
  const refreshed:string[]=[];
  const stop=subscribe(event=>{if(event.type==='session.tab-usage'&&event.session_id)refreshed.push(event.session_id);});
  try {
    notifyTabUsage(grand,'claude','native','grand-native');
    expect(refreshed.sort()).toEqual(['grandchild','root']);
  } finally {stop();}
  expect(await purgeSessionRecord('grandchild')).toEqual({ok:true});
  expect(readTabUsage(root)).toMatchObject({total_tokens:230,costs:[{unit:'credits',amount:30},{unit:'USD',amount:2}]});
});

it('reconstructs known agent bindings when upgrading a database and protects the public endpoint',async()=>{
  const current=tab('task','native-now');
  recordSessionBinding(current,'native-previous',null);
  receipt('native-previous',70,5);
  receipt('native-now',15,1);
  const oldChild=tab('deleted-child','child-previous','task');
  recordSessionBinding(oldChild,'child-previous',null);
  receipt('child-previous',40,2);
  getDb().exec(`CREATE TABLE agent_docs_operations (tab_id TEXT, result TEXT);
    INSERT INTO agent_docs_operations VALUES ('task','{"tab_id":"deleted-child","launch_status":"running"}');
    DELETE FROM sessions WHERE id='deleted-child';
    DROP TABLE session_tab_usage_sources; PRAGMA user_version=30;`);
  closeDb();await initDb();
  const app=Fastify();
  await app.register(websocket);
  app.addHook('onRequest',authHook);
  await app.register(agentRoutes,{prefix:'/api'});
  const stop=(await import('../src/services/usage-queries.js')).startUsageQueries();
  try {
    const privateTab='/api/sessions/task/tab-usage';
    const response=await app.inject({url:privateTab,headers:{cookie:`agentmanager_session=${createSession(owner)}`}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({usage:{total_tokens:125,costs:[{unit:'credits',amount:8}]}});
    expect(response.headers['cache-control']).toBe('private, no-store');
    const unrelated=createUser({username:'unrelated',password:'password1'}).id;
    expect((await app.inject({url:privateTab,headers:{cookie:`agentmanager_session=${createSession(unrelated)}`}})).statusCode).toBeGreaterThanOrEqual(403);
  } finally {await stop();await app.close();}
},15000);

it.each([['codex',0],['claude',0],['codex',4],['claude',2]] as const)('reads %s interval details throughout the same tab lifecycle with %i shards',async (agent,count)=>{
  const work=tab('work','first',null,'own',agent);
  const time=(step:number)=>new Date(Date.UTC(2026,10,20,0,0,step)).toISOString();
  const usage=(input:number)=>({input_tokens:input,cached_input_tokens:20,output_tokens:10,total_tokens:input+10});
  async function project(session:ReturnType<typeof tab>,native:string,index:number,final:boolean, copiedFrom?:string){
    const at=(step:number)=>time(index*5+step);
    const line=(step:number,type:string,payload:object)=>({timestamp:at(step),type,payload});
    const message=(id:string,phase:string)=>({type:'message',role:'assistant',id,phase,content:[{type:'output_text',text:id}]});
    const event=(step:number,type:string)=>line(step,'event_msg',{type,turn_id:'test-turn'});
    const log=agent==='codex' ? [
      line(0,'session_meta',{id:copiedFrom??native,timestamp:at(0)}),event(1,'task_started'),
      line(2,'response_item',message('progress','commentary')),
      line(3,'token_usage_record',{response_id:'progress',turn_id:'test-turn',usage:usage(index*100)}),
      ...(final ? [line(4,'response_item',message('final','final_answer')),
        line(5,'token_usage_record',{response_id:'final',turn_id:'test-turn',usage:usage(index*100+50)}),
        event(6,'task_complete')] : []),
    ] : [
      {timestamp:at(1),type:'user',uuid:'input',message:{role:'user',content:'Run a check'}},
      {timestamp:at(2),type:'assistant',uuid:'progress',message:{id:'progress',role:'assistant',model:'claude-sonnet-4-6',
        stop_reason:final?'end_turn':null,content:[{type:'text',text:'Checked'}],usage:{input_tokens:index*100,cache_read_input_tokens:20,output_tokens:10}}},
    ];
    const path=fixture.dir+'/'+native+'.jsonl';
    await writeFile(path,log.map(record=>JSON.stringify(record)+'\n').join(''));
    await updateSessionFacts(sessionAgentContext(session),path);
    return path;
  }
  const firstFile=await project(work,'first',1,true);
  const archive=snapshotConversation(work.id);
  activateFreshConversation(work.id,archive,'second');
  expect(await purgeSessionRecord(archive)).toEqual({ok:true});
  await unlink(firstFile);
  // Brief replacement keeps its project history row while advancing the same tab.
  await project(getSession(work.id)!,'second',2,agent==='claude');
  activateFreshConversation(work.id,snapshotConversation(work.id),'third');
  const foreign=tab('unrelated','unrelated',work.id,'other',agent);
  await project(foreign,'unrelated',3,true);
  if(count)splitStatistics(getDb(),count);
  closeDb();await initDb();

  const app=Fastify();
  await app.register(websocket);
  app.addHook('onRequest',authHook);
  await app.register(agentRoutes,{prefix:'/api'});
  const headers={cookie:`agentmanager_session=${createSession(owner)}`};
  const url='/api/sessions/work/conversation/usage-intervals';
  const stop=(await import('../src/services/usage-queries.js')).startUsageQueries();
  try {
    const read=async(query:Record<string,string>={})=>{
      const response=await app.inject({url:url+'?'+new URLSearchParams({scope:'tab',...query}),headers});
      expect(response.statusCode).toBe(200);
      return response.json().intervals;
    };
    const {rows,native_id}=await read();
    expect(native_id).toBe('third');
    expect(rows.map((row:{kind:string})=>row.kind)).toEqual([agent==='codex'?'open':'final','final']);
    expect(new Set(rows.map((row:{id:string})=>row.id)).size).toBe(2);
    expect(rows[1].usage.tokens.total_tokens).toBe(agent==='codex'?270:130);
    const first=await read({parent:rows[1].id});
    expect(first.rows).toContainEqual(expect.objectContaining({kind:'item',phase:'final'}));
    if(agent==='codex'){
      const previous=await read({parent:rows[0].id});
      expect(previous.rows[0]).toMatchObject({kind:'progress',usage:{tokens:{total_tokens:210}}});
      expect((await read({parent:previous.rows[0].id})).rows).toHaveLength(1);
    }
    expect((await app.inject({url,headers})).json().intervals.rows).toEqual([]);
    const usageReport=async(query:Record<string,unknown>)=>{
      const response=await app.inject({url:url.replace('usage-intervals','usage-report'),
        query:{query:JSON.stringify(query)},headers});
      expect(response.statusCode,response.body).toBe(200);
      return response.json().report;
    };
    const lifetimeTokens=agent==='codex'?480:360;
    expect((await usageReport({view:'models'})).rows).toMatchObject([
      {usage:{tokens:{total_tokens:lifetimeTokens}}},
    ]);
    const day=await usageReport({view:'day',from:'2026-11-20',to:'2026-11-20',timezone:'Asia/Taipei'});
    expect(day.rows).toMatchObject([{group:['2026-11-20'],usage:{tokens:{total_tokens:lifetimeTokens}},expandable:true}]);
    const group=await usageReport({view:'day',group:day.rows[0].group});
    expect(group.rows).toHaveLength(1);
    expect((await usageReport({view:'day',group:group.rows[0].group})).rows).toMatchObject([
      {usage:{tokens:{total_tokens:lifetimeTokens}},expandable:false},
    ]);
    const filtered=await usageReport({view:'interval',sort:{key:'total',direction:'desc'},filters:{total:{min:250}}});
    expect(filtered.rows).toHaveLength(agent==='codex'?1:0);
    if(agent==='codex'){
      expect(filtered.rows[0]).toMatchObject({id:rows[1].id,usage:{tokens:{total_tokens:270}}});
      expect((await usageReport({view:'interval',parent:filtered.rows[0].id,sort:{key:'total',direction:'asc'}})).rows)
        .toMatchObject([{kind:'progress',usage:{tokens:{total_tokens:110}}},{kind:'item',phase:'final',usage:{tokens:{total_tokens:160}}}]);
      // A transfer can carry a copied Final and its original receipts. Its source
      // binding still owns the archived row and its original pricing.
      const current=getSession(work.id)!;
      await project(current,'third',1,true,'first');
      beginSessionAction(sessionAgentContext(current),'environment',{related_native_id:'first'})('completed');
      expect((await read()).rows.map((row:{id:string})=>row.id)).toEqual(rows.map((row:{id:string})=>row.id));
      expect((await usageReport({view:'models'})).rows).toMatchObject([{usage:{tokens:{total_tokens:lifetimeTokens}}}]);
      expect((await usageReport({view:'interval',sort:{key:'total',direction:'asc'}})).rows.map((row:{id:string})=>row.id)).toEqual([rows[1].id,rows[0].id]);
      expect((await app.inject({url,headers})).json().intervals.rows).toHaveLength(1);
    }
    const foreignSource=factId(agent,'native','unrelated');
    expect((await app.inject({url:url+'?'+new URLSearchParams({scope:'tab',parent:foreignSource+':open'}),headers})).statusCode).toBe(404);
    expect((await app.inject({url:url+'?'+new URLSearchParams({scope:'tab',before:JSON.stringify([foreignSource,null])}),headers})).statusCode).toBe(404);
    expect((await app.inject({url:url+'?scope=unknown',headers})).statusCode).toBe(400);
    const reportUrl=url.replace('usage-intervals','usage-report');
    expect((await app.inject({url:reportUrl,query:{query:JSON.stringify({view:'interval',parent:foreignSource+':open'})},headers})).statusCode).toBe(404);
    expect((await app.inject({url:reportUrl,query:{query:JSON.stringify({view:'models',sort:{key:'invalid',direction:'asc'}})},headers})).statusCode).toBe(400);
    const stranger=createUser({username:'interval-stranger',password:'password1'}).id;
    const unapproved={cookie:`agentmanager_session=${createSession(stranger)}`};
    expect((await app.inject({url:url+'?scope=tab',headers:unapproved})).statusCode).toBe(404);
    expect((await app.inject({url:reportUrl,query:{query:'{"view":"models"}'},headers:unapproved})).statusCode).toBe(404);
  } finally {await stop();await app.close();}
},15000);

it('groups requests in the selected timezone and totals each currency without mixing units',()=>{
  const work=tab('periods','native-periods');
  const source=receipt('native-periods',300,0);
  const add=getDb().prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)");
  const addRequest=(id:string,at:string,model:string,speed:string,cost:{unit:string;amount:number},tools:number,inherited=false)=>{
    const {amount}=cost;
    const breakdown={input:amount/2,cache:amount/4,output:amount/4,reasoning:id==='b'?null:amount/8};
    add.run(source,id,tools,JSON.stringify({id,at,dimensions:{model,speed},cost:{...cost,complete:true,breakdown},inherited,
      tokens:{total_tokens:100,input_tokens:90,cached_input_tokens:40,output_tokens:10,reasoning_output_tokens:5}}));
  };
  addRequest('a','2026-11-29T15:30:00.000Z','first','default',{unit:'credits',amount:25},0);
  addRequest('b','2026-11-29T16:30:00.000Z','first','default',{unit:'USD',amount:2},2);
  addRequest('c','2026-11-30T17:00:00.000Z','first','default',{unit:'CNY',amount:5},0);
  addRequest('copied','2026-11-30T17:00:00.000Z','inherited','fast',{unit:'USD',amount:200},0,true);
  addRequest('fast','2026-11-30T17:00:00.000Z','second','fast',{unit:'USD',amount:4},1);
  const report=(query:Record<string,unknown>)=>readTabUsageReport(sessionAgentContext(work),
    tabUsageReportQuery.parse({timezone:'Asia/Taipei',...query}))!.rows;
  expect(report({view:'hour',from:'2026-11-30',to:'2026-11-30'})).toMatchObject([
    {label:'2026-11-30 00:00',usage:{requests:1,tool_calls:2,cost:{unit:'USD',breakdown:{input:1,cache:0.5,output:0.5,reasoning:null}}}},
  ]);
  expect(readSessionListUsage([work]).get(work.id)).toEqual(report({view:'total'})[0].usage);
  expect(report({view:'week'}).map(row=>row.label)).toEqual(['2026-11-30','2026-11-23']);
  expect(report({view:'month'}).map(row=>row.label)).toEqual(['2026-12','2026-11']);
  expect(report({view:'speed',group:['fast']}).map(row=>row.label)).toEqual(['second']);
  expect(report({view:'day',filters:{label:{text:'second'}}})).toMatchObject([
    {label:'2026-12-01',usage:{tokens:{total_tokens:100}}},
  ]);
  expect(report({view:'day',group:['2026-12-01'],filters:{label:{text:'second'}}}).map(row=>row.label))
    .toEqual(['second']);
  expect(report({view:'models',filters:{label:{text:'FIRST'}}})).toMatchObject([
    {label:'first',detail:'default',usage:{tokens:{total_tokens:300,reasoning_output_tokens:15},requests:3,tool_calls:2,
      cost:{amount:null},costs:[
        {unit:'CNY',amount:5,complete:true,breakdown:{input:2.5,cache:1.25,output:1.25,reasoning:0.625}},
        {unit:'USD',amount:3,complete:true,breakdown:{input:1.5,cache:0.75,output:0.75,reasoning:null}},
      ]}},
  ]);
  expect(report({view:'models',filters:{cost:{min:4}}}).map(row=>row.label)).toEqual(['second']);
});

it.each(['claude','codex'])('uses exact clean model totals and falls back on corrected or undated %s requests',agent=>{
  const work=tab('report','model-report',null,'own',agent);
  const source=receipt('model-report',0,0,'USD',agent);
  const db=getDb();
  const insert=db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)");
  const add=(id:string,at:string|null, inherited=false)=>insert.run(source,id,2,JSON.stringify({
    id,at,inherited,dimensions:{model:'large',speed:'fast'},
    tokens:{input_tokens:90,cached_input_tokens:40,output_tokens:10,total_tokens:100,reasoning_output_tokens:5},
    cost:{unit:'USD',amount:4,complete:true,breakdown:{input:2,cache:1,output:1,reasoning:null}},
  }));
  const report=(filters={})=>readTabUsageReport(sessionAgentContext(work),tabUsageReportQuery.parse({view:'models',...filters}))!.rows;
  for(let i=0;i<80;i++)add(String(i),'2026-12-03T00:00:00Z');
  add('copy','2026-12-03T00:00:00Z',true);
  // Use raw receipts as the oracle, including inherited-copy exclusion.
  db.exec('SAVEPOINT detailed');
  db.prepare('INSERT INTO statistics_day_changes SELECT DISTINCT day,source FROM statistics_daily WHERE source=?').run(source);
  const exact=report();
  db.exec('ROLLBACK TO detailed; RELEASE detailed');
  db.function('decode_receipt',{varargs:true},()=>{throw Error('unnecessary detail read');});
  try {
    expect(readSessionListUsage([work]).get(work.id)).toEqual(exact[0].usage);
    expect(report()).toEqual(exact);
    expect(report({from:'2026-12-03',to:'2026-12-03'})).toEqual(exact);
    for (const view of ['day','week','month','total','model','speed']) {
      expect(report({view,timezone:'America/New_York'})[0].usage).toEqual(exact[0].usage);
    }
    expect(report({view:'model',group:['large','fast'],timezone:'America/New_York'})[0].label).toBe('2026-12-02');
    expect(report({from:'2026-12-03',timezone:'America/New_York'})).toEqual([]);
    expect(report({to:'2026-12-02',timezone:'America/New_York'})).toEqual(exact);
    expect(report()[0].usage).toMatchObject({requests:80,tool_calls:160,tool_rounds:80,tokens:{total_tokens:8000},cost:{amount:320}});
  } finally {registerStatisticsCodec(db);}
  add('boundary','2026-12-03T18:00:00Z');
  expect(report({from:'2026-12-03',timezone:'America/New_York'})[0].usage?.requests).toBe(1);
  expect(report({view:'day',timezone:'America/New_York'}).map(row=>[row.label,row.usage?.requests]))
    .toEqual([['2026-12-03',1],['2026-12-02',80]]);
  expect(report({to:'2026-12-02',timezone:'America/New_York'})[0].usage?.requests).toBe(80);
  db.prepare("DELETE FROM statistics_receipts WHERE source=? AND request_id='boundary'").run(source);
  db.prepare("DELETE FROM statistics_receipts WHERE source=? AND request_id='0'").run(source);
  expect(report()[0].usage?.requests).toBe(79);
  add('untimed',null);
  expect(report()[0].usage?.requests).toBe(80);
  splitStatistics(db,4);
  expect(readSessionListUsage([work]).get(work.id)).toEqual(report()[0].usage);
  expect(report({from:'2026-12-01'})[0].usage?.requests).toBe(79);
});

it.each([['claude',0],['codex',0],['claude',4],['codex',2]] as const)('keeps %s report decoding off the server connection with %i statistics files and enforces access',async (agent,count)=>{
  const work=tab('worker','report-source',null,'own',agent);
  const source=receipt('report-source',0,0,'USD',agent);
  const db=getDb();
  db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,1,?)").run(source,'current',
    JSON.stringify({id:'current',at:null,dimensions:{model:'short'},tokens:{input_tokens:90,cached_input_tokens:10,output_tokens:10,total_tokens:100}}));
  if(count)splitStatistics(db,count);
  const app=Fastify();
  await app.register(websocket);
  app.addHook('onRequest',authHook);
  await app.register(agentRoutes,{prefix:'/api'});
  const service=await import('../src/services/usage-queries.js');
  const stop=service.startUsageQueries();
  const url='/api/sessions/worker/conversation/usage-report';
  const read=(user:string)=>app.inject({url,query:{query:'{"view":"models"}'},headers:{cookie:'agentmanager_session='+createSession(user)}});
  try{
    const expected=readTabUsageReport(sessionAgentContext(work),tabUsageReportQuery.parse({view:'models'}));
    expect(expected?.rows[0].usage?.tokens?.total_tokens).toBe(100);
    db.function('decode_receipt',{varargs:true},()=>{throw Error('server decoded report');});
    const reply=await read(owner);
    expect(reply.statusCode,reply.body).toBe(200);
    expect(reply.json().report).toEqual(expected);
    expect(reply.headers['cache-control']).toBe('private, no-store');
    const denied=await read(createUser({username:'denied',password:'password1'}).id);
    expect(denied.statusCode).toBeGreaterThanOrEqual(403);
    expect(denied.json()).not.toHaveProperty('report');
    const query=service.queryUsageReport;
    const spy=vi.spyOn(service,'queryUsageReport');
    try {
      spy.mockRejectedValueOnce(Object.assign(Error('reader offline'),{statusCode:503}));
      expect((await read(owner)).statusCode).toBe(503);
      spy.mockImplementationOnce(async(...args)=>{
        const value=await query(...args);
        db.prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run('replacement',work.id);
        return value;
      });
      const stale=await read(owner);
      expect(stale.statusCode).toBe(404);
      expect(stale.json()).not.toHaveProperty('report');
    } finally {spy.mockRestore();}
  }finally{registerStatisticsCodec(db);await stop();await app.close();}
},15000);

it('decodes an unaggregated receipt once and never decodes a filtered-out request',()=>{
  const work=tab('details','details-source');
  const source=receipt('details-source',0,0);
  const db=getDb();
  const insert=db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,1,?)");
  for(const [i,day] of ['01','02','03'].entries()){
    insert.run(source,String(i),JSON.stringify({id:String(i),at:'2026-12-'+day+'T12:00:00Z',dimensions:{model:'one'}}));
  }
  const ids:string[]=[];
  db.function('decode_receipt',{varargs:true},(...args:unknown[])=>{
    ids.push(String(args[1]));
    return JSON.stringify({dimensions:{model:'one'}});
  });
  try {
    const result=readTabUsageReport(sessionAgentContext(work),tabUsageReportQuery.parse({
      view:'models',from:'2026-12-02',to:'2026-12-02',timezone:'Asia/Taipei',
    }));
    expect(result?.rows[0].usage?.requests).toBe(1);
    expect(ids).toEqual(['1']);
  } finally {registerStatisticsCodec(db);}
});

it('invalidates repeated heavy reports on historical corrections and isolates query dimensions',async()=>{
  const work=tab('long','legacy');
  const source=receipt('legacy',0,0);
  const db=getDb();
  const insert=db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,1,?)");
  db.transaction(()=>{
    for(let i=0;i<2000;i++)insert.run(source,String(i),JSON.stringify({
      id:String(i),at:null,dimensions:{model:i%2?'first':'second',speed:'fast'},
      tokens:{input_tokens:20,cached_input_tokens:10,output_tokens:10,total_tokens:30},
    }));
  })();
  const {startUsageQueries,queryUsageReport}=await import('../src/services/usage-queries.js');
  const stop=startUsageQueries();
  const params=tabUsageReportQuery.parse({view:'models'});
  const read=()=>queryUsageReport(work,params);
  try{
    const first=await read();
    expect(first?.rows.map(r=>r.usage?.requests)).toEqual([1000,1000]);
    expect(await read()).toEqual(first);
    expect((await queryUsageReport(work,{...params,from:'2026-01-01'}))?.rows).toEqual([]);
    expect((await queryUsageReport(tab('empty','other-source'),params))?.rows).toEqual([]);
    await read();
    db.prepare('DELETE FROM statistics_receipts WHERE source=? AND request_id=?').run(source,'0');
    expect((await read())?.rows.map(r=>r.usage?.requests)).toEqual([1000,999]);
  }finally{await stop();}
},15000);

it('reuses unchanged list totals and invalidates corrections and retained bindings independently on four shards',()=>{
  const work=tab('cache','cache-native');
  const other=tab('unrelated','other-native');
  const db=getDb(),source=receipt('cache-native',0,0),second=receipt('other-native',0,0);
  const add=db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,0,?)");
  for(const key of [source,second])for(const id of ['first','last']){
    add.run(key,id,JSON.stringify({id,at:null,tokens:{total_tokens:25}}));
  }
  splitStatistics(db,4);
  const cache=new Map();
  const sql=vi.spyOn(db,'prepare');
  const read=db.transaction(()=>readSessionListUsage([work,other],cache));
  expect(read().get(work.id)?.requests).toBe(2);
  db.function('decode_receipt',{varargs:true},()=>{throw Error('unchanged receipts decoded');});
  try{expect(read().get(other.id)?.requests).toBe(2);}
  finally{registerStatisticsCodec(db);}
  const schema=statisticsSchema(db,source);
  db.prepare(`DELETE FROM ${schema}.statistics_receipts WHERE source=? AND request_id='first'`).run(source);
  expect(read().get(work.id)?.requests).toBe(1);
  db.prepare(`INSERT INTO ${schema}.session_tab_usage_sources VALUES(?,?,NULL,?,?)`)
    .run(other.id,source,other.project_id,owner);
  expect(read().get(other.id)?.requests).toBe(3);
  db.prepare(`UPDATE ${schema}.session_tab_usage_sources SET owner_id=NULL WHERE source=?`).run(source);
  expect(read().get(other.id)?.requests).toBe(2);
  expect(sql.mock.calls.filter(([query])=>String(query).includes('tab_usage_aggregate'))).toHaveLength(1);
  sql.mockRestore();
});

it('tracks only bound receipt changes, including undated corrections and source moves',async()=>{
  const {tabReportRevision}=await import('../src/services/session-statistics.js');
  const work=tab('versions','one');
  const db=getDb(),source=receipt('one',0,0),other=receipt('two',0,0);
  const stamp=()=>tabReportRevision(sessionAgentContext(work));
  const before=stamp();
  const add=db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,1,?)");
  const fact=JSON.stringify({id:'x',at:null,dimensions:{model:'test'},tokens:{total_tokens:30}});
  add.run(other,'x',fact);
  expect(stamp()).toBe(before);
  db.prepare("UPDATE statistics_receipts SET source=? WHERE source=? AND request_id='x'").run(source,other);
  const moved=stamp();
  expect(moved).not.toBe(before);
  db.prepare("UPDATE statistics_receipts SET tool_calls=2 WHERE source=? AND request_id='x'").run(source);
  const corrected=stamp();
  expect(corrected).not.toBe(moved);
  db.prepare("UPDATE statistics_receipts SET source=? WHERE source=? AND request_id='x'").run(other,source);
  expect(stamp()).not.toBe(corrected);
  const unbound=stamp();
  db.prepare('INSERT INTO session_tab_usage_sources VALUES(?,?,NULL,?,?)').run(work.id,other,work.project_id,work.created_by_user_id);
  expect(stamp()).not.toBe(unbound);
});

it('aggregates history lists outside the HTTP connection and rejects a stale binding before returning usage',async()=>{
  const {sessionRoutes}=await import('../src/routes/sessions.js');
  const service=await import('../src/services/usage-queries.js');
  tab('list-worker','source');
  receipt('source',100,2,'USD','codex','native',90);
  splitStatistics(getDb(),2);
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(sessionRoutes,{prefix:'/api'});
  const stop=service.startUsageQueries();
  const read=()=>app.inject({url:'/api/sessions?session_id=list-worker&view=summary&include_usage=1',
    headers:{cookie:'agentmanager_session='+createSession(owner)}});
  try{
    getDb().function('decode_receipt',{varargs:true},()=>{throw Error('main thread decoded usage');});
    const res=await read();
    expect(res.statusCode,res.body).toBe(200);
    expect(res.json().sessions[0].recorded_usage.tokens.total_tokens).toBe(100);
    const query=service.querySessionListUsage;
    const hook=vi.spyOn(service,'querySessionListUsage');
    try{
      hook.mockImplementationOnce(async sessions=>{
        const result=await query(sessions);
        getDb().exec("UPDATE sessions SET native_session_id='new' WHERE id='list-worker'");
        return result;
      });
      const stale=await read();
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).not.toHaveProperty('sessions');
      hook.mockImplementationOnce(async sessions=>{
        const result=await query(sessions);
        getDb().prepare('DELETE FROM auth_sessions WHERE user_id=?').run(owner);
        return result;
      });
      expect((await read()).statusCode).toBe(403);
      hook.mockRejectedValueOnce(Error('reader unavailable'));
      expect((await read()).statusCode).toBe(503);
    }finally{hook.mockRestore();}
  }finally{await stop();await app.close();}
},30000);

it('tracks Freehand calls and lifecycle boundaries across a rotation without counting turn totals as calls',async()=>{
  const {mkdir}=await import('node:fs/promises');
  const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
  const id='acfe0000-0000-0000-0000-000000000009';
  tab('life',id,null,'own','freehand');
  getDb().prepare("UPDATE sessions SET agent_environment_id='fixture' WHERE id='life'").run();
  const home=homeFor('freehand',id),log=new Journal(home,true);
  log.bind({owner,remote:'fixture',environment:'fixture',model:'small'});
  log.save({id:'end',role:'assistant',content:'',statistics:{sequence:1,item_at:'2026-12-01T16:01:00Z',requests:4,tokens:{input_tokens:750,output_tokens:50,total_tokens:800},cost:{unit:'USD',amount:1.27,complete:true},tool_calls:0,tool_rounds:0,complete:true}});
  log.close();
  const dir=home+'/sessions/fixture/log';await mkdir(dir,{recursive:true});
  const ts=Date.parse('2026-12-01T16:00:00Z')/1000;
  const call={kind:'model_call',ts,status:'completed',output_tokens:25,input_tokens:500,cached_tokens:400,model:'small',latency_s:1,request:'not-public'};
  await writeFile(dir+'/journal.jsonl',[call,{kind:'transcript_edit',ts:ts+1,text:'not-public'},{...call,ts:ts+2,model:'large',input_tokens:250,cached_tokens:50}, {kind:'assistant',text:'not-public'}].map(x=>JSON.stringify(x)).join('\n')+'\n{"partial"');
  const q=parseInsights({scope:'tab',agent:'life',from:'0',timeline:'1',until:String(Date.now())});
  expect(q).toBeTruthy();
  expect(parseInsights({scope:'mine',timeline:'1'})).toBeNull();
  const read=()=>readInsights(q!,{viewer:owner,context:sessionAgentContext(getSession('life')!)});
  const minutes=()=>readInsights({...q!,timeline:undefined,interval:'minute'},{viewer:owner,context:sessionAgentContext(getSession('life')!)});
  expect(minutes().points).toMatchObject([{at:ts*1000, requests:2,output:50,total:800,cost:null}]);
  expect(minutes().summary).toMatchObject({cost:1.27,requests:4,input:750,output:50,total:800});
  expect(minutes().settled).toBe(false);
  expect(minutes().summary).toMatchObject({success:2,duration:1000,timed:2,ttft:null});
  const live=read();
  expect(live.summary.requests).toBe(4);
  const by=(interval:'request'|'turn')=>readInsights({...q!,timeline:undefined,interval},{viewer:owner,context:sessionAgentContext(getSession('life')!)});
  expect(by('request')).toMatchObject({count:2,partial:true,omittedRequests:2,summary:{total:800,requests:4,cost:1.27}});
  expect(by('turn')).toMatchObject({count:1,summary:{total:800,requests:4,cost:1.27}});
  expect(live.timeline?.calls).toMatchObject([{input:500,read:400,fresh:100},{input:250,read:50,fresh:200}]);
  expect(live.timeline?.events.map(e=>e.kind)).toEqual(expect.arrayContaining(['edit','model']));
  expect(JSON.stringify(live.timeline)).not.toContain('not-public');
  const ctx=sessionAgentContext(getSession('life')!);
  const {retainTrace}=await import('../src/services/agent-timeline.js');
  const snapshot=snapshotConversation('life');
  activateFreshConversation('life',snapshot,'acfe0000-0000-0000-0000-000000000010');
  retainTrace(ctx,'brief','freehand');
  expect(read().timeline?.events.map(e=>e.kind)).not.toContain('brief');
  q!.until=Date.now()+1;
  expect(read().timeline?.calls).toHaveLength(2);
  expect(minutes().count).toBe(2);
  expect(by('turn').rows).toMatchObject([{engine:'freehand',origin:'平台内'}]);
  expect(minutes().summary).toMatchObject({cost:1.27,requests:4,total:800});
  expect(read().timeline?.events.map(e=>e.kind)).toContain('brief');
  getDb().prepare("UPDATE sessions SET project_id='other' WHERE id='life'").run();
  expect(read().timeline?.calls).toHaveLength(0);
});

it.each(agentDescriptors().map(d=>d.id))('shows only attributable readings in the %s agent timeline',async agent=>{
  const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
  const id='acfe0000-0000-0000-0000-000000000020';
  tab('activity',id,null,'own',agent);
  const ledger=!!getAgent(agent).statistics.facts;
  const at='2026-12-01T16:01:00Z',tokens={input_tokens:500,cached_input_tokens:450,total_tokens:550};
  if(ledger){
    const source=receipt(id,550,2,'USD',agent);
    for(const state of ['accepted','completed'])getDb().prepare(`INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)`)
      .run(source,state,at,JSON.stringify({action:'compact',state}));
    getDb().prepare(`INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)`)
      .run(source,'entry',1,JSON.stringify({id:'entry',at,tokens,dimensions:{model:'example'}}));
  }else{
    getDb().prepare("UPDATE sessions SET agent_environment_id='fixture' WHERE id='activity'").run();
    const journal=new Journal(homeFor(agent,id),true);
    try{
      journal.bind({owner,remote:'fixture',environment:'fixture',model:'example'});
      journal.save({id:'done',role:'assistant',content:'',statistics:{sequence:1,item_at:at,requests:3,tokens,tool_calls:2,tool_rounds:1,complete:true}});
    }finally{journal.close();}
  }
  const access={viewer:owner,context:sessionAgentContext(getSession('activity')!)};
  const q={scope:'tab',agent:'activity',from:'0'};
  const report=readInsights(parseInsights({...q,timeline:'1'})!,access);
  expect(report.timeline?.calls).toMatchObject([{engine:agent,segment:1,input:500,read:450,fresh:50,...(ledger?{}:{turn:true,requests:3})}]);
  expect(report.summary.requests).toBe(ledger?1:3);
  expect(report.timeline?.events).toEqual(ledger?[{at:Date.parse(at),kind:'compact'}]:[]);
  expect(readInsights(parseInsights(q)!,access).timeline).toBeUndefined();
  expect(parseInsights({...q,timeline:'1',model:'foo'})).toBeNull();
});

it.each(agentDescriptors().filter(d=>!!getAgent(d.id).statistics.settledTurns).map(d=>d.id))(
  'uses verified %s gateway calls for closed and running turns without duplicating totals',async engine=>{
    const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
    const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
    const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
    initSubscriptionUsage(getDb());
    const id='acfe0000-0000-0000-0000-000000000101';
    tab('meter',id,null,'own',engine);
    getDb().prepare("UPDATE sessions SET agent_environment_id='fixture' WHERE id='meter'").run();
    const access={viewer:owner,context:sessionAgentContext(getSession('meter')!)};
    const log=new Journal(homeFor(engine,id),true);
    const at=Date.parse('2026-12-01T16:00:00Z');
    const tokens={input_tokens:90,cached_input_tokens:80,output_tokens:10,total_tokens:100};
    const send=(offset:number,turn:string,native=id,project='own')=>recordApiReceipt('provider:example',at+offset,'',owner,'small',tokens,'r'+offset,
      {unit:'USD',amount:offset/100},undefined,{engine,tab:'meter',native,turn,project,stream:true,duration:5,ttft:2,status:'success'});
    const close=()=>log.save({id:'reply',role:'assistant',content:'',turn_id:'one',statistics:{turn_id:'one',sequence:1,item_at:new Date(at+60000).toISOString(),requests:2,
      tokens:{total_tokens:200},cost:{unit:'USD',amount:.03,complete:true},tool_calls:3,tool_rounds:1,complete:true}});
    try {
      log.bind({owner,remote:'fixture',environment:'fixture',model:'small'});
      send(1,'one');send(2,'one');close();send(3,'foreign','wrong');send(4,'other',id,'other');send(60001,'two');
      const read=(interval:string,from=at,until=at+70000)=>readInsights(parseInsights({scope:'tab',agent:'meter',interval,from:String(from),until:String(until)})!,access);
      for(const interval of ['request','turn','minute','hour','day']){
        const report=read(interval);
        expect(report.summary).toMatchObject({requests:3,total:300,priced:3,timed:3});
        expect(report.summary.cost).toBeCloseTo(600.04);
      }
      expect(read('turn').points.map(p=>p.requests)).toEqual([2,1]);
      expect(read('minute').points.map(p=>p.requests)).toEqual([2,1]);
      expect(read('request',at+2,at+3).summary).toMatchObject({requests:1,cost:.02});
      expect(read('turn',at,at+60000).summary.tools).toBe(3);
    } finally {log.close();}
  });

it('keeps early calls and events in a long agent trajectory',async()=>{
 const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
 const id='acfe0000-0000-0000-0000-000000000021';
 tab('long',id,null,'own','codex');
 const source=receipt(id,2100,2,'USD','codex');
 const at=Date.parse('2026-12-01T16:01:00Z');
 const insert=getDb().prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,?,?)");
 const compact=getDb().prepare("INSERT INTO session_statistics_events VALUES(?,?,?,1,'native',NULL,?)");
 for(let i=0;i<2100;i++){
   const time=new Date(at+i).toISOString();
   insert.run(source,'r'+i,1,JSON.stringify({id:'r'+i,at:time,tokens:{input_tokens:i,total_tokens:i+1}}));
   if(i%4===0)compact.run(source,'c'+i,time,JSON.stringify({action:'compact',state:'completed'}));
 }
 const q=parseInsights({scope:'tab',agent:'long',from:'0',timeline:'1'});
 const t=readInsights(q!,{viewer:owner,context:sessionAgentContext(getSession('long')!)}).timeline!;
 expect(t.calls).toHaveLength(2100);
 expect(t.calls[0].at).toBe(at);
 expect(t.events).toHaveLength(525);
 expect(t.limited).toBe(false);
});

it('counts independent Freehand tool events only within the matching completed model step',async()=>{
 const {mkdir}=await import('node:fs/promises');
 const {readCallTrace}=await import('../src/services/agents/freehand/call-trace.js');
 const home=homeFor('freehand','acfe0000-0000-0000-0000-000000000099');
 const dir=home+'/sessions/fixture/log';await mkdir(dir,{recursive:true});
 const model={kind:'model_call',status:'completed',turn:1,ts:1};
 const tool={kind:'tool_call',turn:1,ts:2,args:'private'.repeat(2000)};
 const rows=[model,tool,{...tool,kind:'tool_result'},tool,{...model,turn:2,ts:3},tool,{kind:'turn_end',turn:2,ts:4},{...model,turn:3,ts:5}];
 await writeFile(dir+'/journal.jsonl',rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
 const trace=readCallTrace(home,'fixture');
 expect(trace?.calls.map(c=>c.tools)).toEqual([2,0,undefined]);
 expect(JSON.stringify(trace)).not.toContain('private');
});

it('recovers unique gateway tool counts only from the bound trace without moving totals',async()=>{
 const {mkdir}=await import('node:fs/promises');
 const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
 const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
 const {recoverTraceTools,repairTraceIdentity}=await import('../src/services/agent-timeline.js');
 initSubscriptionUsage(getDb());
 const native='acfe0000-0000-0000-0000-000000000098';
 tab('recover',native,null,'own','freehand');
 getDb().prepare("UPDATE sessions SET agent_environment_id='fixture' WHERE id='recover'").run();
 const home=homeFor('freehand',native),log=new Journal(home,true);
 log.bind({owner,remote:'fixture',environment:'fixture',model:'small'});log.close();
 const dir=home+'/sessions/fixture/log';await mkdir(dir,{recursive:true});
 const model={kind:'model_call',turn:1,ts:101,latency_s:1,status:'completed',input_tokens:20,cached_tokens:10,output_tokens:2,model:'small-build',request_model:'small'};
 const rows=[model,{kind:'tool_call',turn:1,ts:101},{...model,turn:2,ts:111},{kind:'turn_end',turn:2,ts:112}];
 await writeFile(dir+'/journal.jsonl',rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
 for(const [i,at] of [100000,110000,110000,120000].entries())recordApiReceipt('provider:fixture',at,'',owner,'small',
  {input_tokens:20,cached_input_tokens:10,output_tokens:2,total_tokens:22},'id'+i,undefined,undefined,
  {engine:'freehand',tab:'recover',native,project:'own',stream:true,status:'success',duration:1000});
 const ctx=sessionAgentContext(getSession('recover')!);
 expect(getAgent('freehand').statistics.callTrace!(ctx)?.calls[0].model).toBe('small-build');
 expect(recoverTraceTools(ctx)).toBe(1);
 expect(recoverTraceTools(sessionAgentContext(getSession('recover')!))).toBe(0);
 expect(getDb().prepare(`SELECT telemetry->>'$.tools' FROM subscription_receipts ORDER BY seq`).pluck().all()).toEqual([1,null,null,null]);
 const cwd=getDb().prepare("SELECT path FROM projects WHERE id='own'").pluck().get();
 getDb().prepare('UPDATE subscription_receipts SET telemetry=NULL,cwd=?,account=?').run(cwd,'fixture');
 expect(repairTraceIdentity()).toBe(1);
 expect(repairTraceIdentity()).toBe(0);
 expect(getDb().prepare(`SELECT telemetry->>'$.engine' FROM subscription_receipts ORDER BY seq`).pluck().all())
   .toEqual(['freehand',null,null,null]);
 expect(getDb().prepare(`SELECT sum(requests),sum(tokens->>'$.total_tokens') FROM subscription_receipts`).raw().get()).toEqual([4,88]);
 getDb().prepare('UPDATE subscription_receipts SET telemetry=NULL').run();
 await writeFile(dir+'/journal.jsonl',[...rows,model].map(x=>JSON.stringify(x)).join('\n')+'\n');
 expect(repairTraceIdentity()).toBe(0);
});

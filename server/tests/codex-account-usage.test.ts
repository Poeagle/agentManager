import * as stream from '../src/services/agents/codex/stream.js';
import {beforeEach,afterEach,it,expect,vi,onTestFinished} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {closeDb,getDb,initDb} from '../src/db/index.js';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,appendFile,utimes,rm,copyFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initAccountUsage,collectAccountUsage,cachedAccountUsage,cachedGroupUsage,backfillUsageHours,stopUsageScans,refreshUsageRules,USAGE_RULE_VERSION} from '../src/services/agents/codex/account-usage.js';
import {startAccountUsage,stopAccountUsage} from '../src/services/agents/codex/usage-collector.js';
import {cachedAccountStatus} from '../src/services/agents/codex/account-status.js';
import * as environments from '../src/services/agents/codex/environments.js';
import {currentCodexEngine} from '../src/services/agents/codex/engine-context.js';
const backfillChecks=vi.fn();
const writeAttempt=vi.fn();
vi.mock('../src/services/agents/codex/usage-collection-jobs.js', async () => {
 const usage = await import('../src/services/agents/codex/account-usage.js');
 const csv = await import('../src/services/agents/codex/usage-csv-export.js');
 return {
  runUsageJob: async (job: import('../src/services/agents/codex/usage-collection-jobs.js').UsageJob) => {
   if(job.kind==='collect')await usage.collectAccountUsage(job.account,job.options);
   if(job.kind==='publish'||job.kind==='prepare'){await usage.refreshUsageRules(job.account);csv.exportUsageCsv(job.account,{defer:job.kind==='prepare'});}
   if(job.kind==='persist'){writeAttempt();csv.persistUsageCsv(job.account);}
   if(job.kind==='backfill'){backfillChecks(job);await usage.backfillUsageHours(job.account);}
  },
  stopUsageJobs: usage.stopUsageScans,
 };
});
import {accountCommandInput,localCommandInput} from '../src/services/agents/codex/account-transport.js';
vi.mock('../src/services/agents/codex/account-transport.js',async original=>({...await original<typeof import('../src/services/agents/codex/account-transport.js')>(),accountCommandInput:vi.fn(),localCommandInput:vi.fn()}));
import {updateAgentManagement} from '../src/services/agents/management-store.js';
import * as engineBalance from '../src/services/agents/codex/engine-balance.js';
import {initModelPricing,pricingSources,refreshModelPricing} from '../src/services/agents/model-pricing.js';
import {exportUsageCsv,usageCsvPending} from '../src/services/agents/codex/usage-csv-export.js';
import {readUsageCsv,usageCsvDirectory} from '../src/services/agents/codex/usage-csv.js';
import {resolveTargetUsage} from '../src/services/agents/codex/usage-target.js';
import {nativeScanner,USAGE_SCAN} from '../src/services/agents/codex/usage-scanner.js';
let fixture:ReturnType<typeof createTestDatabase>;
const tokens={total_tokens:10,input_tokens:10,cached_input_tokens:null,output_tokens:0,reasoning_output_tokens:null};
const row={day:'2026-01-01',cwd:'/project',model:null,tier:null,requests:1,tokens};
it('recovers recorded hours from real history while retaining unknown deleted history',async()=>{
 const home=await mkdtemp(join(tmpdir(),'usage-hours-')),old=process.env.CODEX_HOME,oldZone=process.env.TZ;process.env.CODEX_HOME=home;process.env.TZ='UTC';
 const header=JSON.stringify({type:'session_meta',payload:{id:'hour-session',cwd:'/project'}})+'\n';
 const turn=(id:string,time:string,total:number,last:number)=>JSON.stringify({type:'turn_context',payload:{turn_id:id,model:'gpt-6.1-sol'}})+'\n'+JSON.stringify({type:'event_msg',timestamp:time,payload:{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{...tokens,input_tokens:last,total_tokens:last}}}})+'\n';
 try{
  await mkdir(join(home,'sessions'));const path=join(home,'sessions','sample.jsonl');await writeFile(path,header+turn('a','2026-01-01T01:12:00Z',10,10)+turn('b','2026-01-01T02:03:00Z',30,20));
  vi.mocked(localCommandInput).mockImplementation((script,input)=>new Promise((resolve,reject)=>{const child=execFile(nativeScanner??'python3',nativeScanner?[]:['-c',script],{maxBuffer:1024*1024},(error,out)=>error?reject(error):resolve(out));child.stdin!.end(input);}));
  await collectAccountUsage('native');const original=cachedAccountUsage('native').rows[0].tokens.total_tokens;expect(original).toBe(30);
  const stale = 'f'.repeat(64);
  getDb().prepare("INSERT INTO codex_usage_file_checkpoints VALUES('native',?,'{}')").run(stale);
  await collectAccountUsage('native');
  expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1])).not.toHaveProperty('known_events');
  expect(getDb().prepare("SELECT file_id FROM codex_usage_file_checkpoints WHERE account='native'").all()).toHaveLength(1);
  expect(getDb().prepare("SELECT 1 FROM codex_usage_file_checkpoints WHERE file_id=?").get(stale)).toBeUndefined();
  getDb().prepare('UPDATE codex_usage_dedup_events SET hour=NULL WHERE account=?').run('native');
  await backfillUsageHours('native');const hours=cachedGroupUsage(['native'],'hour',true);
  expect(hours.partial).toBe(false);expect(hours.rows.map(r=>[r.hour,r.tokens.total_tokens])).toEqual([['2026-01-01T02:00:00+00:00',20],['2026-01-01T01:00:00+00:00',10]]);
  expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(original);
  await collectAccountUsage('native',{rebuild:true});expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(30);expect(cachedGroupUsage(['native'],'hour',true).rows).toHaveLength(2);
  getDb().prepare('UPDATE codex_usage_dedup_status SET ready=0 WHERE account=?').run('native');await collectAccountUsage('native');
  expect(getDb().prepare('SELECT ready FROM codex_usage_dedup_status WHERE account=?').get('native')).toEqual({ready:1});expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(30);
  await appendFile(path,JSON.stringify({type:'event_msg',timestamp:'2026-01-01T03:00:00Z',payload:{type:'token_count',info:{total_token_usage:{},last_token_usage:{}}}})+'\n');
  await collectAccountUsage('native',{rebuild:true});expect(cachedAccountUsage('native')).toMatchObject({initialized:true,partial:true,rows:[{tokens:{total_tokens:30}}]});
  await utimes(path,new Date('2026-01-01T00:00:00Z'),new Date('2026-01-01T00:00:00Z'));await collectAccountUsage('native');expect(cachedAccountUsage('native')).toMatchObject({partial:true,error:'部分记录不可读取或缺少统计字段'});
  const realScanner=vi.mocked(localCommandInput).getMockImplementation()!;vi.mocked(localCommandInput).mockRejectedValueOnce(Error('fixture read failure'));
  await expect(collectAccountUsage('native',{rebuild:true})).rejects.toThrow('保留上次成功数据');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(30);vi.mocked(localCommandInput).mockImplementation(realScanner);
  getDb().prepare('UPDATE codex_usage_dedup_events SET hour=NULL WHERE account=?').run('native');getDb().prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=0 WHERE account=?').run('native');await rm(path);
  await backfillUsageHours('native');expect(cachedGroupUsage(['native'],'hour',true)).toMatchObject({partial:true,rows:[{hour:null,tokens:{total_tokens:30}}]});expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(30);
  await collectAccountUsage('native',{rebuild:true});expect(cachedAccountUsage('native').rows).toEqual([]);
 }finally{if(old===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=old;if(oldZone===undefined)delete process.env.TZ;else process.env.TZ=oldZone;await rm(home,{recursive:true,force:true});}
},30000);
function response(input:string,rows:any[],options:Record<string,unknown>={}){
 const request=JSON.parse(input),known=Buffer.from(request.known_events||'','base64'),seen=new Set<string>();for(let i=0;i<known.length;i+=32)seen.add(known.subarray(i,i+32).toString('hex'));
 if(request.candidate_page&&!request.replay&&!options.events&&rows.every(r=>r.requests===1)){
  const candidates=rows.map(r=>{const key=createHash('sha256').update(JSON.stringify([r,0])).digest('hex');return {...r,key,alias_key:key,request_key:null};});
  return JSON.stringify({...request,candidates,checkpoints:{},errors:0,partial:false,events_truncated:false,...options});
 }
 const eventKeys:Record<string,Buffer[]>={},fresh=rows.filter(r=>{const keys=Array.from({length:r.requests},(_,i)=>createHash('sha256').update(JSON.stringify([r,i])).digest());if(keys.every(k=>seen.has(k.toString('hex'))))return false;(eventKeys[r.day]??=[]).push(...keys);return true;});
 return JSON.stringify({...request,rows:fresh,event_keys:Object.fromEntries(Object.entries(eventKeys).map(([day,keys])=>[day,Buffer.concat(keys).toString('base64')])),events:[],events_truncated:false,partial:false,errors:0,...options});
}
function respond(rows:any[]=[row],options:Record<string,unknown>={}){vi.mocked(localCommandInput).mockImplementation(async(_script,input)=>response(input,rows,options));}
beforeEach(()=>{vi.stubEnv('TZ','UTC');fixture=createTestDatabase();vi.stubEnv('HOME',fixture.dir);initModelPricing();initAccountUsage();respond();vi.mocked(accountCommandInput).mockImplementation(async(_c,_s,input)=>response(input,[row]));});
afterEach(async()=>{await stopAccountUsage();await stopUsageScans();fixture.cleanup();vi.restoreAllMocks();vi.resetAllMocks();vi.useRealTimers();vi.unstubAllEnvs();});

function runUsageScanner(script: string, input: string): Promise<string> {
 return new Promise((resolve, reject) => {
  const child = execFile(nativeScanner??'python3',nativeScanner?[]:['-c',script], { maxBuffer: 1024 * 1024 }, (error, output) => error ? reject(error) : resolve(output));
  child.stdin!.end(input);
 });
}

it('matches full-scan deduplication for old aliases, repeated copies, native receipts and unknown tokens', async () => {
 const nativeId = '019ff001-0000-7000-8000-000000000001';
 const home = join(fixture.dir, 'parity-home');
 const path = join(home, 'sessions', `rollout-${nativeId}.jsonl`);
 await mkdir(join(home, 'sessions'), { recursive: true });
 const line = (type: string, payload: object, timestamp = '2026-01-02T00:30:00Z') => JSON.stringify({ type, payload, timestamp }) + '\n';
 const meta = line('session_meta', { id: nativeId, cwd: '/v', model: 'gpt-6.1-sol' });
 const context = line('turn_context', { turn_id: 'legacy-turn' });
 const details: Record<string, number | null> = { input_tokens: 10, cached_input_tokens: 3, output_tokens: 5, reasoning_output_tokens: null, total_tokens: 15 };
 const echo = line('event_msg', { type: 'token_count', info: { total_token_usage: details, last_token_usage: details } });
 const request = (id: string, tier: string, usage = details) => line('token_usage_record', { response_id: id, service_tier: tier, usage });
 const options = { home, mode: 'full', day: '2026-01-02', timezone: 'Asia/Taipei', native_id: nativeId, includeEvents: true, baseline_at: '2026-01-01T00:00:00Z' };
 const scan = async (extra: object) => JSON.parse(await runUsageScanner(USAGE_SCAN, JSON.stringify({ ...options, ...extra })));
 await writeFile(path, meta + context + echo);
 const initial = await scan({});
 const legacyKey = Buffer.from(initial.event_keys['2026-01-02'], 'base64');
 getDb().prepare('INSERT INTO codex_usage_event_ids(account,event_id,day,timezone) VALUES(?,?,?,?)').run('native', legacyKey, '2026-01-02', options.timezone);
 const content = meta + context + request('previously-credited', 'default') + echo + request('new-standard', 'default')
  + request('new-fast', 'priority', { ...details, cached_input_tokens: null }) + request('new-fast', 'priority');
 await writeFile(path, content);
 await mkdir(join(home, 'archived_sessions'), { recursive: true });
 await writeFile(join(home, 'archived_sessions', `rollout-${nativeId}.jsonl`), content);
 const baseline = await scan({ known_events: legacyKey.toString('base64') });
 const bounded = await scan({ target_candidates: true });
 expect(bounded.progress.files_selected).toBe(2);
 expect(bounded.errors).toBe(baseline.errors);
 const optimized = resolveTargetUsage(getDb(), 'native', bounded.candidates);
 expect(optimized).toEqual({ rows: baseline.rows, events: baseline.events, event_keys: baseline.event_keys });
 expect(optimized?.rows).toMatchObject([{ tier: 'default', requests: 1 }, { tier: 'priority', requests: 1, tokens: { cached_input_tokens: null } }]);
});

it('preserves late historical usage across an export failure and restart', async () => {
 vi.useFakeTimers();
 vi.setSystemTime(new Date('2026-01-05T12:00:00Z'));
 const nativeId = '019ff001-0000-7000-8000-000000000002';
 const home = join(fixture.dir, 'late-home');
 const path = join(home, 'sessions', `rollout-${nativeId}.jsonl`);
 vi.stubEnv('CODEX_HOME', home);
 await mkdir(join(home, 'sessions'), { recursive: true });
 const receipt = (id: string, timestamp: string, n: number) => JSON.stringify({ type: 'token_usage_record', timestamp,
  payload: { response_id: id, usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: n } } }) + '\n';
 await writeFile(path, JSON.stringify({type:'session_meta',payload:{id:nativeId,cwd:'/late',model:'gpt-6.1-sol'}})+'\n'
  +receipt('old','2026-01-01T12:05:00Z',15)+receipt('today','2026-01-05T12:01:00Z',20));
 vi.mocked(localCommandInput).mockImplementation(runUsageScanner);
 await collectAccountUsage('native');
 const originalCsv = readUsageCsv('native');
 expect(usageCsvPending('native')).toBeUndefined();
 await collectAccountUsage('native', { nativeId });
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1])).toMatchObject({ target_candidates: true });
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1])).not.toHaveProperty('known_events');
 expect(usageCsvPending('native')).toBeUndefined();
 await appendFile(path, receipt('late', '2026-01-01T18:05:00Z', 30));
 await collectAccountUsage('native', { nativeId });
 expect(usageCsvPending('native')).toMatchObject({ from_day: '2026-01-01' });
 expect(readUsageCsv('native')).toEqual(originalCsv);
 const daily = cachedAccountUsage('native').rows;
 const hourly = cachedGroupUsage(['native'], 'hour', true).rows;
 expect(daily.map(row => [row.date, row.tokens.total_tokens])).toEqual([['2026-01-05', 20], ['2026-01-01', 45]]);
 expect(hourly.map(row => row.tokens.total_tokens)).toEqual([20, 30, 15]);
 const root = usageCsvDirectory('native');
 const { rename } = await import('node:fs/promises');
 await rename(root, `${root}.saved`);
 await writeFile(root, 'unavailable destination');
 try {
  expect(() => exportUsageCsv('native')).toThrow();
  expect(usageCsvPending('native')).toMatchObject({ from_day: '2026-01-01' });
 } finally {
  await rm(root);
  await rename(`${root}.saved`, root);
 }
 await rm(path);
 closeDb();
 await initDb();
 initAccountUsage();
 expect(usageCsvPending('native')).toMatchObject({ from_day: '2026-01-01' });
 expect(cachedAccountUsage('native').rows).toEqual(daily);
 await collectAccountUsage('native');
 expect(usageCsvPending('native')).toBeUndefined();
 expect(cachedAccountUsage('native').rows).toEqual(daily);
 expect(cachedGroupUsage(['native'], 'hour', true).rows).toEqual(hourly);
});

it('captures the final Codex request before platform history deletion and retains account consumption',async()=>{
 const native='019ff001-5555-7555-8555-555555555554';
 const root=join(fixture.dir,'codex-home'),directory=join(root,'sessions'),path=join(directory,`rollout-${native}.jsonl`);
 vi.stubEnv('CODEX_HOME',root);
 await mkdir(directory,{recursive:true});
 const line=(type:string,payload:object,timestamp='2026-11-20T00:00:00Z')=>JSON.stringify({type,payload,timestamp})+'\n';
 const usage=(id:string,input:number)=>line('token_usage_record',{turn_id:'turn',response_id:id,
   usage:{input_tokens:input,cached_input_tokens:0,output_tokens:5,reasoning_output_tokens:0,total_tokens:input+5}});
 await writeFile(path,line('session_meta',{id:native,cwd:fixture.dir})+line('event_msg',{type:'task_started',turn_id:'turn'})+usage('first',1024));
 vi.mocked(localCommandInput).mockImplementation((script,input)=>new Promise((resolve,reject)=>{
   const child=execFile(nativeScanner??'python3',nativeScanner?[]:['-c',script],{maxBuffer:1024*1024},(error,out)=>error?reject(error):resolve(out));
   child.stdin!.end(input);
 }));
 await collectAccountUsage('native');
 expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(1029);
 await appendFile(path,usage('last',2048)+line('event_msg',{type:'task_complete',turn_id:'turn'}));
 const {purgeSessionRecord}=await import('../src/services/session-manager.js');
 getDb().prepare("INSERT INTO sessions(id,task,status,cli_type,codex_session_id) VALUES ('purge-fixture','Test','cancelled','codex',?)").run(native);
 vi.stubEnv('TZ','Asia/Taipei');
 await expect(purgeSessionRecord('purge-fixture')).resolves.toEqual({ok:true});
 await expect(access(path)).rejects.toMatchObject({code:'ENOENT'});
 expect(cachedAccountUsage('native')).toMatchObject({
   timezone:'UTC',timezone_pending:'Asia/Taipei',unassigned:null,rows:[{tokens:{total_tokens:3082}}],
 });
 vi.stubEnv('TZ','UTC');
 await collectAccountUsage('native');
 expect(cachedAccountUsage('native').rows[0]).toMatchObject({credit_coverage:{total:2},tokens:{total_tokens:3082}});
});
it('keeps existing account usage when a targeted flush sees a different history source',async()=>{
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'original'));
 await collectAccountUsage('native');
 const original=cachedAccountUsage('native').rows;
 expect(original[0].tokens.total_tokens).toBe(10);
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'replacement'));
 await expect(collectAccountUsage('native',{nativeId:'target'})).rejects.toThrow('账号历史来源已变化');
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'original'));
 expect(cachedAccountUsage('native').rows).toEqual(original);
});

it('repairs only an empty unsampled provider baseline without requiring native sessions',async()=>{
 const account='provider:empty',home=join(fixture.dir,'unused');
 updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'empty',name:'Empty',kind:'responses',enabled:true,
  fields:{baseUrl:'https://fixture.invalid/v1',models:['m'],codexHome:home}}]}));
 const db=getDb(),old=JSON.stringify(['provider',home,null]);
 db.prepare('INSERT INTO codex_usage_sources VALUES(?,?)').run(account,old);
 db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,'2026-01-01','UTC');
 respond([],{progress:{roots_available:0}});
 await collectAccountUsage(account);
 const source=()=>db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').pluck().get(account);
 expect(source()).not.toBe(old);
 expect(readUsageCsv(account)?.source).toBe(source());
 db.prepare('UPDATE codex_usage_sources SET identity=? WHERE account=?').run(old,account);
 db.prepare('INSERT INTO codex_usage_unassigned VALUES(?,?,?,?,?,?,?,?)').run(account,'item','UTC','2026-01-01','/project',null,null,JSON.stringify({...tokens,requests:1}));
 await expect(collectAccountUsage(account,{nativeId:'target'})).rejects.toThrow('账号历史来源已变化');
 expect(source()).toBe(old);
});

it('keeps an existing ledger when a shared provider has an empty legacy source', async () => {
 vi.stubEnv('HOME', fixture.dir);
 updateAgentManagement('claude', () => ({ defaults: {}, providers: [{
  id: 'fixture', name: 'Fixture', kind: 'anthropic', enabled: true,
  fields: { baseUrl: 'https://fixture.invalid/v1', models: ['fixture'] },
 }] }));
 const account = 'provider:_claude_fixture';
 const original = JSON.stringify(['provider', '', null]);
 const db = getDb();
 db.prepare('INSERT INTO codex_usage_sources(account,identity) VALUES(?,?)').run(account, original);
 db.prepare('INSERT INTO codex_usage_ledger(account,last_day) VALUES(?,?)').run(account, '2026-12-24');
 await expect(collectAccountUsage(account, { nativeId: 'target' })).rejects.toThrow('账号历史来源已变化');
 expect(localCommandInput).not.toHaveBeenCalled();
 expect(db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').pluck().get(account)).toBe(original);
 expect(db.prepare('SELECT last_day FROM codex_usage_ledger WHERE account=?').pluck().get(account)).toBe('2026-12-24');
});

it('uses the original deduplication scan when the target response exceeds its bound', async () => {
 vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fallback-home'));
 await collectAccountUsage('native');
 const known = getDb().prepare('SELECT event_id FROM codex_usage_event_ids WHERE account=?').get('native') as { event_id: Buffer };
 const scanner = vi.mocked(localCommandInput);
 scanner.mockClear();
 scanner.mockImplementationOnce(async () => JSON.stringify({ candidates_truncated: true }));
 await collectAccountUsage('native', { nativeId: '019ff001-0000-7000-8000-000000000003' });
 expect(scanner).toHaveBeenCalledTimes(2);
 expect(JSON.parse(scanner.mock.calls[0][1])).toMatchObject({ target_candidates: true });
 expect(JSON.parse(scanner.mock.calls[1][1])).toMatchObject({ known_events: known.event_id.toString('base64') });
 expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(10);
 expect(usageCsvPending('native')).toBeUndefined();
});

it('reprocesses old Fast metadata on a rule upgrade and preserves data if history is missing',async()=>{
 const home=await mkdtemp(join(tmpdir(),'usage-rule-refresh-'));vi.stubEnv('CODEX_HOME',home);vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-02T12:00:00Z'));
 const entry=(type:string,payload:unknown,timestamp?:string)=>JSON.stringify({type,payload,...timestamp?{timestamp}:{}})+'\n';
 const tokens={input_tokens:100,cached_input_tokens:0,output_tokens:10,reasoning_output_tokens:0,total_tokens:110};
 const path=join(home,'sessions','rollout-fixture.jsonl');
 try{
  await mkdir(join(home,'sessions'));const body=entry('session_meta',{cwd:'/project'})+entry('turn_context',{model:'gpt-6.1-sol'})+entry('event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'priority'}})+entry('event_msg',{type:'token_count',info:{total_token_usage:tokens,last_token_usage:tokens}},'2026-01-02T11:59:00Z');await writeFile(path,body);
  vi.mocked(localCommandInput).mockImplementation((script,input)=>new Promise((resolve,reject)=>{const child=execFile(nativeScanner??'python3',nativeScanner?[]:['-c',script],{maxBuffer:1024*1024},(error,out)=>error?reject(error):resolve(out));child.stdin!.end(input);}));
  await collectAccountUsage('native');const db=getDb();db.prepare('UPDATE codex_usage_events SET tier=NULL').run();db.prepare('UPDATE codex_usage_dedup_events SET tier=NULL').run();db.prepare('DELETE FROM codex_usage_rule_versions').run();
  const {exportUsageCsv}=await import('../src/services/agents/codex/usage-csv-export.js');exportUsageCsv('native',{rebuild:true});
  const before=cachedAccountUsage('native');expect(before.partial).toBe(true);const old=before.rows[0].estimated_credits!;
  await appendFile(path,'{broken}\n');
  await refreshUsageRules('native');const updated=cachedAccountUsage('native');expect(updated.rows[0].estimated_credits).toBeCloseTo(old*2.5);expect(updated.rows[0].tokens.total_tokens).toBe(110);expect(updated.partial).toBe(true);expect(updated.error).toContain('部分记录不可读取');expect(db.prepare('SELECT version,state FROM codex_usage_rule_versions').get()).toEqual({version:USAGE_RULE_VERSION,state:'ready_partial'});await writeFile(path,body);await utimes(path,new Date('2026-01-02T12:00:00Z'),new Date('2026-01-02T12:00:00Z'));await collectAccountUsage('native');expect(db.prepare('SELECT partial FROM codex_usage_status').get()).toEqual({partial:0});expect(cachedAccountUsage('native').partial).toBe(true);
  db.prepare('DELETE FROM codex_usage_rule_versions').run();db.prepare("UPDATE codex_usage_dedup_events SET tokens=json_set(tokens,'$.input_tokens',101)").run();await refreshUsageRules('native');expect(cachedAccountUsage('native').error).toContain('归属或 Token 与缓存不一致');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(110);
  db.prepare("UPDATE codex_usage_dedup_events SET tokens=json_set(tokens,'$.input_tokens',100)").run();db.prepare('DELETE FROM codex_usage_rule_versions').run();await rm(path);await refreshUsageRules('native');const retained=cachedAccountUsage('native');expect(retained.rows[0].tokens.total_tokens).toBe(110);expect(retained.rows[0].estimated_credits).toBeCloseTo(old*2.5);expect(retained.partial).toBe(true);expect(retained.error).toContain('部分历史请求无法从原始文件中找到');
 }finally{await rm(home,{recursive:true,force:true});}
});
it('returns hourly usage beyond the old 200000-event limit without truncation',()=>{
 const db=getDb();db.prepare('INSERT OR REPLACE INTO codex_usage_snapshots VALUES(?,1)').run('native');
 db.prepare('INSERT OR REPLACE INTO codex_usage_status VALUES(?,?,?,?)').run('native','2026-01-01T03:00:00Z',null,0);
 db.prepare('INSERT OR REPLACE INTO codex_usage_dedup_status(account,ready,hour_backfilled) VALUES(?,1,1)').run('native');
 const payload=JSON.stringify({...tokens,_timezone:'UTC'});
 db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<200001)
 INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,provider,tokens,hour)
 SELECT 'native',printf('%064x',n),'2026-01-01','/project',NULL,NULL,NULL,?,'2026-01-01T01:00:00+00:00' FROM seq`).run(payload);
 const result=cachedGroupUsage(['native'],'hour',true);expect(result.rows).toHaveLength(1);expect(result.rows[0].requests).toBe(200001);expect(result.rows[0].tokens.total_tokens).toBe(2000010);
},60000);
it('groups model usage across speeds while retaining unknown models and exact totals',async()=>{
 const token=(input:number,cached:number)=>({input_tokens:input,cached_input_tokens:cached,output_tokens:0,reasoning_output_tokens:0,total_tokens:input});
 respond([{...row,model:'gpt-6.1-sol',tier:'default',tokens:token(100,50)},{...row,model:'gpt-6.1-sol',tier:'fast',tokens:token(900,900)},{...row,model:'gpt-6.1-terra',tokens:token(100,0)},{...row,tokens:token(0,0)}]);
 await collectAccountUsage('native');
 const r=cachedAccountUsage('native').rows[0];expect(r.tokens.input_tokens).toBe(1100);expect(r.tokens.cached_input_tokens).toBe(950);expect(r.models).toHaveLength(3);
 const sol=r.models.find(m=>m.model==='gpt-6.1-sol')!;expect(sol.tokens.input_tokens).toBe(1000);expect(sol.estimated_credits).toBeCloseTo(0.00825);expect(sol.estimated_usd).toBeCloseTo(0.00033);expect(r.models.find(m=>m.model===null)?.estimated_credits).toBeNull();expect(r.models.find(m=>m.model===null)?.estimated_usd).toBe(0);
 expect(r.models.reduce((n,m)=>n+(m.tokens.total_tokens??0),0)).toBe(r.tokens.total_tokens);
});
it('keeps Credits estimates when an official API tariff is unavailable',async()=>{
 const counters={input_tokens:1000000,cached_input_tokens:900000,output_tokens:1000,reasoning_output_tokens:100,total_tokens:1001000};
 respond([{...row,model:'gpt-6.2-sol',tier:'default',tokens:counters},{...row,model:'gpt-6.2-sol',tier:'priority',tokens:counters},{...row,model:'gpt-6.2-astra',tier:'ultrafast',tokens:counters}]);
 await collectAccountUsage('native');vi.mocked(localCommandInput).mockClear();
 for(let i=0;i<2;i++){
  const result=cachedAccountUsage('native');expect(result.credit_rate_date).toBe('2026-11-22');
  expect(result.rows[0]).toMatchObject({estimated_credits:202.5,credit_coverage:{covered:3,total:3},tokens:{total_tokens:3003000}});
  expect(result.rows[0].estimated_usd).toBeNull();
  expect(result.rows[0].models.find(m=>m.model==='gpt-6.2-sol')?.estimated_credits).toBe(22.5);
  expect(result.rows[0].models.find(m=>m.model==='gpt-6.2-sol')?.estimated_usd).toBeNull();
  expect(result.rows[0].models.find(m=>m.model==='gpt-6.2-astra')?.estimated_usd).toBeNull();
  expect(result.rows[0].models.find(m=>m.model==='gpt-6.2-astra')?.estimated_credits).toBe(180);
 }
 expect(localCommandInput).not.toHaveBeenCalled();
});
it('performs one full scan, then adds only new request identities and preserves absent sessions and historical days',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-02T12:00:00Z'));
 respond([row,{...row,day:'2026-01-02'}]);await collectAccountUsage('native');
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls[0][1])).toMatchObject({mode:'full',day:'2026-01-02'});
 respond([{...row,day:'2026-01-02',tokens:{...tokens,total_tokens:20}}]);await collectAccountUsage('native');initAccountUsage();await collectAccountUsage('native');
 expect(vi.mocked(localCommandInput)).toHaveBeenCalledTimes(3);const input=JSON.parse(vi.mocked(localCommandInput).mock.calls[2][1]);expect(input.mode).toBe('daily');expect(input).not.toHaveProperty('cursors');
 expect(cachedAccountUsage('native').rows.map(r=>[r.date,r.tokens.total_tokens])).toEqual([['2026-01-02',30],['2026-01-01',10]]);
 respond([]);await collectAccountUsage('native');expect(cachedAccountUsage('native').rows.map(r=>r.date)).toEqual(['2026-01-02','2026-01-01']);expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(30);
});
it('retains multiple sessions in the same project/model while another session grows, and survives service restarts',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-02T12:00:00Z'));const a={...row,day:'2026-01-02',tokens:{...tokens,total_tokens:100}},b={...row,day:'2026-01-02',tokens:{...tokens,total_tokens:200}};
 // Each fixture row represents a distinct native request even when it shares a group.
 respond([a,b]);await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(300);
 initAccountUsage();respond([b,{...b,tokens:{...tokens,total_tokens:50}}]);await Promise.all([collectAccountUsage('native'),collectAccountUsage('native')]);expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(350);
 await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(350);
 vi.setSystemTime(new Date('2026-01-03T12:00:00Z'));respond([]);await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(350);
});
it('closes the previous UTC day once after midnight, then returns to today-only collection',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T23:58:00Z'));respond([row]);await collectAccountUsage('native');
 vi.setSystemTime(new Date('2026-01-02T00:03:00Z'));respond([{...row,tokens:{...tokens,total_tokens:5}},{...row,day:'2026-01-02',tokens:{...tokens,total_tokens:20}}]);await collectAccountUsage('native');
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).days).toEqual(['2026-01-01','2026-01-02']);expect(cachedAccountUsage('native').rows.map(r=>[r.date,r.tokens.total_tokens])).toEqual([['2026-01-02',20],['2026-01-01',15]]);
 respond([]);await collectAccountUsage('native');expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).days).toEqual(['2026-01-02']);expect(cachedAccountUsage('native').rows[1].tokens.total_tokens).toBe(15);
});
it('commits identities and aggregates atomically and rejects missing or duplicated identity packets',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
 await collectAccountUsage('native');const before=cachedAccountUsage('native').rows;const amount=(getDb().prepare('SELECT COUNT(*) n FROM codex_usage_event_ids').get() as {n:number}).n;
 respond([row],{event_keys:null});await collectAccountUsage('native');expect(cachedAccountUsage('native').rows).toEqual(before);
 const duplicate=Buffer.alloc(32,1);respond([{...row,requests:2}],{event_keys:{[row.day]:Buffer.concat([duplicate,duplicate]).toString('base64')}});await collectAccountUsage('native');expect(cachedAccountUsage('native').rows).toEqual(before);expect((getDb().prepare('SELECT COUNT(*) n FROM codex_usage_event_ids').get() as {n:number}).n).toBe(amount);
});
it('retains actual JSONL requests after deletion, archive/copy, compaction and New Conversation without replaying old counters',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-02T14:00:00Z'));const home=await mkdtemp(join(tmpdir(),'usage-retention-'));
 const record=(stamp:string,total:number,last:number)=>JSON.stringify({type:'event_msg',timestamp:stamp,payload:{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{...tokens,total_tokens:last,input_tokens:last}}}})+'\n';
 const header=(id:string,turn:string)=>JSON.stringify({type:'session_meta',payload:{id,cwd:'/project'}})+'\n'+JSON.stringify({type:'turn_context',payload:{turn_id:turn,model:'gpt-6.1-sol'}})+'\n';
 const a=join(home,'sessions','a.jsonl'),b=join(home,'sessions','b.jsonl'),fresh=join(home,'sessions','fresh.jsonl');
 const today=new Date('2026-01-02T15:00:00Z');
 try{
  await mkdir(join(home,'sessions'));await mkdir(join(home,'archived_sessions'));await writeFile(a,header('a','turn-a')+record('2026-01-02T12:00:00Z',100,100));await writeFile(b,header('b','turn-b')+record('2026-01-02T12:00:00Z',200,200));
  vi.mocked(localCommandInput).mockImplementation((script,input)=>new Promise((resolve,reject)=>{const child=execFile(nativeScanner??'python3',nativeScanner?[]:['-c',script],{maxBuffer:1024*1024},(error,out)=>error?reject(error):resolve(out));child.stdin!.end(JSON.stringify({...JSON.parse(input),home}));}));
  await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(300);
  await rm(a);await appendFile(b,record('2026-01-02T13:00:00Z',250,50));await utimes(b,today,today);await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(350);
  await copyFile(b,join(home,'archived_sessions','copy.jsonl'));await utimes(join(home,'archived_sessions','copy.jsonl'),today,today);
  await appendFile(b,JSON.stringify({type:'compacted',payload:{replacement_history:[{type:'message',role:'user',content:[]}]}})+'\n'+record('2026-01-02T13:30:00Z',275,25));await utimes(b,today,today);
  // New uses a fresh native turn: identical clocks/counters still represent an independent request.
  await writeFile(fresh,header('fresh','fresh-turn')+record('2026-01-02T13:30:00Z',25,25));await utimes(fresh,today,today);initAccountUsage();await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(400);
  // A compacted/rebuilt file can replay the latest snapshot with a fresh record timestamp.
  await writeFile(b,header('b','turn-b')+record('2026-01-02T13:31:00Z',275,25));await utimes(b,today,today);await collectAccountUsage('native');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(400);
 }finally{await rm(home,{recursive:true,force:true});}
});
it('preserves legacy aggregate baselines and keeps their timestamp boundary fixed after migration',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-02T12:00:00Z'));respond([{...row,day:'2026-01-02'}]);await collectAccountUsage('native');
 getDb().exec('DELETE FROM codex_usage_ledger; DELETE FROM codex_usage_event_ids;');vi.setSystemTime(new Date('2026-01-02T13:00:00Z'));respond([]);await collectAccountUsage('native');expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).baseline_at).toBe('2026-01-02T12:00:00.000Z');expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(10);
 vi.setSystemTime(new Date('2026-01-02T14:00:00Z'));await collectAccountUsage('native');expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).baseline_at).toBe('2026-01-02T12:00:00.000Z');
});
it('retains the last snapshot on failure or invalid response and retries the full baseline when uninitialized',async()=>{
 vi.mocked(localCommandInput).mockRejectedValueOnce(Error('denied'));await collectAccountUsage('native');expect(cachedAccountUsage('native').initialized).toBe(false);
 await collectAccountUsage('native');expect(JSON.parse(vi.mocked(localCommandInput).mock.calls[1][1]).mode).toBe('full');
 respond([],{day:'wrong'});await collectAccountUsage('native');
 expect(cachedAccountUsage('native')).toMatchObject({initialized:true,partial:true,error:'采集失败，保留上次成功数据'});expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(10);
});
it('aligns quota and usage to natural minute boundaries across midnight after a mid-minute start',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T23:59:23.450Z'));
 respond([]);
 const quotaRequest=vi.fn(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid'}}:{rateLimits:{secondary:{usedPercent:30,windowDurationMins:10080,resetsAt:Date.now()/1000+604800}}});
 vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(quotaRequest));
 const published=vi.fn(async()=>{});
 const inventory=vi.fn(async()=>({}));
 startAccountUsage(published,inventory);startAccountUsage();
 await vi.advanceTimersByTimeAsync(36_549);
 expect(quotaRequest).not.toHaveBeenCalled();
 expect(localCommandInput).not.toHaveBeenCalled();
 await vi.advanceTimersByTimeAsync(1);
 expect(localCommandInput).not.toHaveBeenCalled();
 expect(quotaRequest.mock.calls.filter(([method])=>method==='account/rateLimits/read')).toHaveLength(1);
 expect(cachedAccountStatus('native').checked_at).toBe('2026-01-02T00:00:00.000Z');
 await vi.advanceTimersByTimeAsync(999);
 expect(localCommandInput).not.toHaveBeenCalled();
 await vi.advanceTimersByTimeAsync(1);
 expect(localCommandInput).toHaveBeenCalledTimes(1);
 expect(readUsageCsv('native')?.checkpoint).toBe('2026-01-02T00:00:01.000Z');
 await vi.advanceTimersByTimeAsync(59999);
 expect(localCommandInput).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(1);
 expect(localCommandInput).toHaveBeenCalledTimes(2);
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls[1][1]).mode).toBe('daily');
 await vi.advanceTimersByTimeAsync(240000);
 expect(quotaRequest.mock.calls.filter(([method])=>method==='account/rateLimits/read')).toHaveLength(6);
 expect(localCommandInput).toHaveBeenCalledTimes(6);
 expect(published).toHaveBeenCalledTimes(6);
 expect(backfillChecks).toHaveBeenCalledTimes(2);
 expect(published.mock.invocationCallOrder[0]).toBeLessThan(backfillChecks.mock.invocationCallOrder[0]);
 expect(inventory).toHaveBeenCalledTimes(2);
 expect(readUsageCsv('native')?.quota).toHaveLength(6);
});

it('drains once after publication, retries failed writes and does not resubmit the scan',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:59Z'));
 respond([]);
 vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(async()=>({})));
 writeAttempt.mockClear();
 writeAttempt.mockImplementationOnce(()=>{throw Error('disk busy');});
 const published=vi.fn(async (_:AbortSignal,first?:import('../src/services/agents/codex/usage-collector.js').PublishedAccount)=>{
  await first!.remaining;
  await first!.persist!();
 });
 await startAccountUsage(published);
 await vi.advanceTimersByTimeAsync(2000);
 expect(writeAttempt).toHaveBeenCalledTimes(1);
 expect(published.mock.invocationCallOrder[0]).toBeLessThan(writeAttempt.mock.invocationCallOrder[0]);
 // timers/promises uses the native clock even when the scheduler is faked.
 await published.mock.results[0].value;
 expect(writeAttempt).toHaveBeenCalledTimes(2);
 expect(localCommandInput).toHaveBeenCalledTimes(1);
 expect(published).toHaveBeenCalledTimes(1);
});

it('skips occupied minute slots and realigns the next scan without delaying quota',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:59Z'));
 respond([]);
 const quota=vi.fn(async()=>({}));
 vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(quota));
 const published=vi.fn(async()=>{});
 published.mockImplementationOnce(()=>new Promise<void>(resolve=>setTimeout(resolve,75_000)));
 await startAccountUsage(published);
 await vi.advanceTimersByTimeAsync(77_000);
 expect(published).toHaveBeenCalledTimes(1);
 expect(quota).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(44_999);
 expect(localCommandInput).toHaveBeenCalledTimes(1);
 expect(quota).toHaveBeenCalledTimes(3);
 await vi.advanceTimersByTimeAsync(1);
 expect(published).toHaveBeenCalledTimes(2);
 expect(readUsageCsv('native')?.checkpoint).toBe('2026-01-01T12:03:01.000Z');
});

it('scans on the first second even if the quota reply arrives later and retains its real timestamp',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:59.900Z'));
 respond([]);
 vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(async method=>{
  if(method==='account/read')return {account:{type:'chatgpt',email:'fixture@example.invalid'}};
  if(method==='config/read')return {};
  await new Promise(resolve=>setTimeout(resolve,2_500));
  return {rateLimits:{secondary:{usedPercent:30,windowDurationMins:10080,resetsAt:Date.now()/1000+604800}}};
 }));
 await startAccountUsage();
 await vi.advanceTimersByTimeAsync(1_100);
 expect(readUsageCsv('native')?.checkpoint).toBe('2026-01-01T12:01:01.000Z');
 expect(readUsageCsv('native')?.quota).toEqual([]);
 await vi.advanceTimersByTimeAsync(1_500);
 expect(cachedAccountStatus('native').checked_at).toBe('2026-01-01T12:01:02.500Z');
 await vi.advanceTimersByTimeAsync(58_500);
 expect(readUsageCsv('native')?.quota.map(r=>r[0])).toEqual(['2026-01-01T12:01:02.500Z']);
 await vi.advanceTimersByTimeAsync(1_500);
});

it('continues limited inventory pages without accelerating quota or account collection',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:59Z'));
 respond([]);
 vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(async()=>({})));
 const inventory=vi.fn().mockResolvedValueOnce({codex:{limited:true}}).mockResolvedValue({codex:{limited:false}});
 startAccountUsage(undefined,inventory);
 await vi.advanceTimersByTimeAsync(10_000);
 expect(inventory).toHaveBeenCalledTimes(2);
 expect(localCommandInput).toHaveBeenCalledTimes(1);
 await stopAccountUsage();
 await vi.advanceTimersByTimeAsync(300_000);
 expect(inventory).toHaveBeenCalledTimes(2);
});
it('refreshes every enabled account while an earlier account is still scanning usage', async () => {
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:59Z'));
 const account = 'account:second';
 const grok=await import('../src/services/agents/codex/grok-subscription.js');
 updateAgentManagement('codex',state=>({...state,providers:[{id:'weekly',name:'Weekly',kind:'responses',enabled:true,
  fields:{baseUrl:grok.grokCliBaseUrl,codexHome:join(fixture.dir,'weekly'),models:['grok-4.7']}}]}));
 grok.saveGrokCredential('weekly',{email:'weekly@example.invalid',accessToken:'test',refreshToken:'test',expiresAt:Date.now()+86400000});
 const read=vi.spyOn(grok,'readGrokAllowance').mockImplementation(async()=>({usedPercent,remainingPercent:100-usedPercent,
  resetsAt:Date.parse('2026-01-07T00:00:00Z')/1000,checkedAt:new Date().toISOString()}));
 getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex','Second','account',1,?,'[]')")
  .run(account, JSON.stringify({username:'second',port:22,codexCommand:'codex',codexHome:fixture.dir,identityFile:''}));
 vi.spyOn(environments, 'engineForEnvironment').mockImplementation(async environmentId => ({environmentId,socket:'/fixture/codex.sock'}));
 let usedPercent = 30;
 const quotaReads = vi.fn();
 const updates=vi.fn();
 const unsubscribe=(await import('../src/services/event-store.js')).subscribe(event=>{
  if(event.type==='codex.account-status.updated')updates();
 });
 onTestFinished(unsubscribe);
 vi.spyOn(stream, 'withCodexConnection').mockImplementation(async callback => callback(async method => {
  const id = currentCodexEngine().environmentId;
  if (method === 'account/read') return {account:{type:'chatgpt',email:`${id}@example.invalid`}};
  if (method === 'config/read') return {config:{}};
  quotaReads(id);
  return {rateLimits:{secondary:{usedPercent,windowDurationMins:10080,resetsAt:Date.now()/1000+604800}}};
 }));
 vi.mocked(localCommandInput).mockImplementationOnce(async (_script, _input, options) => new Promise((_resolve, reject) => {
  options?.signal?.addEventListener('abort', () => reject(Error('aborted')), {once:true});
 }));

 startAccountUsage();
 await vi.advanceTimersByTimeAsync(1_000);
 expect(cachedAccountStatus(account).quota).toMatchObject({remainingPercent:70});
 const firstCheck = cachedAccountStatus(account).checked_at;
 usedPercent = 34;
 await vi.advanceTimersByTimeAsync(60_000);
 expect(cachedAccountStatus(account)).toMatchObject({stale:false,quota:{remainingPercent:66}});
 expect(cachedAccountStatus(account).checked_at).not.toBe(firstCheck);
 expect(quotaReads.mock.calls).toEqual([['native'],[account],['native'],[account]]);
 expect(localCommandInput).toHaveBeenCalledTimes(1);
 await stopAccountUsage();
 await vi.advanceTimersByTimeAsync(300_000);
 expect(quotaReads).toHaveBeenCalledTimes(4);
 expect(read).toHaveBeenCalledTimes(2);
 expect(cachedAccountStatus('provider:weekly').quota).toMatchObject({remainingPercent:66});
 expect(updates).toHaveBeenCalledTimes(2);
});
it('aborts the active file scan during shutdown and preserves the cache',async()=>{
 let signal:AbortSignal|undefined;
 vi.mocked(localCommandInput).mockImplementationOnce(async(_script,_input,options)=>new Promise((_resolve,reject)=>{signal=options?.signal;signal?.addEventListener('abort',()=>reject(Error('aborted')),{once:true});}));
 const task=collectAccountUsage('native');await Promise.resolve();await stopUsageScans();await task;expect(signal?.aborted).toBe(true);expect(cachedAccountUsage('native').initialized).toBe(false);
});
it('returns project names, credit totals and request-weighted coverage from aggregated counters',async()=>{
 getDb().prepare("INSERT INTO projects(id,name,path) VALUES('usage-project','Usage Project','/project')").run();
 respond([{...row,model:'gpt-6.1-sol',tier:'default',cwd:'/project/src',requests:17,tokens:{total_tokens:1100000,input_tokens:1000000,cached_input_tokens:500000,output_tokens:100000,reasoning_output_tokens:50000}}]);await collectAccountUsage('native');
 expect(cachedAccountUsage('native').rows[0]).toMatchObject({project_name:'Usage Project',cwd:'/project/src',estimated_credits:51.25,credit_coverage:{covered:17,total:17}});
});
it('keeps known Credits and request coverage when a later request has missing Token fields',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));const complete={...row,model:'gpt-6.1-sol',tokens:{input_tokens:100,cached_input_tokens:50,output_tokens:10,reasoning_output_tokens:0,total_tokens:110}};respond([complete]);await collectAccountUsage('native');const credits=cachedAccountUsage('native').rows[0].estimated_credits;
 respond([{...complete,tokens:{...complete.tokens,input_tokens:null,total_tokens:20}}]);await collectAccountUsage('native');const result=cachedAccountUsage('native').rows[0];expect(result.tokens.total_tokens).toBe(130);expect(result.estimated_credits).toBe(credits);expect(result.credit_coverage).toEqual({covered:1,total:2});expect(result.models[0].estimated_credits).toBe(credits);
});
it('isolates accounts through their SSH connection and resets the baseline after account-source changes',async()=>{
 for(const id of ['a','b'])getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex',?,'account',1,?,'[]')").run(id,id,JSON.stringify({username:id,port:22,codexCommand:'codex',codexHome:'/home/'+id+'/.codex',identityFile:''}));
 await collectAccountUsage('a');await collectAccountUsage('b');
 for(const id of ['a','b'])expect(accountCommandInput).toHaveBeenCalledWith(expect.objectContaining({username:id}),expect.any(String),expect.stringContaining('/home/'+id+'/.codex'),expect.objectContaining({timeoutMs:300000}));
 expect(cachedAccountUsage('a').rows[0].tokens.total_tokens).toBe(10);expect(cachedAccountUsage('b').rows[0].tokens.total_tokens).toBe(10);
 const root=join(fixture.dir,'replacement');
 await mkdir(join(root,'sessions'),{recursive:true});
 await writeFile(join(root,'sessions','new.jsonl'),JSON.stringify({type:'token_usage_record',timestamp:'2026-01-01T12:00:00Z',payload:{response_id:'new-request',usage:tokens}})+'\n');
 vi.mocked(accountCommandInput).mockImplementationOnce((_c,script,input)=>runUsageScanner(script,JSON.stringify({...JSON.parse(input),home:root})));
 getDb().prepare("UPDATE agent_environments SET config=? WHERE id='a'").run(JSON.stringify({username:'a',port:22,codexCommand:'codex',codexHome:'/new-home',identityFile:''}));expect(cachedAccountUsage('a').rows).toEqual([]);await collectAccountUsage('a');expect(JSON.parse(vi.mocked(accountCommandInput).mock.calls.at(-1)![2]).mode).toBe('full');
 const archive=getDb().prepare("SELECT archive FROM codex_usage_archives WHERE account='a'").pluck().get();
 expect(archive).toMatch(/^archived:/);
 expect(getDb().prepare("SELECT sum(total_tokens) FROM codex_usage_records WHERE account=?").pluck().get(archive)).toBe(10);
 expect(cachedAccountUsage('a').rows[0].tokens.total_tokens).toBe(10);
});

it('collects a distinct provider history but refuses a shared directory and invalidates its old snapshot',async()=>{
 const provider=(id:string,home:string)=>({id,name:id,kind:'responses',enabled:true,fields:{codexHome:home,models:['m'],baseUrl:'https://example.invalid/v1'}});
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider('a','/tmp/isolated-usage-a')]}));
 await collectAccountUsage('provider:a');expect(cachedAccountUsage('provider:a').rows).toHaveLength(1);
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).home).toBe('/tmp/isolated-usage-a');
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider('a','/tmp/isolated-usage-a'),provider('b','/tmp/isolated-usage-a')]}));
 expect(cachedAccountUsage('provider:a').rows).toEqual([]);vi.mocked(localCommandInput).mockClear();
 await collectAccountUsage('provider:a');expect(localCommandInput).not.toHaveBeenCalled();expect(cachedAccountUsage('provider:a')).toMatchObject({partial:true,error:expect.stringContaining('共用'),rows:[]});
});
it('preserves provider consumption when unrelated Engines are added and upgrades the old source signature without clearing history',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));const provider=(id:string)=>({id,name:id,kind:'responses',enabled:true,fields:{codexHome:'/tmp/usage-isolated-'+id,models:['m'],baseUrl:'https://example.invalid/v1'}});
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider('a')]}));await collectAccountUsage('provider:a');
 getDb().prepare('UPDATE codex_usage_sources SET identity=? WHERE account=?').run(JSON.stringify(['provider','/tmp/usage-isolated-a',[['provider:a','/tmp/usage-isolated-a',null]]]),'provider:a');
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider('a'),provider('b')]}));respond([]);await collectAccountUsage('provider:a');expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).mode).toBe('daily');expect(cachedAccountUsage('provider:a').rows[0].tokens.total_tokens).toBe(10);
});
it('merges distinct provider histories while counting a copied session event only once',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
 const provider=(id:string)=>({id,name:id,kind:'responses',enabled:true,fields:{codexHome:'/tmp/group-fixture-'+id,models:['m'],baseUrl:'https://example.invalid/v1'}});
 vi.spyOn(engineBalance,'cachedEngineBalance').mockReturnValue({auth_mode:'api',status:'available',groupKey:'same',providerId:'same'});
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider('a'),provider('b')]}));
 const event={key:'a'.repeat(64),day:'2026-01-01',cwd:'/project',model:null,tier:null,provider:'same',tokens};
 respond([row],{events:[event]});await collectAccountUsage('provider:a');
 respond([row],{events:[event,{...event,key:'b'.repeat(64)},{...event,key:'c'.repeat(64),provider:'another-upstream'}]});await collectAccountUsage('provider:b');
 expect(cachedGroupUsage(['provider:a','provider:b'])).toMatchObject({partial:false,rows:[{date:'2026-01-01',cwd:'/project',requests:2,tokens:{total_tokens:20}}]});
 const conflict={...event,tokens:{...tokens,total_tokens:15}};respond([],{events:[conflict,{...event,key:'b'.repeat(64)}]});await collectAccountUsage('provider:b');
 expect(cachedGroupUsage(['provider:a','provider:b'])).toMatchObject({partial:true,rows:[{requests:1,tokens:{total_tokens:10}}]});
});
it('estimates official DeepSeek usage per request before grouping and skips unknown usage',async()=>{
 vi.useFakeTimers();vi.stubEnv('TZ','Asia/Shanghai');vi.setSystemTime(new Date('2026-11-19T12:00:00Z'));
 const origin='https://api.deepseek.com',groupKey=createHash('sha256').update(origin).digest('hex');
 const provider=(id:string)=>({id,name:id,kind:'responses',enabled:true,fields:{codexHome:'/tmp/deepseek-cost-'+id,models:['deepseek-flash'],baseUrl:id==='proxy'?'https://example.invalid':origin}});
 updateAgentManagement('codex',()=>({defaults:{},providers:['a','b','proxy'].map(provider)}));
 vi.spyOn(engineBalance,'cachedEngineBalance').mockImplementation(id=>({auth_mode:'api',status:'available',groupKey:id==='provider:proxy'?'proxy':groupKey,origin:id==='provider:proxy'?'https://example.invalid':origin,providerId:'ds'}));
 const usage={input_tokens:1000000,cached_input_tokens:500000,output_tokens:100000,total_tokens:1100000,reasoning_output_tokens:50000};
 const event=(key:string,at:string|null,model='deepseek-flash')=>({key:key.repeat(64),day:'2026-11-19',at,cwd:'/project',model,tier:null,provider:'ds',tokens:usage});
 const peak=event('a','2026-11-19T01:00:00Z'),offPeak=event('b','2026-11-19T04:00:00Z');
 respond([],{events:[peak,offPeak,event('c',null),event('d','2026-11-19T01:00:00Z','deepseek-v4-pro')]});
 await collectAccountUsage('provider:a');
 respond([],{events:[peak]});await collectAccountUsage('provider:b');
 respond([],{events:[peak]});await collectAccountUsage('provider:proxy');
 const report=cachedGroupUsage(['provider:a','provider:b']);
 expect(report).toMatchObject({api_pricing:{currency:'CNY',today:{coverage:{covered:3,total:4},partial:true}},rows:[{requests:4,api_cost:{coverage:{covered:3,total:4}}}]});
 expect(report.rows[0]).toMatchObject({last_active_ms:Date.parse(offPeak.at!)});
 const flash=report.rows[0].models.find(model=>model.model==='deepseek-flash')!;
 expect(flash.api_cost).toMatchObject({amount:2.73,coverage:{covered:2,total:3},breakdown:{input:1.5,cache:0.03}});
 expect(flash.api_cost?.breakdown?.output).toBeCloseTo(1.2,10);
 expect(flash.api_cost?.breakdown?.reasoning).toBeCloseTo(0.6,10);
 expect(report.rows[0].api_cost?.amount).toBeCloseTo(10.08,10);
 expect(cachedGroupUsage(['provider:proxy'])).not.toHaveProperty('api_pricing');
});
it('retains upstream group consumption when sessions disappear and bridges legacy fingerprint aliases safely',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
 const provider=(id:string)=>({id,name:id,kind:'responses',enabled:true,fields:{codexHome:'/tmp/group-retain-'+id,models:['m'],baseUrl:'https://example.invalid/v1'}});
 vi.spyOn(engineBalance,'cachedEngineBalance').mockReturnValue({auth_mode:'api',status:'available',groupKey:'same',providerId:'same'});updateAgentManagement('codex',()=>({defaults:{},providers:[provider('a'),provider('b')]}));
 const event={key:'a'.repeat(64),day:'2026-01-01',cwd:'/project',model:null,tier:null,provider:'same',tokens};respond([row],{events:[event]});await collectAccountUsage('provider:a');
 respond([row],{events:[{...event,key:'b'.repeat(64),legacy_key:event.key}]});await collectAccountUsage('provider:b');expect(cachedGroupUsage(['provider:a','provider:b']).rows[0].tokens.total_tokens).toBe(10);
 respond([]);await collectAccountUsage('provider:a');await collectAccountUsage('provider:b');expect(cachedGroupUsage(['provider:a','provider:b']).rows[0].tokens.total_tokens).toBe(10);
 respond([],{events:[{...event,key:'c'.repeat(64),legacy_key:event.key}]});await collectAccountUsage('provider:b');expect(cachedGroupUsage(['provider:a','provider:b'])).toMatchObject({partial:true,rows:[{requests:2,tokens:{total_tokens:20}}]});
});
it('catches up readable historical days after a multi-day shutdown without duplicate counts',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));respond([row]);await collectAccountUsage('native');
 vi.setSystemTime(new Date('2026-01-04T12:00:00Z'));respond([row,{...row,day:'2026-01-02'},{...row,day:'2026-01-03'}]);await collectAccountUsage('native');
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1])).toMatchObject({mode:'catchup',since_day:'2026-01-01'});expect(cachedAccountUsage('native').rows.map(r=>r.tokens.total_tokens)).toEqual([10,10,10]);
 await collectAccountUsage('native');expect(cachedAccountUsage('native').rows.map(r=>r.tokens.total_tokens)).toEqual([10,10,10]);
});

it('retains the recovery checkpoint across partial scans and resumes without counting recovered requests twice',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));respond([row]);await collectAccountUsage('native');
 vi.setSystemTime(new Date('2026-01-04T12:00:00Z'));respond([{...row,day:'2026-01-02'}],{partial:true,errors:1});await collectAccountUsage('native');
 expect(getDb().prepare('SELECT last_day FROM codex_usage_ledger').get()).toEqual({last_day:'2026-01-01'});
 respond([{...row,day:'2026-01-02'},{...row,day:'2026-01-03'}]);await collectAccountUsage('native');
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1])).toMatchObject({mode:'catchup',since_day:'2026-01-01'});
 expect(cachedAccountUsage('native').rows.map(r=>r.tokens.total_tokens)).toEqual([10,10,10]);
 expect(getDb().prepare('SELECT last_day FROM codex_usage_ledger').get()).toEqual({last_day:'2026-01-04'});
});

it.each(['/project','/project/src'])('estimates Codex account USD from official per-request API context bands (legacy folder %s)',async cwd=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-22T23:00:00Z'));
 initModelPricing();
 const pricing=`### Standard pricing data
| gpt-6.2-sol | $2 | $10 | $0.10 | $2.50 | $5 | $4 | $15 | $0.20 |

Long context: >272K input tokens.`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(pricing):new Response('',{status:404}));
 const requestTokens=[
  {input_tokens:200000,cached_input_tokens:190000,output_tokens:1000,reasoning_output_tokens:100,total_tokens:201000},
  {input_tokens:300000,cached_input_tokens:280000,output_tokens:2000,reasoning_output_tokens:500,total_tokens:302000},
 ];
 const events=requestTokens.map((tokens,index)=>({
  key:(index?'b':'a').repeat(64),day:'2026-11-22',hour:`2026-11-22T${index?'12':'11'}:00:00+00:00`,
  at:`2026-11-22T${index?'12':'11'}:30:00.000Z`,cwd:'/project',model:'gpt-6.2-sol',tier:'standard',provider:null,tokens,
 }));
 const combined={input_tokens:500000,cached_input_tokens:470000,output_tokens:3000,reasoning_output_tokens:600,total_tokens:503000};
 respond([{day:'2026-11-22',cwd,model:'gpt-6.2-sol',tier:'standard',requests:2,tokens:combined}],{events});
 await collectAccountUsage('native');
 const result=cachedAccountUsage('native').rows[0],model=result.models[0];
 expect(result.tokens).toMatchObject({input_tokens:500000,cached_input_tokens:470000,output_tokens:3000});
 expect(model.estimated_usd).toBeCloseTo(0.215,10);
 const hours=cachedGroupUsage(['native'],'hour',true);
 const hourly=hours.rows.filter(row=>row.cwd==='/project');
 expect(hourly).toHaveLength(2);
 expect(hourly.reduce((sum,hour)=>sum+hour.estimated_usd!,0)).toBeCloseTo(0.215,10);
 if(cwd==='/project'){
   expect(hours.rows).toHaveLength(2);
   getDb().prepare("DELETE FROM codex_usage_dedup_events WHERE account='native'").run();
   expect(cachedAccountUsage('native').rows[0].estimated_usd).toBeCloseTo(0.215,10);
 }else{
   // A different legacy directory has counters but no matching raw requests.
   expect(hours.partial).toBe(true);
   expect(hours.rows.find(row=>row.cwd===cwd)).toMatchObject({estimated_usd:null,hour:null});
 }
 expect(model).toMatchObject({usd_coverage:{covered:2,total:2},usd_breakdown:{input:0.1,cache:0.075,output:0.04,reasoning:0.0085}});
});

it('recovers unpriced subscription receipts with explicit references while keeping the recorded model and quota intact',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
 const pricing=`### Standard pricing data
| gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 |

### Fast pricing data
| gpt-6-luna | $0.20 | $1.00 | $0.02 | $0.25 | $0.50 | $0.40 | $1.50 | $0.04 |

Long context: >272K input tokens.`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(pricing):new Response('',{status:404}));
 const entries=[
  ['21','gpt-5.3-codex-spark',200000],['22',null,0],
  ['23','gpt-6-luna',200000],['23',null,200000],['23',null,190000],
  ['24','gpt-6-luna',200000],['24','different',200000],['24',null,200000],
 ] as const;
 const events=entries.map(([date,model,input],i)=>{
  const day='2026-11-'+date;
  return {key:String(i+1).repeat(64),day,hour:day+'T01:00:00+00:00',at:day+'T01:0'+i+':00.000Z',
   cwd:model?'/known':'/missing',model,tier:null,provider:'openai',
   tokens:{input_tokens:input,cached_input_tokens:input/2,output_tokens:0,reasoning_output_tokens:0,total_tokens:input}};
 });
 respond(events.map(e=>({...e,requests:1})),{events});
 await collectAccountUsage('native');
 for(const report of [cachedAccountUsage('native'),cachedGroupUsage(['native'],'hour',true)]){
  const find=(day:string)=>report.rows.find(r=>r.date.endsWith(day)&&r.cwd===(day==='21'?'/known':'/missing'))!;
  expect(find('21').estimated_usd).toBeCloseTo(0.1925,8);
  expect(find('21').models[0]).toMatchObject({model:'gpt-5.3-codex-spark',usd_references:[{model:'gpt-5.3-codex',reason:'spark',requests:1}],actual_quota:null});
  expect(find('22')).toMatchObject({estimated_usd:0,usd_coverage:{covered:1,total:1}});
  // Two short requests together cross the long-context threshold.
  expect(find('23').estimated_usd).toBeCloseTo(0.02145,8);
  expect(find('23')).toMatchObject({usd_references:[{model:'gpt-6-luna',reason:'missing_model',requests:2}],models:[{model:null,estimated_credits:null}]});
  expect(find('24').estimated_usd).toBeNull();
  expect(find('24')).not.toHaveProperty('usd_references');
 }
});

it('retains the priced subtotal in the same model, hour and day when one receipt lacks counters',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
 const pricing=`### Standard pricing data
| gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 |

### Fast pricing data
| gpt-6-luna | $0.20 | $1.00 | $0.02 | $0.25 | $0.50 | $0.40 | $1.50 | $0.04 |

Long context: >272K input tokens.`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(pricing):new Response('',{status:404}));
 const events=[100000,null].map((cached,i)=>({
  key:String(i+1).repeat(64),day:'2026-11-24',hour:'2026-11-24T01:00:00+00:00',at:'2026-11-24T01:0'+i+':00.000Z',
  cwd:'/p',model:'gpt-6-luna',tier:'default',provider:'openai',
  tokens:{input_tokens:200000,cached_input_tokens:cached,output_tokens:0,reasoning_output_tokens:0,total_tokens:200000}}));
 respond(events.map(e=>({...e,requests:1})),{events});
 await collectAccountUsage('native');
 for(const report of [cachedAccountUsage('native'),cachedGroupUsage(['native'],'hour',true)]){
  expect(report.rows[0].estimated_usd).toBeCloseTo(0.011,8);
  expect(report.rows[0]).toMatchObject({usd_coverage:{covered:1,total:2},tokens:{total_tokens:400000},
   models:[{usd_coverage:{covered:1,total:2}}]});
 }
});

it('prices mixed Standard and Fast Luna requests at their respective OpenAI context rates',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
 initModelPricing();
 const pricing=`### Standard pricing data
| gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 |

### Fast pricing data
| gpt-6-luna | $0.20 | $1.00 | $0.02 | $0.25 | $0.50 | $0.40 | $1.50 | $0.04 |

Long context: >272K input tokens.`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(pricing):new Response('',{status:404}));
 const short={input_tokens:200000,cached_input_tokens:190000,output_tokens:1000,reasoning_output_tokens:100,total_tokens:201000};
 const long={input_tokens:300000,cached_input_tokens:280000,output_tokens:2000,reasoning_output_tokens:500,total_tokens:302000};
 const requests=[{tier:'default',tokens:short},{tier:'fast',tokens:long},{tier:'priority',tokens:short}];
 const events=requests.map((request,index)=>({
  key:String(index+1).repeat(64),day:'2026-11-24',hour:'2026-11-24T11:00:00+00:00',
  at:`2026-11-24T11:0${index}:00.000Z`,cwd:'/project',model:'gpt-6-luna',provider:null,...request,
 }));
 respond(requests.map(request=>({day:'2026-11-24',cwd:'/project',model:'gpt-6-luna',requests:1,...request})),{events});
 await collectAccountUsage('native');
 const row=cachedAccountUsage('native').rows[0],model=row.models[0];
 expect(row.estimated_usd).toBeCloseTo(0.0324,10);
 const hourly=cachedGroupUsage(['native'],'hour',true).rows;
 expect(hourly).toHaveLength(1);
 expect(hourly[0].estimated_usd).toBeCloseTo(0.0324,10);
 expect(hourly[0].models[0].usd_breakdown).toEqual(model.usd_breakdown);
 expect(model.usd_coverage).toEqual({covered:3,total:3});
 expect(model.tokens).toMatchObject({input_tokens:700000,output_tokens:4000});
 for(const [field,value] of Object.entries({input:0.011,cache:0.0169,output:0.0045,reasoning:0.0009}))
  expect(model.usd_breakdown?.[field as keyof NonNullable<typeof model.usd_breakdown>]).toBeCloseTo(value,10);
});

it('keeps itemized Codex account costs aligned with short and long context requests',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-22T23:00:00Z'));
 initModelPricing();
 const pricing=`### Standard pricing data
| gpt-6.2-sol | $2 | $10 | $0.10 | $2.50 | $5 | $4 | $15 | $0.20 |

Long context: >272K input tokens.`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(pricing):new Response('',{status:404}));
 const short={input_tokens:200000,cached_input_tokens:190000,output_tokens:1000,reasoning_output_tokens:100,total_tokens:201000};
 const long={input_tokens:300000,cached_input_tokens:280000,output_tokens:2000,reasoning_output_tokens:500,total_tokens:302000};
 const events=[short,long].map((tokens,index)=>({
  key:(index?'b':'a').repeat(64),day:'2026-11-22',hour:'2026-11-22T02:00:00+00:00',
  at:`2026-11-22T02:0${index+1}:00.000Z`,cwd:'/project/src',model:'gpt-6.2-sol',tier:'standard',provider:null,tokens,
 }));
 const combined={input_tokens:500000,cached_input_tokens:470000,output_tokens:3000,reasoning_output_tokens:600,total_tokens:503000};
 respond([{day:'2026-11-22',cwd:'/project/src',model:'gpt-6.2-sol',tier:'standard',requests:2,tokens:combined}],{events});
 await collectAccountUsage('native');
 const result=cachedAccountUsage('native').rows[0],model=result.models[0];
 expect(model.usd_breakdown).toEqual({
  input:0.1,cache:0.075,output:0.04,reasoning:0.0085,
 });
 const itemized={
  input:model.usd_breakdown!.input+model.usd_breakdown!.cache,
  cached:model.usd_breakdown!.cache,
  uncached:model.usd_breakdown!.input,
  reasoning:model.usd_breakdown!.reasoning,
  output:model.usd_breakdown!.output,
  total:model.estimated_usd,
 };
 for(const [key,value] of Object.entries({input:0.175,cached:0.075,uncached:0.1,reasoning:0.0085,output:0.04,total:0.215}))
  expect(itemized[key as keyof typeof itemized]).toBeCloseTo(value,10);
});

it.each([
 ['deepseek-v4.1-flash',1.82,2,8,false],
 ['deepseek-v4.1-flash',1.82,2,8,true],
 ['claude-sonnet-5-5',2.05,2,10,false],
])('prices %s through its own official API catalog (alias row: $alias)',async(model,expected,input,output,alias)=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T01:30:00Z'));
 initModelPricing();
 const openai='### Standard pricing data\n| gpt-6.2-sol | $2 | $10 | $0.10 | $2.50 | $5 | $4 | $15 | $0.20 |\n\nLong context: >272K input tokens.';
 const deepseek=`| 模型 | 模型 | 模型 | deepseek-flash(1) |
| 模型版本 | 模型版本 | 模型版本 | DeepSeek-V4.1-Flash-1017 |
| 价格(2) | 输入（缓存命中） | 高峰时段 | 0.04元 |
| 价格(2) | 输入（缓存命中） | 空闲时段 | 0.02元 |
| 价格(2) | 输入（缓存未命中） | 高峰时段 | ${input}元 |
| 价格(2) | 输入（缓存未命中） | 空闲时段 | ${input/2}元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | ${output}元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | ${output/2}元 |

北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段。${alias?`
旧模型名 \`deepseek-v4.1-flash\` 按 Flash 价格计费。`:''}`;
 const claude=`| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok |`;
 const documents:Record<string,string>={[pricingSources.openai]:openai,[pricingSources.deepseek]:deepseek,[pricingSources.claude]:claude};
 await refreshModelPricing(async url=>new Response(documents[String(url)]??'',{status:documents[String(url)]?200:404}));
 const counters={input_tokens:1000000,cached_input_tokens:500000,output_tokens:100000,reasoning_output_tokens:50000,total_tokens:1100000};
 const event={key:'d'.repeat(64),day:'2026-11-23',hour:'2026-11-23T01:00:00+00:00',at:'2026-11-23T01:30:00.000Z',cwd:'/project',model,tier:'standard',provider:null,tokens:counters};
 respond([{day:'2026-11-23',cwd:'/project',model,tier:'standard',requests:1,at:event.at,tokens:counters}],{events:[event]});
 await collectAccountUsage('native');
 expect(cachedAccountUsage('native').rows[0].models[0]).toMatchObject({estimated_usd:expected,usd_coverage:{covered:1,total:1}});
});

it('prices official models used through an API Provider without inventing unknown model costs',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T01:30:00Z'));
 initModelPricing();
 const pricing=`| 模型 | 模型 | 模型 | deepseek-flash(1) |
| 模型版本 | 模型版本 | 模型版本 | DeepSeek-V4.1-Flash-1017 |
| 价格(2) | 输入（缓存命中） | 高峰时段 | 0.04元 |
| 价格(2) | 输入（缓存命中） | 空闲时段 | 0.02元 |
| 价格(2) | 输入（缓存未命中） | 高峰时段 | 2元 |
| 价格(2) | 输入（缓存未命中） | 空闲时段 | 1元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 |

北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段。`;
 await refreshModelPricing(async url=>String(url)===pricingSources.deepseek?new Response(pricing):new Response('',{status:404}));
 const provider={id:'xindu',name:'xindu',kind:'responses',enabled:true,fields:{codexHome:'/tmp/provider-official-cost',models:['deepseek-v4.1-flash','private-model'],baseUrl:'https://xindu.example/v1'}};
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider]}));
 const tokens={input_tokens:1000000,cached_input_tokens:500000,output_tokens:100000,reasoning_output_tokens:0,total_tokens:1100000};
 const official={key:'e'.repeat(64),day:'2026-11-23',hour:'2026-11-23T01:00:00+00:00',at:'2026-11-23T01:30:00.000Z',cwd:'/project',model:'deepseek-v4.1-flash',tier:'default',provider:null,tokens};
 const unknown={...official,key:'f'.repeat(64),model:'private-model'};
 respond([
  {...official,requests:1},
  {...unknown,requests:1},
 ],{events:[official,unknown]});
 await collectAccountUsage('provider:xindu');
 const result=cachedAccountUsage('provider:xindu').rows[0],models=new Map(result.models.map(model=>[model.model,model]));
 expect(models.get('deepseek-v4.1-flash')).toMatchObject({estimated_usd:1.82,usd_coverage:{covered:1,total:1}});
 expect(models.get('private-model')).toMatchObject({estimated_usd:null,usd_coverage:{covered:0,total:1}});
});

it.each(['deepseek-v4.1-flash','deepseek-v4.1-flash-1214-uncensored'])('prices %s through the provider multiplier in API usage',async(id)=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T01:30:00Z'));
 initModelPricing();
 const pricing=`| 模型 | 模型 | 模型 | deepseek-flash(1) |
| 模型版本 | 模型版本 | 模型版本 | DeepSeek-V4.1-Flash-1017 |
| 价格(2) | 输入（缓存命中） | 高峰时段 | 0.04元 |
| 价格(2) | 输入（缓存命中） | 空闲时段 | 0.02元 |
| 价格(2) | 输入（缓存未命中） | 高峰时段 | 2元 |
| 价格(2) | 输入（缓存未命中） | 空闲时段 | 1元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 |

北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段。`;
 await refreshModelPricing(async url=>String(url)===pricingSources.deepseek?new Response(pricing):new Response('',{status:404}));
 const provider={id:'xindu',name:'xindu',kind:'responses',enabled:true,fields:{codexHome:'/tmp/provider-multiplier-cost',models:[id],baseUrl:'https://xindu.example/v1',providerRateMultiplier:'0.25'}};
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider]}));
 const tokens={input_tokens:1000000,cached_input_tokens:500000,output_tokens:100000,reasoning_output_tokens:0,total_tokens:1100000};
 const event={key:'a'.repeat(64),day:'2026-11-23',hour:'2026-11-23T01:00:00+00:00',at:'2026-11-23T01:30:00.000Z',cwd:'/project',model:id,tier:'default',provider:'xindu',tokens};
 respond([],{events:[event]});
 await collectAccountUsage('provider:xindu');
 if(id.endsWith('-uncensored'))vi.setSystemTime(new Date('2026-11-23T12:30:00Z'));
 exportUsageCsv('provider:xindu');
 const {buildAccountUsageReports}=await import('../src/services/agents/codex/account-usage.js');
 const {appendApiUsage}=await import('../src/services/agents/codex/api-usage-report.js');
 const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
 const account='provider:xindu';
 const {day,hour}=buildAccountUsageReports(account,100);
 const daily=day.rows[0];
 const model=daily.models[0];
 expect(model.model).toBe(id);
 expect(model.estimated_usd).toBeCloseTo(1.82);
 expect(model.api_cost).toMatchObject({amount:0.455,coverage:{covered:1,total:1}});
 expect(model.api_cost?.breakdown?.input).toBeCloseTo(0.25,10);
 expect(model.api_cost?.breakdown?.cache).toBeCloseTo(0.005,10);
 expect(model.api_cost?.breakdown?.output).toBeCloseTo(0.2,10);
 expect(hour.rows[0].api_cost).toEqual(model.api_cost);
 expect(daily.api_cost).toEqual(model.api_cost);
 appendApiUsage([account],day,hour,100);
 expect(day).toMatchObject({api_pricing:{currency:'CNY',today:model.api_cost}});
 const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
 initSubscriptionUsage(getDb());
 recordApiReceipt(account,Date.parse(event.at)+3600000,event.cwd,undefined,id,tokens,'other-engine',{unit:'CNY',amount:0.05});
 recordApiReceipt(account,Date.parse(event.at)+3600000,event.cwd,undefined,id,tokens,'unpriced');
 recordApiReceipt(account,Date.parse(event.at)-86400000,event.cwd,undefined,'unknown',tokens,'prior-missing');
 const mixed=buildAccountUsageReports(account,100);
 const gaps=appendApiUsage([account],mixed.day,mixed.hour,100);
 expect(gaps).toHaveLength(1);
 for(const report of [mixed.day,mixed.hour]){
  expect(report).toMatchObject({api_pricing:{today:{partial:false,amount:expect.closeTo(0.96,8),coverage:{covered:3,total:3}}}});
 }
 expect(mixed.hour.rows).toHaveLength(3);
 const {repairApiReceipts}=await import('../src/services/agents/codex/api-usage-report.js');
 expect(await repairApiReceipts(AbortSignal.abort())).toBe(0);
 expect(await repairApiReceipts(new AbortController().signal)).toBe(1);
 expect(await repairApiReceipts(new AbortController().signal)).toBe(0);
 const native={...provider,id:'native',kind:'native',fields:{...provider.fields,codexHome:fixture.dir,providerRateMultiplier:'0.50'}};
 updateAgentManagement('codex',()=>({defaults:{},providers:[provider,native]}));
 vi.spyOn(engineBalance,'cachedEngineBalance').mockReturnValue({auth_mode:'api',status:'unavailable'});
 respond([],{events:[{...event,key:'b'.repeat(64),provider:'legacy'}]});
 await collectAccountUsage('native');
 for(const unit of ['day','hour'] as const){
  const combined=cachedGroupUsage(['native',account],unit,true);
  expect(combined.rows[0].api_cost).toMatchObject({amount:expect.closeTo(1.365,8),coverage:{covered:2,total:2}});
 }
});

it('keeps the old generation through interruption, resumes a replay, and rejects a replaced input',async()=>{
 const home=join(fixture.dir,'resumable');
 vi.stubEnv('CODEX_HOME',home);
 await mkdir(join(home,'sessions'),{recursive:true});
 const path=join(home,'sessions','sample.jsonl');
 const line=(n:number)=>JSON.stringify({type:'event_msg',timestamp:'2026-01-01T12:00:00Z',payload:{type:'token_count',
   info:{total_token_usage:{total_tokens:n*10},last_token_usage:tokens}}})+'\n';
 await writeFile(path,line(1));
 let fail=false;
 const scanner=vi.mocked(localCommandInput);
 scanner.mockImplementation(async(script,input)=>{
  const req=JSON.parse(input);
  expect(req).not.toHaveProperty('known_events');
  if(fail&&Object.keys(req.checkpoints).length)throw Error('interrupted');
  return runUsageScanner(script,JSON.stringify({...req,page_size:1}));
 });
 await collectAccountUsage('native');
 await appendFile(path,line(2)+line(3));
 const resume=()=>collectAccountUsage('native',{rebuild:true,preserveExisting:true});
 fail=true;
 await expect(resume()).rejects.toThrow(/扫描，第 2 批/);
 expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(10);
 fail=false;
 await resume();
 expect(cachedAccountUsage('native')).toMatchObject({progress:{pages:2,history:{first_day:'2026-01-01'}},rows:[{tokens:{total_tokens:30}}]});
 fail=true;
 await expect(resume()).rejects.toThrow();
 fail=false;
 await writeFile(path,line(4)+line(5));
 await expect(resume()).rejects.toThrow(/文件被替换/);
 expect(cachedAccountUsage('native').rows[0].tokens.total_tokens).toBe(30);
});

it('rolls the scheduled checkpoint forward and repairs corrupt CSV even on an empty scan',async()=>{
 const account='native';
 await collectAccountUsage(account,{deferExport:true});
 expect(usageCsvPending(account)).toBeDefined();
 exportUsageCsv(account,{scheduled:true});
 const snapshot=readUsageCsv(account)!;
 const {readFileSync,writeFileSync}=await import('node:fs');
 const root=usageCsvDirectory(account),manifest=()=>JSON.parse(readFileSync(join(root,'manifest.json'),'utf8'));
 const before=manifest();
 expect(before.projection).toBeTruthy();
 const stamp=new Date(Date.now()+1000).toISOString();
 getDb().prepare('UPDATE codex_usage_status SET checked_at=? WHERE account=?').run(stamp,account);
 exportUsageCsv(account,{scheduled:true});
 expect(readUsageCsv(account)).toEqual({...snapshot,checkpoint:stamp});
 expect(manifest().dates).toEqual(before.dates);
 writeFileSync(join(root,Object.values<{usage:string}>(manifest().dates)[0].usage),'corrupt');
 exportUsageCsv(account,{scheduled:true});
 expect(readUsageCsv(account)).toEqual({...snapshot,checkpoint:stamp});
});

it('retires only removed provider publications on startup with a valid catalog',()=>{
 const db=getDb();
 const save=db.prepare('INSERT INTO codex_usage_csv_pending VALUES(?,?,1)');
 for(const account of ['provider:removed','provider:kept','provider:native','native','account:ssh'])save.run(account,'2026-11-30');
 const catalog=db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('agent_management_codex',?)");
 catalog.run('{broken');
 initAccountUsage();
 expect(db.prepare('SELECT count(*) FROM codex_usage_csv_pending').pluck().get()).toBe(5);
 catalog.run(JSON.stringify({providers:[{id:'kept',enabled:false}]}));
 initAccountUsage();initAccountUsage();
 expect(db.prepare('SELECT account FROM codex_usage_csv_pending ORDER BY account').pluck().all())
  .toEqual(['account:ssh','native','provider:kept','provider:native']);
});

it('closes catchup after a complete inventory with only previously reported errors',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
 respond([row]);await collectAccountUsage('native');
 vi.setSystemTime(new Date('2026-01-04T12:00:00Z'));
 const progress={files_complete:1,history_files:1,bytes_read:0};
 const result={partial:true,errors:2,carried_errors:2,inventory_complete:true,progress};
 const boundary=()=>getDb().prepare('SELECT started_at FROM codex_usage_scan_boundary').pluck().get();
 const previous=boundary();
 respond([],{...result,carried_errors:1});await collectAccountUsage('native');
 const last=()=>getDb().prepare('SELECT last_day FROM codex_usage_ledger').pluck().get();
 expect(last()).toBe('2026-01-01');
 expect(boundary()).toBe(previous);
 respond([],result);await collectAccountUsage('native');
 expect(boundary()).toBe('2026-01-04T12:00:00.000Z');
 expect(last()).toBe('2026-01-04');
 expect(cachedAccountUsage('native')).toMatchObject({partial:true,progress:{errors:2,carried_errors:2}});
 await collectAccountUsage('native');
 expect(JSON.parse(vi.mocked(localCommandInput).mock.calls.at(-1)![1]).mode).toBe('daily');
});

it('distinguishes archival gaps and isolated model differences from actual token conflicts without replacing the ledger',async()=>{
 const home=join(fixture.dir,'retained');
 vi.stubEnv('CODEX_HOME',home);
 await mkdir(join(home,'sessions'),{recursive:true});
 const path=join(home,'sessions','test.jsonl');
 const line=(n:number,model:string)=>JSON.stringify({type:'token_usage_record',timestamp:'2026-01-01T01:00:00Z',
   payload:{response_id:'receipt-'+n,model,usage:tokens}})+'\n';
 await writeFile(path,line(1,'a')+line(2,'b')+line(3,'c'));
 await writeFile(join(home,'sessions','bad.jsonl'),'{broken}\n');
 vi.mocked(localCommandInput).mockImplementation(runUsageScanner);
 await collectAccountUsage('native');
 const db=getDb();
 const before=()=>db.prepare('SELECT model,total_tokens FROM codex_usage_records ORDER BY model').all();
 const old=before();
 db.exec(`UPDATE codex_usage_file_checkpoints SET checkpoint=json_remove(checkpoint,'$.issues');
   UPDATE codex_usage_progress SET data=json_set(data,'$.issues',json_object('legacy',1))`);
 await writeFile(path,line(1,'a')+line(2,'new-model'));
 db.prepare('DELETE FROM codex_usage_rule_versions').run();
 await refreshUsageRules('native');
 const rule=()=>db.prepare('SELECT state,reason FROM codex_usage_rule_versions').get();
 expect(rule()).toMatchObject({state:'retained',reason:expect.stringMatching(/缺少原始回执 1.*无会话标识 1.*模型不同 1/)});
 expect(before()).toEqual(old);
 expect(cachedAccountUsage('native').progress.issues).toEqual({parse:1});
 await writeFile(path,line(1,'a')+line(2,'new-model').replace('"total_tokens":10','"total_tokens":20'));
 db.prepare('DELETE FROM codex_usage_rule_versions').run();
 await refreshUsageRules('native');
 expect(rule()).toMatchObject({state:'blocked',reason:expect.stringContaining('tokens')});
 expect(before()).toEqual(old);
});

it('keeps shared Claude writes unpriced in daily and hourly usage after CSV publication', async () => {
  vi.stubEnv('HOME',fixture.dir);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T08:00:00Z'));
  initModelPricing();
  const model='claude-sonnet-5-5';
  const table='| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n'+
    '| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok |';
  await refreshModelPricing(async url=>String(url)===pricingSources.claude?new Response(table):new Response(null,{status:404}));
  updateAgentManagement('claude',()=>({defaults:{},providers:[{id:'fixture',name:'Fixture',kind:'anthropic',enabled:true,
    fields:{baseUrl:'https://api.anthropic.com',models:[model]}}]}));
  const account='provider:_claude_fixture';
  const events=['a','b'].map((key,i)=>({key:key.repeat(64),day:'2026-12-24',hour:'2026-12-24T08:00:00+00:00',
    at:`2026-12-24T08:00:0${i}.000Z`,cwd:'/project',model,provider:'_claude_fixture',tier:null,
    tokens:{input_tokens:10000,cached_input_tokens:9000,output_tokens:40,reasoning_output_tokens:0,total_tokens:10040,cache_write_input_tokens:i*100}}));
  respond([],{events});
  await collectAccountUsage(account);
  exportUsageCsv(account);
  const expected={coverage:{covered:1,total:2},amount:expect.closeTo(0.0033,8)};
  expect(cachedAccountUsage(account).rows[0].models[0].api_cost).toMatchObject(expected);
  expect(cachedGroupUsage([account],'hour',true).rows[0].api_cost).toMatchObject(expected);
});

it('keeps committed facts and checkpoints through a failed SSH source rotation',async()=>{
 const db=getDb();
 const cfg=(home:string)=>JSON.stringify({username:'fixture',port:22,codexCommand:'codex',codexHome:home,identityFile:''});
 db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('rotate','codex','rotate','account',1,?,'[]')").run(cfg('/old'));
 await collectAccountUsage('rotate');
 const facts=()=>db.prepare("SELECT hex(event_id),seen_day FROM codex_usage_records WHERE account='rotate'").all();
 const before=facts();expect(before).toHaveLength(1);
 db.prepare("UPDATE agent_environments SET config=? WHERE id='rotate'").run(cfg('/new'));
 vi.mocked(accountCommandInput).mockRejectedValueOnce(Error('offline'));
 await collectAccountUsage('rotate');
 expect(facts()).toEqual(before);
 expect(cachedAccountUsage('rotate').rows).toEqual([]);
 db.prepare("UPDATE agent_environments SET config=? WHERE id='rotate'").run(cfg('/old'));
 expect(cachedAccountUsage('rotate').rows[0].tokens.total_tokens).toBe(10);
 vi.mocked(accountCommandInput).mockImplementationOnce(async(_c,_script,input)=>{
   for(const home of ['/new','/old'])db.prepare("UPDATE agent_environments SET config=? WHERE id='rotate'").run(cfg(home));
   return response(input,[{...row,cwd:'/during-handoff'}]);
 });
 await collectAccountUsage('rotate');
 expect(facts()).toEqual(before);
});
it('detects conflicting receipts during ordinary incremental scans',async()=>{
 vi.stubEnv('CODEX_HOME',fixture.dir);
 await mkdir(join(fixture.dir,'sessions'),{recursive:true});
 const path=join(fixture.dir,'sessions','receipts.jsonl');
 const line=(n:number)=>JSON.stringify({type:'token_usage_record',timestamp:'2026-01-01T01:00:00Z',payload:{response_id:'same',usage:{...tokens,input_tokens:n,total_tokens:n}}})+'\n';
 vi.mocked(localCommandInput).mockImplementation(runUsageScanner);
 await writeFile(path,line(10));
 await collectAccountUsage('native');
 await appendFile(path,line(13));
 await collectAccountUsage('native');
 expect(cachedAccountUsage('native')).toMatchObject({partial:true,rows:[{tokens:{total_tokens:10}}]});
});

it.each(['legacy','sqlite'])('reuses unchanged dates and refreshes only the dirty date with full rebuild parity (%s)',async(storage)=>{
 if(storage==='sqlite'){
   const {startUsageDatabase}=await import('../src/services/agents/codex/usage-database.js');
   startUsageDatabase();
 }
 const {buildAccountUsageReports}=await import('../src/services/agents/codex/account-usage.js');
 const home=join(fixture.dir,'incremental');vi.stubEnv('CODEX_HOME',home);
 await mkdir(join(home,'sessions'),{recursive:true});
 const path=join(home,'sessions','daily.jsonl');
 const line=(id:number,day:string)=>JSON.stringify({type:'token_usage_record',timestamp:day+'T10:00:00Z',payload:{response_id:'r'+id,usage:tokens}})+'\n';
 vi.mocked(localCommandInput).mockImplementation(runUsageScanner);
 await writeFile(path,line(1,'2026-01-01')+line(2,'2026-01-02'));
 const report=async(previous?:any)=>{
  await collectAccountUsage('native',{deferExport:true});
  exportUsageCsv('native',{scheduled:true});
  return buildAccountUsageReports('native',20000,previous);
 };
 const initial=await report(),again=await report(initial);
 expect(again.day.progress.recalculated_daily_rows).toBe(0);
 expect(again.day.rows).toEqual(initial.day.rows);
 expect(again.day.rows[0]).toBe(initial.day.rows[0]);
 expect(again.hour.rows[0]).toBe(initial.hour.rows[0]);
 await appendFile(path,line(3,'2026-01-01'));
 const next=await report(again),reference=buildAccountUsageReports('native',20000);
 expect(next.day.progress.recalculated_daily_rows).toBe(1);
 expect(next.day.rows).toEqual(reference.day.rows);
 expect(next.day.rows.find(r=>r.date==='2026-01-02')).toBe(again.day.rows.find(r=>r.date==='2026-01-02'));
 expect(next.day.rows.find(r=>r.date==='2026-01-01')).not.toBe(again.day.rows.find(r=>r.date==='2026-01-01'));
 expect(next.hour.rows).toEqual(reference.hour.rows);
 const db=getDb();
 const source=db.prepare("SELECT identity FROM codex_usage_sources WHERE account='native'").pluck().get();
 const start='2026-01-01T09:59:00Z',end='2026-01-01T10:04:00Z',hour='2026-01-01T10:00:00+00:00';
 db.prepare('INSERT INTO codex_usage_intervals VALUES(?,?,?,?,?)').run('native',source,end,start,JSON.stringify({
   start,end,change:4,reason:null,hours:[[hour,4]],shares:[[JSON.stringify(['2026-01-01',hour,'/wrong',null]),4]]
 }));
 const mismatch=buildAccountUsageReports('native',20000);
 expect(mismatch.day).toMatchObject({partial:true,error:expect.stringContaining('核对')});
 expect(mismatch.hour.partial).toBe(true);
 // An observed hour without billable usage must not invalidate the entire
 // account's immutable usage history on every subsequent minute tick.
 const reused=buildAccountUsageReports('native',20000,{...mismatch,key:'fixture',bytes:0,generatedAt:end});
 expect(reused.day.progress.recalculated_daily_rows).toBe(0);
 expect(reused.day.rows).toEqual(mismatch.day.rows);
 expect(reused.day.rows.find(row=>row.date==='2026-01-02')).toBe(mismatch.day.rows.find(row=>row.date==='2026-01-02'));
 expect(reused.hour.rows).toEqual(mismatch.hour.rows);
 expect(reused.hour.partial).toBe(true);
 expect(reused.day.partial).toBe(true);
 db.prepare("DELETE FROM codex_usage_intervals WHERE account='native'").run();
 const repaired=buildAccountUsageReports('native',20000,{...reused,key:'fixture',bytes:0,generatedAt:end});
 expect(repaired.day.progress.recalculated_daily_rows).toBe(0);
 expect(repaired.day).toMatchObject({partial:false,error:null});
});

it('does not restore stale token totals from the previous generation after quota-only export corruption',async()=>{
 const account='native';
 const day=new Date().toISOString().slice(0,10);
 respond([{...row,day}]);
 await collectAccountUsage(account,{deferExport:true});
 exportUsageCsv(account,{scheduled:true});
 respond([{...row,day,cwd:'/late'}]);
 await collectAccountUsage(account,{deferExport:true});
 exportUsageCsv(account,{scheduled:true});
 expect(readUsageCsv(account)?.current).toHaveLength(2);
 const {readFileSync,writeFileSync}=await import('node:fs');
 const root=usageCsvDirectory(account),manifest=JSON.parse(readFileSync(join(root,'manifest.json'),'utf8'));
 writeFileSync(join(root,manifest.dates[manifest.day].usage),'corrupt');
 exportUsageCsv(account,{scheduled:true});
 expect(readUsageCsv(account)?.current).toHaveLength(2);
});

it('labels channel workspaces without changing request paths, totals or interval shares',async()=>{
 const {buildAccountUsageReports}=await import('../src/services/agents/codex/account-usage.js');
 const db=getDb(),root=join(fixture.dir,'custom-tabs');
 vi.stubEnv('AGENTMANAGER_TAB_STORAGE_DIR',root);
 db.exec(`
   INSERT INTO users(id,username,password_hash,role) VALUES('owner','tester','unused','member');
   INSERT INTO platform_ai_channels(id,name,kind) VALUES('bot','private name','qq'),('other','other bot','wecom_bot'),('group','group','wecom_webhook');
   INSERT INTO projects(id,name,path) VALUES('p','Real artifacts','/workspace/artifacts');
 `);
 const channels=[['web',null],['chat','bot'],['chat2','bot'],['work','other'],['notice',null]] as const;
 for(const [id,channel] of channels){
  db.prepare("INSERT INTO sessions(id,task,status,agent_id) VALUES(?,'test','running','codex')").run(id);
  db.prepare("INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,session_id) VALUES(?,'owner',?,?,'test',?)").run(id,channel,id==='web'?'manager:'+id:id,id);
 }
 db.exec(`
   INSERT INTO platform_ai_notification_targets(id,channel_id,user_id) VALUES('target','group','owner');
   INSERT INTO platform_ai_project_notifications(id,user_id,project_id,recipient_id,conversation_id,since_ms)
     VALUES('rule','owner','p','target:target','notice',0);
 `);
 const paths=[...channels.map(([id])=>join(root,id,'artifacts')),join(root,'removed','artifacts'),'/workspace/artifacts','/other/tab-memory/chat/artifacts',join(fixture.dir,'workspaces','chat','src')];
 const hour='2026-01-01T10:00:00+00:00';
 await refreshModelPricing(async url=>String(url)===pricingSources.openai
   ?new Response('### Standard pricing data\n| gpt-6.1-sol | $2 | $10 | $0.10 |')
   :new Response(null,{status:404}));
 respond(paths.map(cwd=>({...row,tokens:{...tokens,cached_input_tokens:0},model:'gpt-6.1-sol',cwd,hour,at:'2026-01-01T10:00:10Z'})));
 await collectAccountUsage('native',{deferExport:true});
 exportUsageCsv('native',{scheduled:true});
 const source=db.prepare("SELECT identity FROM codex_usage_sources WHERE account='native'").pluck().get();
 const start='2026-01-01T09:59:00Z',end='2026-01-01T10:04:00Z';
 db.prepare('INSERT INTO codex_usage_intervals VALUES(?,?,?,?,?)').run('native',source,end,start,JSON.stringify({
  start,end,change:paths.length,reason:null,hours:[[hour,paths.length]],shares:paths.map(path=>[JSON.stringify([row.day,hour,path,null]),1])
 }));
 const initial=buildAccountUsageReports('native',100);
 for(const report of [initial.day,initial.hour]){
  expect(report.rows).toHaveLength(paths.length);
  expect(paths.map(path=>report.rows.find(r=>r.cwd===path)?.project_name))
   .toEqual([...Array(5).fill('superAgent'),'未归属','Real artifacts','artifacts','superAgent']);
  expect(report.rows.find(r=>r.cwd===paths[1])).toMatchObject({super_agent:{id:'chat',name:'QQ'}});
  expect(report.rows.find(r=>r.cwd===paths[4])).toMatchObject({super_agent:{id:'notice',name:'企微'}});
  expect(report.rows.find(r=>r.cwd===paths.at(-1))).toMatchObject({super_agent:{id:'chat',name:'QQ'}});
  expect(report.rows.reduce((sum,r)=>sum+r.tokens.total_tokens!,0)).toBe(paths.length*10);
  for(const item of report.rows)expect(item.models[0].actual_quota).toBe(1);
 }
 db.prepare("UPDATE platform_ai_conversations SET session_id=NULL WHERE id='chat'").run();
 const next=buildAccountUsageReports('native',100,{...initial,key:'fixture',bytes:0,generatedAt:end});
 for(const report of [next.day,next.hour]){
  expect(report.rows.find(r=>r.cwd===paths[1])).toMatchObject({project_name:'未归属'});
  expect(report.rows.find(r=>r.cwd===paths[2])).toMatchObject({project_name:'superAgent',super_agent:{id:'chat2',name:'QQ'}});
 }
});

it('reuses verified dates on upgraded retained ledgers, rejecting truncated and newly failed snapshots',async()=>{
 const {buildAccountUsageReports}=await import('../src/services/agents/codex/account-usage.js');
 const db=getDb(),id='native';
 const home=join(fixture.dir,'legacy');vi.stubEnv('CODEX_HOME',home);
 await mkdir(join(home,'sessions'),{recursive:true});
 const path=join(home,'sessions','daily.jsonl');
 const line=(id:number,day:string)=>JSON.stringify({type:'token_usage_record',timestamp:day+'T10:00:00Z',payload:{response_id:'r'+id,usage:tokens}})+'\n';
 vi.mocked(localCommandInput).mockImplementation(runUsageScanner);
 await writeFile(path,line(1,'2026-01-01')+line(2,'2026-01-02')+'{invalid\n');
 const collect=async()=>{
  await collectAccountUsage(id,{deferExport:true});
  exportUsageCsv(id,{scheduled:true});
 };
 await collect();
 db.prepare("DELETE FROM codex_usage_day_versions WHERE account=?").run(id);
 db.prepare("UPDATE codex_usage_rule_versions SET state='retained',reason='fixture' WHERE account=?").run(id);
 initAccountUsage();
 await collect();
 const report=(prior?:any,limit=100)=>buildAccountUsageReports(id,limit,prior);
 const initial=report();
 expect(initial.day).toMatchObject({partial:true,progress:{history_state:'retained',carried_errors:1}});
 const stable=report(initial);
 expect(stable.day.progress.recalculated_daily_rows).toBe(0);
 expect(stable.day.partial).toBe(true);
 expect(stable.day.rows).toEqual(initial.day.rows);
 expect(stable.hour.rows).toEqual(initial.hour.rows);
 const truncated=report(undefined,1);
 expect(report(truncated).day.rows).toEqual(initial.day.rows);
 await appendFile(path,line(3,'2026-01-01'));
 await collect();
 const late=report(stable),full=report();
 expect(late.day.progress.recalculated_daily_rows).toBe(1);
 expect(late.day.rows).toEqual(full.day.rows);
 expect(late.hour.rows).toEqual(full.hour.rows);
 await appendFile(path,'{invalid\n');
 await collect();
 const failed=report(late);
 expect(failed.day.progress.recalculated_daily_rows).toBe(2);
 expect(failed.day.partial).toBe(true);
});

it('does not promote a fresh error to a carried error on a later page in the same scan',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
 await collectAccountUsage('native');
 const boundary=()=>getDb().prepare('SELECT started_at FROM codex_usage_scan_boundary').pluck().get();
 const before=boundary();
 vi.advanceTimersByTime(60_000);
 const cursor='a'.repeat(64);
 const progress={files_total:1,files_complete:1,history_files:1,bytes_read:10};
 const result={errors:1,partial:true,progress};
 vi.mocked(localCommandInput).mockImplementationOnce(async(_,input)=>response(input,[],{
   ...result,more:true,carried_errors:0,checkpoints:{[cursor]:{offset:1}}
 }));
 respond([],{...result,carried_errors:1,inventory_complete:true});
 await collectAccountUsage('native');
 expect(boundary()).toEqual(before);
 expect(cachedAccountUsage('native').progress.carried_errors).toBe(0);
 vi.advanceTimersByTime(60_000);
 await collectAccountUsage('native');
 expect(boundary()).toBe('2026-01-01T12:02:00.000Z');
});

it('sends compact inventory for cold files and preserves changed, removed, replaced and malformed receipts',async()=>{
 const home=join(fixture.dir,'cold');
 vi.stubEnv('CODEX_HOME',home);
 const dir=join(home,'sessions');
 await mkdir(dir,{recursive:true});
 vi.mocked(localCommandInput).mockImplementation(runUsageScanner);
 const day='2026-01-01';
 const line=(id:number)=>JSON.stringify({type:'token_usage_record',timestamp:day+'T10:00:00Z',payload:{response_id:'cold-'+id,usage:tokens}})+'\n';
 const path=(i:number)=>join(dir,i+'.jsonl');
 for(let i=0;i<256;i++){
  await writeFile(path(i),line(i)+(i===1?'{broken\n':''));
  await utimes(path(i),1,1);
 }
 const collect=async()=>{
  await collectAccountUsage('native');
  const u=cachedAccountUsage('native');
  expect(u.progress.issues).toEqual({parse:1});
  return u;
 };
 const first=await collect();
 const idle=await collect();
 const fresh=()=>getDb().prepare("SELECT count(*) FROM codex_usage_file_checkpoints WHERE account='native'").pluck().get();
 expect(idle.rows).toEqual(first.rows);
 expect(idle.progress.bytes_read).toBe(0);
 expect(idle.progress.carried_errors).toBe(1);
 const calls=vi.mocked(localCommandInput);
 const before=calls.mock.calls.length;
 await appendFile(path(1),line(256));
 await rm(path(2));await writeFile(path(3),line(257));await writeFile(path(300),line(258));
 const changed=await collect();
 expect(changed.rows[0].tokens.total_tokens).toBe(2590);
 expect(fresh()).toBe(256);
 expect((await collect()).rows).toEqual(changed.rows);
 expect(calls.mock.calls.length-before).toBeLessThanOrEqual(4);
 console.log('cold-256',idle.progress.transfer_bytes,changed.progress.transfer_bytes,idle.progress.elapsed_ms,changed.progress.elapsed_ms);
 expect(idle.progress.transfer_bytes).toBeLessThan(20000);
 // If another group changes between probes, retry once with exact cursors.
 await appendFile(path(4),line(259));
 const race=calls.mock.calls.length;
 calls.mockResolvedValueOnce(JSON.stringify({changed_buckets:['aa']}))
      .mockResolvedValueOnce(JSON.stringify({changed_buckets:['bb']}));
 expect((await collect()).rows[0].tokens.total_tokens).toBe(2600);
 expect(calls.mock.calls.length-race).toBe(3);
 expect((await collect()).rows[0].tokens.total_tokens).toBe(2600);
});

it('includes external account events by original time and turn in admin analytics only',async()=>{
 const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
 const db=getDb();
 const add=db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at) VALUES('native',?,'2026-01-02','/home/cli/work','gpt-6.1-sol',?,?)`);
 for(const [i,t] of ['t1','t1','t2'].entries())add.run('test'+i,JSON.stringify({_session:'external',_turn:t,input_tokens:12,cached_input_tokens:10,output_tokens:2,total_tokens:14}),`2026-01-02T00:0${i}:00Z`);
 const q=parseInsights({scope:'platform',interval:'turn',group:'user',from:String(Date.parse('2026-01-02')),until:String(Date.parse('2026-01-03'))})!;
 const view={viewer:'fixture'};
 const report=readInsights(q,view);
 expect(report.points.map(p=>p.requests)).toEqual([2,1]);
 expect(report.groups[0]).toMatchObject({name:'cli',requests:3,total:42});
 expect(JSON.stringify(report)).not.toContain('/home/');
 expect(readInsights({...q,interval:'minute'},view).points).toHaveLength(3);
 expect(readInsights({...q,scope:'mine'},view).summary.requests).toBe(0);
});

it('matches account receipts only by scoped request identity; a reused ID cannot erase another account',async()=>{
 const {dailyLedger}=await import('../src/services/agents/codex/daily-ledger.js');
 const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
 const db=getDb(), start=Date.parse('2026-02-02'),id=usageRequestKey('r')!;
 const add=db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,at) VALUES(?,?,'2026-02-02','/home/cli/work','gpt-6.1-sol',?,?)`);
 for(const account of ['native','account:second'])add.run(account,id,JSON.stringify({_session:'same',_turn:'turn-'+account,input_tokens:12,cached_input_tokens:10,output_tokens:2,total_tokens:14}),new Date(start).toISOString());
 const platform={id:'one',at:start,key:'',requests:1,account:'native',session:'same',tokens:{input_tokens:12,cached_input_tokens:10,output_tokens:2,total_tokens:14},turn:undefined};
 const rows=[...dailyLedger.externalReceipts(db,{start,end:start+1000,limit:10},new Map([['r',platform]]),()=>{throw Error('unexpected conflict')})];
 expect(rows.map(r=>r.account)).toEqual(['account:second']);
 expect(platform.turn).toBe('turn-native');
});

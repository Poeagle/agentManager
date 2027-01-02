import {execFile} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,appendFile,rm,symlink,utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {nativeScanner,USAGE_SCAN} from '../src/services/agents/codex/usage-scanner.js';
let home:string,file:string;
function scan(mode='full',day='2026-01-02',options:Record<string,unknown>={}){return new Promise<any>((resolve,reject)=>{const child=execFile(nativeScanner??'python3',nativeScanner?[]:['-c',USAGE_SCAN],{maxBuffer:1024*1024},(error,out)=>error?reject(error):resolve(JSON.parse(out)));child.stdin!.end(JSON.stringify({home,mode,day,...options}));});}
const meta=JSON.stringify({type:'session_meta',payload:{cwd:'/project'}})+'\n';
const context=JSON.stringify({type:'turn_context',payload:{model:'gpt-6.1-sol'}})+'\n';
const record=(stamp:string,total:number,last:number)=>JSON.stringify({type:'event_msg',timestamp:stamp,payload:{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last,input_tokens:last,output_tokens:0}}}})+'\n';
beforeEach(async()=>{home=await mkdtemp(join(tmpdir(),'codex-usage-test-'));await mkdir(join(home,'sessions'));file=join(home,'sessions','rollout-test.jsonl');});
afterEach(async()=>{await rm(home,{recursive:true,force:true});});

it('reuses an unchanged verified target checkpoint and rereads on file or provenance changes', async () => {
 const nativeId = '019ff001-1111-7111-8111-111111111111';
 const target = join(home, 'sessions', `rollout-${nativeId}.jsonl`);
 const header = JSON.stringify({ type: 'session_meta', payload: { id: nativeId, cwd: '/project' } }) + '\n';
 const timestamp = '2026-01-02T12:00:00Z';
 const fixedMtime = new Date(timestamp);
 await writeFile(target, header + context + record(timestamp, 30, 30));
 await utimes(target, fixedMtime, fixedMtime);
 const first = await scan('full', '2026-01-02', { save_checkpoints: true, checkpoint_version: 6 });
 const options = { target_candidates: true, native_id: nativeId, target_checkpoints: first.checkpoints, checkpoint_version: 6 };
 const unchanged = await scan('full', '2026-01-02', options);
 expect(unchanged.progress).toMatchObject({ files_complete: 1, bytes_read: 0 });
 expect(unchanged.candidates).toEqual([]);
 const excluded = await scan('full', '2026-01-02', { ...options, origins: { [nativeId]: { exclude: true } } });
 expect(excluded.progress.bytes_read).toBeGreaterThan(0);
 expect(excluded.candidates).toEqual([]);

 await writeFile(target, header + context + record(timestamp, 50, 50));
 await utimes(target, fixedMtime, fixedMtime);
 const rewritten = await scan('full', '2026-01-02', options);
 expect(rewritten.progress.bytes_read).toBeGreaterThan(0);
 expect(rewritten.candidates).toMatchObject([{ tokens: { total_tokens: 50 } }]);
 await appendFile(target, '{"type":"token_usage_record"');
 const partial = await scan('full', '2026-01-02', options);
 expect(partial.partial).toBe(true);
});

describe('account-scoped complete-file scanner',()=>{
 it('uses native settings events to attribute Fast and standard requests separately',async()=>{
  const setting=(tier:string)=>JSON.stringify({type:'event_msg',payload:{type:'thread_settings_applied',thread_settings:{service_tier:tier}}})+'\n';
  await writeFile(file,meta+context+setting('priority')+record('2026-01-02T12:00:00Z',10,10)+setting('default')+record('2026-01-02T12:01:00Z',30,20));
  const result=await scan('full','2026-01-02',{includeEvents:true});
  expect(result.rows.map((row:any)=>[row.tier,row.tokens.total_tokens])).toEqual([['priority',10],['default',20]]);
  expect(result.events.map((event:any)=>event.tier)).toEqual(['priority','default']);
 });
 it('uses the requested local zone for both file modification dates and event attribution',async()=>{
  await writeFile(file,meta+context+record('2026-11-11T15:59:59Z',10,10)+record('2026-11-11T16:00:00Z',30,20));await utimes(file,new Date('2026-11-11T16:34:00Z'),new Date('2026-11-11T16:34:00Z'));
  const local=await scan('daily','2026-11-12',{timezone:'Asia/Taipei',includeEvents:true});expect(local.progress.files_selected).toBe(1);expect(local.rows[0]).toMatchObject({day:'2026-11-12',tokens:{total_tokens:20}});expect(local.rows).toHaveLength(1);expect(local.events[0].hour).toBe('2026-11-12T00:00:00+08:00');
  const all=await scan('full','2026-11-12',{timezone:'Asia/Taipei'});expect(all.rows.map((r:any)=>r.day)).toEqual(['2026-11-11','2026-11-12']);
 });
 it('handles a 25-hour local day across DST and does not use the SSH process timezone',async()=>{
  await writeFile(file,meta+record('2026-11-01T05:30:00Z',10,10)+record('2026-11-01T06:30:00Z',30,20));await utimes(file,new Date('2026-11-02T04:59:00Z'),new Date('2026-11-02T04:59:00Z'));
  const result=await scan('daily','2026-11-01',{timezone:'America/New_York',includeEvents:true});expect(result.rows[0]).toMatchObject({day:'2026-11-01',requests:2,tokens:{total_tokens:30}});expect(result.events.map((event:any)=>event.hour)).toEqual(['2026-11-01T01:00:00-04:00','2026-11-01T01:00:00-05:00']);
 });
 it('does not charge imported paginated history or inherited snapshot notifications to the destination Engine',async()=>{
  const parent='019ff001-1111-7111-8111-111111111111',child='019ff001-2222-7222-8222-222222222222';
  const ancestor=JSON.stringify({type:'session_meta',payload:{id:parent,cwd:'/project'}})+'\n'+context+record('2026-01-02T10:00:00Z',500,100);
  const ancestorPath=join(home,'sessions',`rollout-${parent}.jsonl`);await writeFile(ancestorPath,ancestor+record('2026-01-02T11:00:00Z',900,400));
  await writeFile(file,JSON.stringify({type:'session_meta',timestamp:'2026-01-02T12:00:00Z',payload:{id:child,cwd:'/project',forked_from_id:parent,timestamp:'2026-01-02T12:00:00Z',history_base:{thread_id:parent,end_byte_offset:Buffer.byteLength(ancestor)}}})+'\n'+context+record('2026-01-02T12:00:01Z',500,100)+record('2026-01-02T13:00:00Z',520,20));
  const options={origins:{[parent]:{exclude:true},[child]:{after:'2026-01-02T11:59:59Z'}}};const result=await scan('full','2026-01-02',options);expect(result.rows).toHaveLength(1);expect(result.rows[0]).toMatchObject({requests:1,tokens:{total_tokens:20}});expect(result.errors).toBe(0);expect(result.progress.lineage_bytes_read).toBeGreaterThan(0);expect(result.progress.lineage_bytes_read).toBeLessThan(1024);
  const again=await scan('full','2026-01-02',{...options,known_events:result.event_keys['2026-01-02']});expect(again.rows).toEqual([]);expect(again.event_keys).toEqual({});
 });
 it('uses native fork boundaries for legacy copies and keeps independent new turns distinct at identical timestamps',async()=>{
  const forked=JSON.stringify({type:'session_meta',payload:{id:'fork',forked_from_id:'source',timestamp:'2026-01-02T12:30:00Z',cwd:'/project'}})+'\n';
  await writeFile(file,forked+context+record('2026-01-02T12:00:00Z',500,100)+record('2026-01-02T13:00:00Z',530,30));expect((await scan()).rows[0]).toMatchObject({requests:1,tokens:{total_tokens:30}});
  for(const turn of ['first-new-turn','second-new-turn'])await writeFile(join(home,'sessions',turn+'.jsonl'),meta+JSON.stringify({type:'turn_context',payload:{model:'gpt-6.1-sol',turn_id:turn}})+'\n'+record('2026-01-02T13:00:00Z',100,100));const combined=await scan();expect(combined.rows[0]).toMatchObject({requests:3,tokens:{total_tokens:230}});
 });
 it('does not interpret compaction summaries or replayed cumulative snapshots as extra requests',async()=>{
  const turn=JSON.stringify({type:'turn_context',payload:{model:'gpt-6.1-sol',turn_id:'actual-turn'}})+'\n';
  await writeFile(file,meta+turn+record('2026-01-02T12:00:00Z',100,100)+JSON.stringify({type:'compacted',payload:{message:'summary',replacement_history:[]}})+'\n'+record('2026-01-02T12:01:00Z',100,100)+record('2026-01-02T12:02:00Z',120,20));const first=await scan();expect(first.rows[0]).toMatchObject({requests:2,tokens:{total_tokens:120}});
  await writeFile(file,meta+turn+record('2026-01-02T12:03:00Z',120,20));expect((await scan('full','2026-01-02',{known_events:first.event_keys['2026-01-02']})).rows).toEqual([]);
 });
 it('marks unavailable lineage as partial instead of charging an unverified inherited baseline',async()=>{
  await writeFile(file,JSON.stringify({type:'session_meta',payload:{cwd:'/project',history_base:{thread_id:'missing',end_byte_offset:123}}})+'\n'+record('2026-01-02T12:00:00Z',100,100));const result=await scan();expect(result.rows).toEqual([]);expect(result.partial).toBe(true);expect(result.errors).toBeGreaterThan(0);
 });
 it('emits stable request identities so deleted source files and copied history cannot be charged twice',async()=>{
  const first=record('2026-01-02T12:00:00Z',100,100);await writeFile(file,meta+context+first);const initial=await scan();const known=initial.event_keys['2026-01-02'];expect(Buffer.from(known,'base64')).toHaveLength(32);
  expect((await scan('full','2026-01-02',{known_events:known})).rows).toEqual([]);
  await writeFile(join(home,'sessions','copy.jsonl'),meta+context+first+record('2026-01-02T13:00:00Z',150,50));await rm(file);const next=await scan('full','2026-01-02',{known_events:known});expect(next.rows[0]).toMatchObject({requests:1,tokens:{total_tokens:50}});expect(Buffer.from(next.event_keys['2026-01-02'],'base64')).toHaveLength(32);
 });
 it('respects a fixed legacy boundary, while keeping native model metadata before that boundary',async()=>{
  await writeFile(file,meta+context+record('2026-01-02T12:00:00Z',100,100)+record('2026-01-02T13:00:00Z',150,50));const result=await scan('full','2026-01-02',{baseline_at:'2026-01-02T12:30:00Z'});expect(result.rows[0]).toMatchObject({model:'gpt-6.1-sol',requests:1,tokens:{total_tokens:50}});
  await expect(scan('full','2026-01-02',{known_events:'not-base64'})).rejects.toThrow();
 });
 it('scans all history in a single pass, including a giant tool record and modern metadata',async()=>{
  const header=JSON.stringify({type:'session_meta',payload:{cwd:'/large/project',base_instructions:{text:'x'.repeat(400000)}}})+'\n';
  const tool=JSON.stringify({type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(18*1024*1024)}})+'\n';
  const longContext=JSON.stringify({type:'turn_context',payload:{instructions:'x'.repeat(400000),model:'gpt-6.1-sol'}})+'\n';
  await writeFile(file,header+longContext+tool+record('2026-01-01T12:00:00Z',10,10)+record('2026-01-02T12:00:00Z',20,10));
  await mkdir(join(home,'archived_sessions'));await writeFile(join(home,'archived_sessions','old.jsonl'),meta+record('2025-01-01T12:00:00Z',4,4));
  const result=await scan();expect(result.rows).toHaveLength(3);expect(result.rows.find((r:any)=>r.day==='2026-01-01')).toMatchObject({cwd:'/large/project',model:'gpt-6.1-sol',tokens:{total_tokens:10}});
  expect(result.errors).toBe(0);expect(result.partial).toBe(false);expect(result.progress).toMatchObject({mode:'full',history_files:2,files_selected:2,files_complete:2});expect(result.progress.bytes_read).toBe(result.progress.bytes_total);
  expect(result).not.toHaveProperty('changes');expect(result).not.toHaveProperty('events');
 });
 it('selects by UTC modification day, rereads whole files and retains only today while preserving older model context',async()=>{
  await writeFile(file,meta+context+record('2026-01-01T12:00:00Z',100,100)+record('2026-01-02T12:00:00Z',150,50));
  await utimes(file,new Date('2026-01-02T10:00:00Z'),new Date('2026-01-02T10:00:00Z'));
  const old=join(home,'sessions','not-modified-today.jsonl');await writeFile(old,meta+record('2026-01-02T11:00:00Z',999,999));await utimes(old,new Date('2026-01-01T23:59:59Z'),new Date('2026-01-01T23:59:59Z'));
  const first=await scan('daily');expect(first.rows).toHaveLength(1);expect(first.rows[0]).toMatchObject({day:'2026-01-02',model:'gpt-6.1-sol',tokens:{total_tokens:50}});expect(first.progress).toMatchObject({mode:'daily',day:'2026-01-02',history_files:2,files_selected:1,files_complete:1});expect(first.progress.history_bytes).toBeGreaterThan(first.progress.bytes_total);
  expect((await scan('daily')).rows).toEqual(first.rows);
  await appendFile(file,record('2026-01-02T13:00:00Z',170,20));await utimes(file,new Date('2026-01-02T14:00:00Z'),new Date('2026-01-02T14:00:00Z'));
  expect((await scan('daily')).rows[0]).toMatchObject({requests:2,tokens:{total_tokens:70}});
  const catchup=await scan('daily','2026-01-02',{days:['2026-01-01','2026-01-02']});expect(catchup.rows.find((r:any)=>r.day==='2026-01-01').tokens.total_tokens).toBe(100);expect(catchup.progress.files_selected).toBe(2);
 });
 it('deduplicates inherited fork records, repeated snapshots and charges last-request counters only',async()=>{
  const body=meta+context+record('2026-01-02T12:00:00Z',5000,50)+record('2026-01-02T12:01:00Z',5000,50);
  await writeFile(file,body);await writeFile(join(home,'sessions','copy.jsonl'),body);
  const result=await scan();expect(result.rows).toHaveLength(1);expect(result.rows[0]).toMatchObject({requests:1,tokens:{total_tokens:50}});
 });
 it('returns stable bounded request fingerprints for cross-engine deduplication',async()=>{
  const body=JSON.stringify({type:'session_meta',payload:{cwd:'/project',model_provider:'fixture-provider'}})+'\n'+context+record('2026-01-02T12:00:00Z',5000,50);await writeFile(file,body);await writeFile(join(home,'sessions','copy.jsonl'),body);
  const first=await scan('full','2026-01-02',{includeEvents:true}),second=await scan('full','2026-01-02',{includeEvents:true});
  expect(first.events).toHaveLength(1);expect(first.events[0]).toMatchObject({key:expect.stringMatching(/^[a-f0-9]{64}$/),day:'2026-01-02',provider:'fixture-provider',tokens:{total_tokens:50}});expect(first.events).toEqual(second.events);expect(first.events_truncated).toBe(false);
 });
 it('handles UTC timestamp boundaries and a reordered outer type without assuming local timezone',async()=>{
  const r=JSON.parse(record('2026-01-03T00:30:00+08:00',10,10));await writeFile(file,meta+JSON.stringify({payload:r.payload,timestamp:r.timestamp,type:r.type})+'\n');
  await utimes(file,new Date('2026-01-02T23:00:00Z'),new Date('2026-01-02T23:00:00Z'));
  expect((await scan('daily')).rows[0].day).toBe('2026-01-02');
 });
 it('does not let missing fields poison complete requests in the same model aggregate',async()=>{
  const complete=JSON.parse(record('2026-01-02T12:00:00Z',100,100));complete.payload.info.last_token_usage.cached_input_tokens=50;const partial=JSON.parse(record('2026-01-02T13:00:00Z',120,20));delete partial.payload.info.last_token_usage.input_tokens;
  await writeFile(file,meta+context+[complete,partial].map(r=>JSON.stringify(r)+'\n').join(''));const result=await scan();expect(result.rows).toHaveLength(2);expect(result.rows.find((r:any)=>r.tokens.input_tokens===100).tokens.cached_input_tokens).toBe(50);expect(result.rows.find((r:any)=>r.tokens.input_tokens===null).tokens.total_tokens).toBe(20);
 });
 it('does not follow symlinks, reports malformed or incomplete lines and recovers by rereading',async()=>{
  const next=record('2026-01-02T12:00:00Z',100,100);await writeFile(file,meta+'broken\n'+next.slice(0,-4));
  const partial=await scan();expect(partial.rows).toHaveLength(0);expect(partial.partial).toBe(true);
  await appendFile(file,next.slice(-4));expect((await scan()).rows[0].tokens.total_tokens).toBe(100);
  await writeFile(file,meta);const secret=join(home,'auth.jsonl');await writeFile(secret,next);await symlink(secret,join(home,'sessions','escape.jsonl'));
  const result=await scan();expect(result.rows).toHaveLength(0);expect(result.errors).toBeGreaterThan(0);
 });
});

it('catches up a multi-day gap using modified files and stable identities without scanning cold history',async()=>{
 const cold=join(home,'sessions','cold.jsonl');await writeFile(cold,meta+context+record('2025-12-01T12:00:00Z',100,100));await utimes(cold,new Date('2025-12-01T12:00:00Z'),new Date('2025-12-01T12:00:00Z'));
 await writeFile(file,meta+context+record('2026-01-01T12:00:00Z',100,100)+record('2026-01-02T12:00:00Z',150,50)+record('2026-01-03T12:00:00Z',175,25));await utimes(file,new Date('2026-01-03T12:00:00Z'),new Date('2026-01-03T12:00:00Z'));
 const initial=await scan('catchup','2026-01-01',{since_day:'2026-01-01',includeEvents:true});
 const result=await scan('catchup','2026-01-04',{since_day:'2026-01-01',known_events:initial.event_keys['2026-01-01'],includeEvents:true});
 expect(result.progress).toMatchObject({history_files:2,files_selected:1});expect(result.rows.map((r:any)=>[r.day,r.tokens.total_tokens])).toEqual([['2026-01-02',50],['2026-01-03',25]]);
 const keys=Buffer.concat([Buffer.from(initial.event_keys['2026-01-01'],'base64'),...Object.values(result.event_keys).map(v=>Buffer.from(v as string,'base64'))]).toString('base64');
 expect((await scan('catchup','2026-01-04',{since_day:'2026-01-01',known_events:keys})).rows).toEqual([]);
 await expect(scan('catchup','2026-01-04',{since_day:'2026-01-05'})).rejects.toThrow();
});

it('prefers native request receipts over stale echoes and resumes from the committed byte boundary',async()=>{
 const usage=(total:number)=>({total_tokens:total,input_tokens:total-10,cached_input_tokens:3,output_tokens:10,reasoning_output_tokens:2});
 const native=(timestamp:string,id:string,total:number)=>JSON.stringify({timestamp,type:'token_usage_record',
   payload:{turn_id:'turn',response_id:id,usage:usage(total)}})+'\n';
 const echo=(timestamp:string,total:number,last:number)=>JSON.stringify({timestamp,type:'event_msg',payload:{
   type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:usage(last)},
 }})+'\n';
 const initial=meta+context+native('2026-01-01T00:00:00Z','a',100)+echo('2026-01-01T00:00:01Z',100,100);
 await writeFile(file,initial);
 const first=await scan('full','2026-01-02',{checkpoints:{},includeEvents:true});
 expect(first.rows[0]).toMatchObject({requests:1,tokens:{total_tokens:100}});
 const options={checkpoints:first.checkpoints,known_events:first.event_keys['2026-01-01'],includeEvents:true};
 expect((await scan('daily','2026-01-02',options)).progress.bytes_read).toBe(0);
 const appended=native('2026-01-02T00:00:00Z','b',170)+echo('2026-01-02T00:00:01Z',100,100)+
   native('2026-01-02T00:00:02Z','c',250)+echo('2026-01-02T00:00:03Z',350,100);
 await appendFile(file,appended);
 const next=await scan('daily','2026-01-02',options);
 expect(next.progress.bytes_read).toBe(Buffer.byteLength(appended));
 expect(next.rows[0]).toMatchObject({requests:2,tokens:{total_tokens:420}});
 expect(next.events.map((event:any)=>event.tokens.total_tokens)).toEqual([170,250]);
 expect(next.errors).toBe(0);
});

it('pages history without losing a receipt or its following echo',async()=>{
 const contents = Array.from({length:6},(_,i)=>JSON.stringify({type:'token_usage_record',timestamp:'2026-01-02T00:01:00Z',payload:{response_id:'r'+i,usage:{total_tokens:10,input_tokens:10,output_tokens:0}}})+'\n'+record('2026-01-02T00:01:00Z',(i+1)*10,10)).join('');
 await writeFile(file,meta+context+contents);
 const pages=[],checkpoints={};
 for(let i=0;i<10;i++){
  const result=await scan('full','2026-01-02',{candidate_page:true,page_size:2,checkpoints,save_checkpoints:true});
  expect(result.candidates.length).toBeLessThanOrEqual(2);
  pages.push(...result.candidates);
  Object.assign(checkpoints,result.checkpoints);
  if(!result.more)break;
 }
 expect(pages).toHaveLength(6);
 expect(new Set(pages.map(e=>e.key)).size).toBe(6);
 expect(pages.every(e=>e.alias_key)).toBe(true);
});

it('ends a page on an unpaired primary without flushing the next primary past the limit',async()=>{
 const primary=(i:number)=>JSON.stringify({type:'token_usage_record',timestamp:'2026-01-02T00:00:00Z',
   payload:{response_id:'private-'+i,usage:{total_tokens:i}}})+'\n';
 await writeFile(file,meta+primary(1)+primary(2)+primary(3));
 const options={candidate_page:true,page_size:2,checkpoints:{}};
 const first=await scan('full','2026-01-02',options);
 expect(first.candidates.map((e:any)=>e.tokens.total_tokens)).toEqual([1,2]);
 expect(first.more).toBe(true);
 expect(JSON.stringify(first)).not.toContain('private-');
 const last=await scan('full','2026-01-02',{...options,checkpoints:first.checkpoints});
 expect(last.candidates.map((e:any)=>e.tokens.total_tokens)).toEqual([3]);
 expect(last.more).toBe(false);
});

it('keeps individual issue categories across unchanged and appended checkpoints',async()=>{
 await writeFile(file,meta+record('2026-01-01T00:00:00Z',10,10)+record('2026-01-01T00:01:00Z',30,5)+'{broken}\n');
 const first=await scan('full','2026-01-02',{candidate_page:true,checkpoints:{}});
 expect(first).toMatchObject({errors:2,carried_errors:0,progress:{issues:{delta_mismatch:1,parse:1}}});
 const saved={candidate_page:true,checkpoints:first.checkpoints};
 expect(await scan('daily','2026-01-02',saved)).toMatchObject({errors:2,carried_errors:2,progress:{issues:first.progress.issues,bytes_read:0}});
 await appendFile(file,record('2026-01-01T00:02:00Z',40,10).replace('"input_tokens":10','"input_tokens":11'));
 expect(await scan('daily','2026-01-02',saved)).toMatchObject({errors:3,carried_errors:2,progress:{issues:{invalid_counters:1,delta_mismatch:1,parse:1}}});
});

it('skips a legacy zero breakdown with a positive total on initial scan and replay',async()=>{
 const stamp='2026-01-01T00:00:00Z';
 const invalid=record(stamp,700,700).replace('"input_tokens":700','"input_tokens":0,"cached_input_tokens":0,"reasoning_output_tokens":0');
 await writeFile(file,meta+invalid+record('2026-01-01T00:01:00Z',730,30));
 const full=await scan('full','2026-01-02',{includeEvents:true});
 expect(full.errors).toBe(1);
 expect(full.rows).toMatchObject([{requests:1,tokens:{total_tokens:30}}]);
 const page=await scan('full','2026-01-02',{checkpoints:{},candidate_page:true,replay:true});
 expect(page.progress.issues).toEqual({invalid_counters:1});
 expect(page.candidates).toMatchObject([{tokens:{total_tokens:30}}]);
});

it('keeps the child identity and ordinal boundary across replayed headers and incremental collection',async()=>{
 const row=(ordinal:number,type:string,payload:object)=>JSON.stringify({ordinal,type,payload,timestamp:'2026-01-02T12:00:01Z'})+'\n';
 const receipt=(ordinal:number,id:string)=>row(ordinal,'token_usage_record',{response_id:id,usage:{total_tokens:100}});
 const header=row(0,'session_meta',{id:'child',forked_from_id:'parent',parent_thread_id:'parent',cwd:'/child',
   source:{subagent:{thread_spawn:{parent_thread_id:'parent'}}},subagent_history_start_ordinal:3,timestamp:'2026-01-02T12:00:00Z'});
 await writeFile(file,header+row(1,'session_meta',{id:'parent',cwd:'/parent'})+receipt(2,'copy')+receipt(3,'new'));
 const first=await scan('full','2026-01-02',{includeEvents:true,save_checkpoints:true});
 expect(first.events).toMatchObject([{session:'child',cwd:'/child',tokens:{total_tokens:100}}]);
 await appendFile(file,receipt(4,'next'));
 const next=await scan('full','2026-01-02',{includeEvents:true,checkpoints:first.checkpoints});
 expect(next.events).toMatchObject([{session:'child',cwd:'/child',tokens:{total_tokens:100}}]);
});

it('keeps cache writes on request receipts without adding them to totals',async()=>{
  const usage={input_tokens:100,cached_input_tokens:80,cache_write_input_tokens:5,output_tokens:20,reasoning_output_tokens:4,total_tokens:120};
  await writeFile(file,meta+context+JSON.stringify({type:'token_usage_record',timestamp:'2026-01-02T12:00:00Z',
    payload:{response_id:'resp_shared',usage}})+'\n');
  const result=await scan('full','2026-01-02',{includeEvents:true});
  expect(result.events).toMatchObject([{tokens:usage}]);
  expect(result.rows).toMatchObject([{requests:1,tokens:{total_tokens:120}}]);
});

it('returns the same real incremental scan as a fresh parser after an append and a truncation',async()=>{
 const {localCommandInput,stopResidentScans}=await import('../src/services/agents/codex/account-transport.js');
 const day='2026-01-02';
 let checkpoints={};
 const compare=async()=>{
  const options={save_checkpoints:true,includeEvents:true,checkpoints};
  const body=JSON.stringify({home,mode:'daily',day,...options});
  const result=JSON.parse(await localCommandInput(USAGE_SCAN,body,{resident:'fixture'}));
  expect(result).toEqual(await scan('daily',day,options));
  checkpoints={...checkpoints,...result.checkpoints};
 };
 try{
  await writeFile(file,meta+context+record(day+'T12:00:00Z',10,10));
  await compare();
  await appendFile(file,record(day+'T12:01:00Z',30,20));
  await compare();
  await writeFile(file,meta+context);
  await compare();
 }finally{await stopResidentScans();}
});
it('takes the receipt turn before stale context, also without a context marker',async()=>{
 const primary=(id:string)=>JSON.stringify({timestamp:'2026-01-02T01:00:00Z',type:'token_usage_record',payload:{response_id:id,turn_id:id,usage:{input_tokens:10,output_tokens:0,total_tokens:10}}})+'\n';
 await writeFile(file,meta+primary('one')+JSON.stringify({type:'turn_context',payload:{turn_id:'old'}})+'\n'+primary('two'));
 const result=await scan('full','2026-01-02',{includeEvents:true});
 expect(result.events.map((e:any)=>e.turn)).toEqual(['one','two']);
});

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {engine} from '../src/services/agents/usage-native.js';
import {nativeScanner,USAGE_SCAN} from '../src/services/agents/codex/usage-scanner.js';
import {localCommandInput,stopResidentScans} from '../src/services/agents/codex/account-transport.js';
import {receiptPlan,receiptUsdEstimate} from '../src/services/agents/codex/usage-credits.js';
import {aggregateMetrics} from '../src/shared/account-metrics.js';

let root:string|undefined;
function directory(){return root=mkdtempSync(join(tmpdir(),'usage-native-'));}
afterEach(async()=>{await stopResidentScans();if(root)rmSync(root,{recursive:true,force:true});root=undefined;});

describe.skipIf(!engine&&!nativeScanner&&process.env.npm_lifecycle_event!=='test:usage-native')('Rust account engine',()=>{
 it('loads the scanner and native library as a pair',()=>{
  expect(nativeScanner).toBeTruthy();
  expect(typeof engine?.summarizePeriods).toBe('function');
 });

 it('matches legacy v8 identities across a warm append, rotation, deletion and replacement',async()=>{
  const home=directory(),dir=join(home,'sessions'),file=join(dir,'history.jsonl');
  mkdirSync(dir);
  const tokens={input_tokens:100,cached_input_tokens:10,output_tokens:15,total_tokens:115,reasoning_output_tokens:5};
  const line=(payload:object,type='event_msg')=>JSON.stringify({type,payload,timestamp:'2026-12-19T01:00:00.003Z'})+'\n';
  const receipt=line({type:'token_count',info:{total_token_usage:tokens,last_token_usage:tokens}});
  const header=line({id:'fixture',model:'gpt-6-astra',cwd:'/data/示例/😀'},'session_meta');
  const checkpoints={};
  const compare=async()=>{
    const body=JSON.stringify({home,mode:'daily',day:'2026-12-19',timezone:'Asia/Taipei',checkpoints,candidate_page:true,checkpoint_version:8,includeEvents:true});
    const reference=JSON.parse(execFileSync('python3',['-c',USAGE_SCAN],{input:body,encoding:'utf8'}));
    const result=JSON.parse(await localCommandInput(USAGE_SCAN,body,{resident:'native-test'}));
    expect(result).toEqual(reference);
    Object.assign(checkpoints,result.checkpoints);
  };
  writeFileSync(file,header+receipt);
  await compare();await compare();
  appendFileSync(file,line({usage:tokens,response_id:'新请求'},'token_usage_record'));
  await compare();
  const archive=join(home,'archived_sessions');
  mkdirSync(archive);renameSync(file,join(archive,'history.jsonl'));
  writeFileSync(file,header);await compare();
  rmSync(archive,{recursive:true});await compare();
  writeFileSync(file,header+receipt);await compare();
 });

 it('uses a single period denominator including unattributed, partially priced and missing data',()=>{
  const rows=[['d',[10,5]],['d',[30,null]],['empty',[0]],['unknown',[5]]];
  const output=JSON.parse(engine!.allocatePeriod(JSON.stringify({rows,samples:[['d',3],['d',6],['empty',0]]})));
  expect(output.rows).toEqual([[5,3,[2,1]],[5,6,[6,null]],[null,null,[null]],[null,null,[null]]]);
  expect(output.complete).toBe(true);
  const project={key:'app',project_name:'app',cwd:'/app'};
  const tokens={input_tokens:100,cached_input_tokens:15,output_tokens:12,reasoning_output_tokens:4,total_tokens:112};
  const model='gpt-6-astra',tier='priority';
  const facts=JSON.parse(engine!.summarizeReceipts(JSON.stringify({projects:[project],plans:[receiptPlan(model,tier,Date.now())],
   rows:[{...tokens,cwd:'/app',model,tier,_rate:0,_project:0,sender:null,allow_directory:0}]})));
  expect(facts[0].metrics.estimated_usd).toEqual(receiptUsdEstimate(model,tier,tokens)!.amount);
  const orders=JSON.parse(engine!.rankingOrders(JSON.stringify({account:'test',day:{date:'2026-12-19',observed:5},facts})));
  expect(Object.keys(orders)).toHaveLength(6);
  for(const view of Object.values(orders) as any[]){
    expect(view.partial).toBe(true);
    expect(view.rows[0]).toMatchObject({requests:1,actual_quota:5,children:[{requests:1,actual_quota:5,children:[{requests:1,actual_quota:5}]}]});
  }
 });

 it('matches complete Rust rankings after appends, delayed sender evidence, corrections and tariff changes',()=>{
  const projects=[{key:'a',project_name:'A',cwd:'/a',user:'alice'}];
  const model='gpt-6-astra',tier='priority';
  const plans=[receiptPlan(model,tier,Date.now())];
  const row=(i:number)=>({cwd:'/a',model,tier,_rate:0,_project:0,sender:i%3?'alice':null,allow_directory:1,
    input_tokens:i+32,cached_input_tokens:12,output_tokens:2,reasoning_output_tokens:i===49?null:1,total_tokens:i+34 as number|null});
  const rows=Array.from({length:48},(_,i)=>row(i));
  const compare=()=>{
   const batch=engine!.summarizeReceiptBatch!(JSON.stringify({projects,plans}),JSON.stringify(rows));
   expect(batch).toBe(engine!.summarizeReceipts(JSON.stringify({projects,plans,rows})));
  };
  compare();
  rows.push(row(48),row(49));compare();compare();
  rows[0].sender='bob';compare();
  rows[2].total_tokens=null;compare();
  projects[0].project_name='moved';compare();
  plans[0]=null;compare();
  rows.length=24;compare();
 });

 it('keeps the shared metric contract for API, missing tokens, reference prices and partial coverage',()=>{
  const breakdown={input:1,cache:0,output:2,reasoning:null};
  const a={estimated_usd:3,usd_breakdown:breakdown,actual_quota:1,usd_per_quota_point:3,tokens:{total_tokens:35,output_tokens:10},
    api_cost:{amount:3,coverage:{covered:1,total:2},breakdown},usd_references:[{reason:'spark' as const,model:'reference',amount:3,requests:1}]};
  const leaves=[a,{...a,tokens:{total_tokens:35,output_tokens:null}},{tokens:{total_tokens:2},estimated_usd:null}];
  const summary=JSON.parse(engine!.summarizePeriods(JSON.stringify([['2026-12-19',null,['k','app','/app'],leaves,true]]),false,5000));
  expect(summary.periods[0]).toEqual({date:'2026-12-19',project_count:1,...aggregateMetrics(leaves)});
 });

 it('appends changed snapshot blocks, bounds growth, checks corruption and repairs a torn tail',()=>{
  const path=join(directory(),'cache'),temp=path+'.tmp';
  const stable=Array.from({length:12000},(_,i)=>createHash('sha256').update(String(i)).digest('hex')).join('');
  const save=(n:number)=>engine!.writeSnapshot(path,temp,stable+String(n),1600000);
  const size=save(0);
  const next=save(1);
  expect(next).toBeGreaterThan(size);
  expect(next-size).toBeLessThan(size/3);
  expect(engine!.readSnapshot(path)).toEqual(stable+'1');
  appendFileSync(path,'torn');
  expect(()=>engine!.readSnapshot(path)).toThrow();
  for(let i=2;i<12;i++)save(i);
  expect(statSync(path).size).toBeLessThanOrEqual(1600000);
  expect(engine!.readSnapshot(path)).toEqual(stable+'11');
 });

 it('leaves a committed manifest readable when a staged file is missing',()=>{
  const home=directory(),file=engine!.stageCsv(home,'first.tmp','state-',null,'x\n"1"\n');
  engine!.commitCsv(home,[file],'second.tmp','first');
  expect(()=>engine!.commitCsv(home,['missing'],'third.tmp','second')).toThrow();
  expect(readFileSync(join(home,'manifest.json'),'utf8')).toBe('first');
  expect(engine!.readCsv(join(home,file))).toBe('[[1]]');
  appendFileSync(join(home,file),'torn');
  expect(()=>engine!.stageCsv(home,'append.tmp','state-',file,'new')).toThrow();
 });
});

import {execFile} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {CONTEXT_SCAN} from '../src/services/agents/codex/context-scanner.js';
let home:string,file:string;
const native='019ff001-1212-7212-8212-121212121211',parent='019ff001-1212-7212-8212-121212121212';
const line=(type:string,payload:unknown,ordinal?:number)=>JSON.stringify({type,payload,ordinal,timestamp:'2026-11-11T12:00:00Z'})+'\n';
const meta=(id=native,base?:unknown)=>line('session_meta',{id,base_instructions:{text:'base instructions'},...base?{history_base:base}:{}},0);
const message=(role:string,text:string,ordinal?:number)=>line('response_item',{type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]},ordinal);
const scan=(path=file,firstRequest=false)=>new Promise<any>((resolve,reject)=>{const child=execFile('python3',['-c',CONTEXT_SCAN],{maxBuffer:512*1024},(error,out)=>error?reject(error):resolve(JSON.parse(out)));child.stdin!.end(JSON.stringify({home,path,firstRequest}));});
beforeEach(async()=>{home=await mkdtemp(join(tmpdir(),'context-scan-'));await mkdir(join(home,'sessions'));file=join(home,'sessions',`rollout-${native}.jsonl`);});
afterEach(()=>rm(home,{recursive:true,force:true}));
it('classifies native response items once, maps tool results and returns counters without prompt bodies',async()=>{
 await writeFile(file,meta()+line('turn_context',{model:'fixture-model'})+message('user','private user prompt')+line('event_msg',{type:'user_message',message:'private user prompt'})+message('user','<octoally_shared_resources>\nprivate injection\n</octoally_shared_resources>')+message('assistant','private answer')+line('response_item',{type:'function_call',name:'read_file',call_id:'c',arguments:'private argument'})+line('response_item',{type:'function_call_output',call_id:'c',output:'private output'})+line('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:100,cached_input_tokens:80,total_tokens:110,output_tokens:10},model_context_window:1000}}));
 const result=await scan();expect(result).toMatchObject({source:'jsonl',exact:false,method:'characters_div_3',partial:false,model:'fixture-model',usage:{last:{total_tokens:110},window:1000}});
 expect(result.categories.find((c:any)=>c.id==='user').count).toBe(1);expect(result.categories.find((c:any)=>c.id==='injections').detail[0].name).toBe('共享资源');expect(result.categories.find((c:any)=>c.id==='results').detail[0].name).toBe('read_file');expect(result.categories.find((c:any)=>c.id==='tools').tokens).toBeNull();expect(JSON.stringify(result)).not.toContain('private');
});
it('replaces old message and tool counters at compaction instead of counting the whole historical session',async()=>{
 await writeFile(file,meta()+message('user','old message')+line('response_item',{type:'function_call_output',output:'old tool output'})+line('compacted',{replacement_history:[{type:'message',role:'user',content:[{type:'input_text',text:'new summary'}]}]})+message('assistant','new answer'));
 const result=await scan();expect(result.compactions).toBe(1);expect(result.categories.find((c:any)=>c.id==='user').tokens).toBe(Math.ceil('new summary'.length/3));expect(result.categories.find((c:any)=>c.id==='results')).toBeUndefined();expect(result.categories.find((c:any)=>c.id==='system').tokens).toBeGreaterThan(0);
});
it('follows paginated lineage prefixes without charging records after the inherited cutoff',async()=>{
 const base=meta(parent)+message('user','inherited',1),path=join(home,'sessions',`rollout-${parent}.jsonl`);await writeFile(path,base+message('user','not inherited',2));
 await writeFile(file,meta(native,{thread_id:parent,end_byte_offset:Buffer.byteLength(base),end_ordinal_exclusive:2})+message('assistant','child'));
 const result=await scan();expect(result.files_read).toBe(2);expect(result.categories.find((c:any)=>c.id==='user').count).toBe(1);expect(result.categories.find((c:any)=>c.id==='assistant').count).toBe(1);
});
it('marks incomplete records and legacy compaction as partial and rejects paths outside the account history',async()=>{
 await writeFile(file,meta()+line('compacted',{message:'short summary'})+'{"type":');const result=await scan();expect(result.partial).toBe(true);expect(result.warnings).toContain('compaction_partial');expect(result.warnings).toContain('incomplete');
 const outside=join(home,'auth.jsonl');await writeFile(outside,message('user','private'));await expect(scan(outside)).rejects.toThrow();
});

const receipt = (input_tokens:number) => line('event_msg', {
  type:'token_count', info:{last_token_usage:{input_tokens}},
});
it('attributes the first brief request before assistant calls and later receipts', async () => {
  const rules = '# AGENTS.md instructions for /project\n<INSTRUCTIONS>rules</INSTRUCTIONS>';
  const env = '<environment_context>local</environment_context>';
  const brief = '以下是上一会话的记录节选，可能不完整，仅供当前需求参考：\n<agentmanager_brief_context>\n'
    + JSON.stringify({version:1,turns:[],truncated:false,older_omitted:false,omitted_turns:0})
    + '\n</agentmanager_brief_context>\n\n当前需求：\n';
  await writeFile(file, meta()+line('event_msg',{type:'token_count',info:null})
    +message('user',rules+'\n'+env)+message('user',brief+'abc')
    +line('response_item',{type:'function_call',name:'tool',arguments:'private'})+receipt(400)
    +line('response_item',{type:'function_call_output',output:'private'})+message('user','later')+receipt(900));
  const first = await scan(file,true);
  expect(first.usage.last.input_tokens).toBe(400);
  expect(first.categories.map((c:any)=>c.id)).toEqual(['system','tools','injections','user','summary']);
  expect(first.categories.find((c:any)=>c.id==='user')).toMatchObject({tokens:1,count:1});
  expect(first.categories.find((c:any)=>c.id==='injections').count).toBe(2);
  expect(first.unattributed_tokens).toBe(400-first.categories.reduce((n:number,c:any)=>n+c.tokens,0));
  const latest = await scan();
  expect(latest.usage.last.input_tokens).toBe(900);
  expect(latest.categories.find((c:any)=>c.id==='injections').count).toBe(2);
  expect(latest.categories.find((c:any)=>c.id==='results').count).toBe(1);
});
it('refuses to substitute a later request when the first receipt is missing', async () => {
  await writeFile(file,meta()+message('user','first')+message('assistant','answer')+message('user','later')+receipt(900));
  await expect(scan(file,true)).rejects.toThrow('FIRST_REQUEST_UNAVAILABLE');
});

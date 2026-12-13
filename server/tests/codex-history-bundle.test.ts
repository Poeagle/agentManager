import {spawnSync} from 'child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,readdirSync,statSync} from 'fs';
import {join} from 'path';
import {tmpdir} from 'os';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {EXPORT_HISTORY_BUNDLE,IMPORT_HISTORY_BUNDLE,FLATTEN_HISTORY,NORMALIZE_TRANSFER_HISTORY,needsXinduHistoryFilter} from '../src/services/agents/codex/history-bundle.js';
let dir:string,home:string,root:string,parent:string,prefix:string;
const a='019ff001-1111-7111-8111-111111111111',b='019ff001-2222-7222-8222-222222222222';
const line=(ordinal:number,type:string,payload:any)=>JSON.stringify({ordinal,type,payload})+'\n';
function run(code:string,options:unknown,input?:Buffer){return spawnSync('python3',['-c','import json\noptions=json.loads('+JSON.stringify(JSON.stringify(options))+')\n'+code],{input,maxBuffer:8*1024*1024});}
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'codex-portable-history-'));home=join(dir,'home');mkdirSync(join(home,'sessions'),{recursive:true});parent=join(home,'sessions','rollout-parent-'+a+'.jsonl');root=join(home,'sessions','rollout-child-'+b+'.jsonl');prefix=line(0,'session_meta',{id:a,session_id:a,history_mode:'paginated'})+line(1,'event_msg',{type:'user_message',message:'KEEP CONTEXT'})+line(2,'response_item',{type:'function_call_output',output:'KEEP TOOL RESULT'});writeFileSync(parent,prefix+line(3,'event_msg',{type:'user_message',message:'DO NOT COPY FUTURE BRANCH'}));writeFileSync(root,line(3,'session_meta',{id:b,session_id:a,history_mode:'paginated',history_base:{thread_id:a,end_ordinal_exclusive:3,end_byte_offset:Buffer.byteLength(prefix)}})+line(4,'event_msg',{type:'agent_message',message:'KEEP CHILD'}));});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));
describe('portable paginated native history',()=>{
 it.each([true,false])('handles reasoning_text in both replay and compacted history for xindu=%s',xindu=>{
  const reasoning={type:'reasoning',summary:[],content:[{type:'reasoning_text',text:'private reasoning'}],encrypted_content:'opaque'};
  const summary={type:'reasoning',summary:[{type:'summary_text',text:'summary'}]};
  const message={type:'message',role:'assistant',content:[{type:'output_text',text:'reasoning_text'}]};
  const call={type:'function_call',call_id:'tool',name:'inspect',arguments:'{}'};
  const output={type:'function_call_output',call_id:'tool',output:'result'};
  const items=[reasoning,call,output,reasoning,summary,message];
  const expected=xindu?[call,output,summary,message]:items;
  const original=line(0,'session_meta',{id:b,history_mode:'paginated'})+
   items.map((item,index)=>line(index+1,'response_item',item)).join('')+
   line(items.length+1,'compacted',{replacement_history:items});
  writeFileSync(root,original);
  const endpoint=xindu?'https://xindu.xyz/v1':'https://another.invalid/v1';
  const result=run(NORMALIZE_TRANSFER_HISTORY,{home,path:root,filter_xindu:needsXinduHistoryFilter(endpoint)});
  expect(result.status,result.stderr.toString()).toBe(0);
  const target=join(dir,'normalized');
  expect(run(IMPORT_HISTORY_BUNDLE,{directory:target},result.stdout).status).toBe(0);
  const manifest=JSON.parse(readFileSync(join(target,'manifest.json'),'utf8'));
  const records=readFileSync(join(target,manifest.root),'utf8').trim().split('\n').map(row=>JSON.parse(row));
  expect(records.slice(1,-1).map(record=>record.payload)).toEqual(expected);
  expect(records.at(-1).payload.replacement_history).toEqual(expected);
  expect(records.map(record=>record.ordinal)).toEqual(records.map((_,index)=>index));
  expect(readFileSync(root,'utf8')).toBe(original);
 });
 it('projects inherited turns in causal order without later sibling records or source mutation',()=>{const original=readFileSync(root);const result=run(FLATTEN_HISTORY,{home,path:root});expect(result.status).toBe(0);expect(result.stdout.toString()).toBe(prefix+original.toString());expect(result.stdout.toString()).not.toContain('DO NOT COPY');expect(readFileSync(root)).toEqual(original);});
 it('preserves complete ancestor prefixes and tools without copying later branch records or colliding with target IDs',()=>{
  const before=readFileSync(root);const result=run(EXPORT_HISTORY_BUNDLE,{home,path:root});expect(result.stderr.toString()).toBe('');expect(result.status).toBe(0);
  const target=join(dir,'target');const imported=run(IMPORT_HISTORY_BUNDLE,{directory:target},result.stdout);expect(imported.stderr.toString()).toBe('');expect(imported.status).toBe(0);
  const manifest=JSON.parse(readFileSync(join(target,'manifest.json'),'utf8'));expect(manifest.ids).toHaveLength(2);expect(manifest.ids).not.toContain(a);expect(manifest.ids).not.toContain(b);
  const child=readFileSync(join(target,manifest.root),'utf8'),meta=JSON.parse(child.split('\n')[0]);const ancestor=readdirSync(target).find(n=>n.endsWith(meta.payload.history_base.thread_id+'.jsonl'))!;const data=readFileSync(join(target,ancestor),'utf8');expect(data).toContain('KEEP TOOL RESULT');expect(data).not.toContain('DO NOT COPY');expect(meta.payload.history_base.end_byte_offset).toBe(Buffer.byteLength(data));expect(child).toContain('KEEP CHILD');expect(statSync(join(target,manifest.root)).mode&0o777).toBe(0o600);expect(readFileSync(root)).toEqual(before);
 });
 it('rejects a missing ancestor before producing a usable import',()=>{rmSync(parent);const result=run(EXPORT_HISTORY_BUNDLE,{home,path:root});expect(result.status).not.toBe(0);expect(result.stderr.toString()).toContain('missing history ancestor');});
 it('rejects a corrupt prefix ordinal instead of losing native context',()=>{const meta=JSON.parse(readFileSync(root,'utf8').split('\n')[0]);meta.payload.history_base.end_ordinal_exclusive=9;writeFileSync(root,JSON.stringify(meta)+'\n');const result=run(EXPORT_HISTORY_BUNDLE,{home,path:root});expect(result.status).not.toBe(0);expect(result.stderr.toString()).toContain('ordinal mismatch');});
 it('rejects a source outside the selected account history roots',()=>{const result=run(EXPORT_HISTORY_BUNDLE,{home:join(dir,'other'),path:root});expect(result.status).not.toBe(0);expect(result.stderr.toString()).toContain('outside account');});
 it('normalizes a multi-level history without losing messages or tool results, and removes only declared incompatible metadata',()=>{
  const header=line(0,'session_meta',{id:a,session_id:a,model_provider:'openai',history_mode:'paginated'});
  const first=header+line(1,'response_item',{type:'additional_tools',tools:[{name:'old-tool'}]})+line(2,'event_msg',{type:'user_message',message:'KEEP CONTEXT'})+line(3,'response_item',{type:'function_call_output',output:'KEEP TOOL RESULT'});
  writeFileSync(parent,first+line(4,'event_msg',{type:'user_message',message:'DO NOT COPY'}));writeFileSync(root,line(4,'session_meta',{id:b,session_id:b,model_provider:'api',history_mode:'paginated',history_base:{thread_id:a,end_ordinal_exclusive:4,end_byte_offset:Buffer.byteLength(first)}})+line(5,'event_msg',{type:'agent_message',message:'KEEP CHILD'}));
  const before=readFileSync(root),result=run(NORMALIZE_TRANSFER_HISTORY,{home,path:root,filter_xindu:true});expect(result.status).toBe(0);const target=join(dir,'normalized');expect(run(IMPORT_HISTORY_BUNDLE,{directory:target},result.stdout).status).toBe(0);
  const manifest=JSON.parse(readFileSync(join(target,'manifest.json'),'utf8')),records=readFileSync(join(target,manifest.root),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  expect(manifest.ids).toHaveLength(1);expect(records.map(r=>r.ordinal)).toEqual([0,1,2,3]);expect(records[0].payload.history_base).toBeUndefined();expect(JSON.stringify(records)).toContain('KEEP CONTEXT');expect(JSON.stringify(records)).toContain('KEEP TOOL RESULT');expect(JSON.stringify(records)).toContain('KEEP CHILD');expect(JSON.stringify(records)).not.toContain('DO NOT COPY');expect(JSON.stringify(records)).not.toContain('additional_tools');expect(readFileSync(root)).toEqual(before);
  const compatible=run(NORMALIZE_TRANSFER_HISTORY,{home,path:root,filter_xindu:false}),other=join(dir,'compatible');expect(run(IMPORT_HISTORY_BUNDLE,{directory:other},compatible.stdout).status).toBe(0);const index=JSON.parse(readFileSync(join(other,'manifest.json'),'utf8'));expect(readFileSync(join(other,index.root),'utf8')).toContain('additional_tools');
  expect(needsXinduHistoryFilter('https://xindu.xyz/v1')).toBe(true);expect(needsXinduHistoryFilter('https://another.invalid/v1')).toBe(false);
 });
});

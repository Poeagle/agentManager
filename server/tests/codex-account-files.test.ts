import {open,mkdir,writeFile,readFile,stat,access,symlink,truncate} from 'fs/promises';
import {join} from 'path';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
const fixture=vi.hoisted(()=>({home:'',path:'',native:false,error:null as Error|null,command:vi.fn()}));
vi.mock('../src/services/agents/codex/engine-context.js',()=>({engineForThread:vi.fn(async()=>fixture.native?{socket:'/fixture/socket'}:{environmentId:'account:fixture',accountHome:fixture.home,socket:'/fixture/socket'}),runInCodexEngine:(_engine:unknown,action:()=>unknown)=>action()}));
vi.mock(import('../src/services/agents/codex/environments.js'),async importOriginal=>({...await importOriginal(),environmentConnection:(e:any)=>e.connection,getCodexEnvironment:(id:string)=>id==='native'?{id,kind:'native'}:{id,kind:'account',connection:{username:'fixture',port:22,identityFile:'',codexCommand:'codex',codexHome:fixture.home}}}));
vi.mock('../src/services/agents/codex/stream.js',()=>({CodexRpcError:class extends Error{nativeMessage:string;constructor(message:string){super(message);this.nativeMessage=message;}},withCodexConnection:async(action:any)=>action(async()=>{if(fixture.error)throw fixture.error;return {thread:{path:fixture.path}};})}));
vi.mock('../src/services/agents/codex/account-transport.js',()=>({accountCommand:fixture.command,sshArguments:vi.fn()}));
import {getDb} from '../src/db/index.js';
import {currentAccountRollout,forgetEnvironmentRollout,environmentRollout,stageEnvironmentHistory,publishHistoryMirror} from '../src/services/agents/codex/account-files.js';
let db:ReturnType<typeof createTestDatabase>;
const native='019ff001-9999-7999-8999-999999999999',context={nativeId:native,session:{agent_environment_id:'account:fixture'}};
beforeEach(async()=>{vi.clearAllMocks();fixture.native=false;fixture.error=null;db=createTestDatabase();fixture.home=join(db.dir,'home');vi.stubEnv('CODEX_HOME',fixture.home);await mkdir(join(fixture.home,'sessions'),{recursive:true});fixture.path=join(fixture.home,'sessions','rollout-'+native+'.jsonl');await writeFile(fixture.path,'FULL NATIVE HISTORY\n');fixture.command.mockRejectedValue(Error('history_access: history outside target sessions'));});
afterEach(()=>{vi.unstubAllEnvs();db.cleanup();});
describe('account history file boundaries',()=>{
 it('reads only the header block of large local rollouts and handles metadata spanning blocks',async()=>{
  const file=await open(fixture.path,'r');
  const spy=vi.spyOn(Object.getPrototypeOf(file),'read');
  try{
   await writeFile(fixture.path,'{"payload":{}}\n'+'x'.repeat(2*1024*1024));
   expect(await environmentRollout(context)).toBe(fixture.path);
   const bytes=spy.mock.calls.reduce((n,call)=>n+Number(call[2]),0);
   expect(bytes).toBeGreaterThan(0);
   expect(bytes).toBeLessThanOrEqual(16384);
   spy.mockClear();
   await writeFile(fixture.path,JSON.stringify({payload:{prefix:'x'.repeat(50000)}})+'\n');
   expect(await environmentRollout(context)).toBe(fixture.path);
   expect(spy.mock.calls.length).toBeGreaterThan(1);
  }finally{spy.mockRestore();await file.close();}
 });
 it('remembers a directly accessible account rollout for status checks only while the same account is enabled and bound',async()=>{
  getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind) VALUES ('account:fixture','codex','Account','account')").run();
  expect(await environmentRollout(context)).toBe(fixture.path);
  const hint=()=>currentAccountRollout('account:fixture',native);
  const prepares=vi.spyOn(getDb(),"prepare");
  for(let i=0;i<40;i++)expect(hint()).toBe(fixture.path);
  expect(prepares.mock.calls.filter(([sql])=>String(sql).includes("FROM agent_environments")).length).toBeLessThanOrEqual(1);
  prepares.mockRestore();
  expect(hint()).toBe(fixture.path);
  expect(currentAccountRollout('account:other',native)).toBeUndefined();
  getDb().prepare("UPDATE agent_environments SET enabled=0 WHERE id='account:fixture'").run();
  expect(hint()).toBeUndefined();
  getDb().prepare("UPDATE agent_environments SET enabled=1,config=? WHERE id='account:fixture'").run('{"codexHome":"/fixture/moved"}');
  expect(hint()).toBeUndefined();
  await forgetEnvironmentRollout('account:fixture',native);
  await expect(access(fixture.path)).resolves.toBeUndefined();
 });
 it('filters incompatible reasoning only in the legacy copy',async()=>{
  const reasoning={type:'response_item',payload:{type:'reasoning',content:[{type:'reasoning_text',text:'private'}]}};
  const reply={type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}};
  const original=[reasoning,reply].map(item=>JSON.stringify(item)+'\n').join('');
  await writeFile(fixture.path,original);
  const staged=await stageEnvironmentHistory('native',fixture.path,['reasoning_text']);
  try{
   expect((await readFile(staged.path,'utf8')).trim().split('\n').map(row=>JSON.parse(row))).toEqual([reply]);
   expect(await readFile(fixture.path,'utf8')).toBe(original);
  }finally{await staged.cleanup();}
  await expect(access(staged.path)).rejects.toThrow();
 });
 it('preserves the mirror generation for appended turns so loaded older pages remain visible',async()=>{const before=await stat(fixture.path);const temporary=fixture.path+'.new';await writeFile(temporary,'FULL NATIVE HISTORY\nNEW TURN\n');await publishHistoryMirror(temporary,fixture.path);expect((await stat(fixture.path)).ino).toBe(before.ino);expect(await readFile(fixture.path,'utf8')).toBe('FULL NATIVE HISTORY\nNEW TURN\n');await expect(access(temporary)).rejects.toThrow();});
 it('changes the mirror generation for an actual transcript rewrite so removed content is not retained',async()=>{const before=await stat(fixture.path);const temporary=fixture.path+'.new';await writeFile(temporary,'REWRITTEN HISTORY\n');await publishHistoryMirror(temporary,fixture.path);expect((await stat(fixture.path)).ino).not.toBe(before.ino);expect(await readFile(fixture.path,'utf8')).toBe('REWRITTEN HISTORY\n');});
 it('returns no history for an unloaded account thread without hiding other RPC failures',async()=>{
  const {CodexRpcError}=await import('../src/services/agents/codex/stream.js');
  fixture.command.mockResolvedValueOnce('null');
  fixture.error=new CodexRpcError(`thread not loaded: ${native}`);expect(await environmentRollout(context)).toBeNull();
  fixture.error=new CodexRpcError('account access denied');await expect(environmentRollout(context)).rejects.toThrow('account access denied');
 });
 it('reads the authorized archived rollout of an unloaded account thread',async()=>{
  const {CodexRpcError}=await import('../src/services/agents/codex/stream.js');
  await mkdir(join(fixture.home,'archived_sessions'));
  const archive=join(fixture.home,'archived_sessions','rollout-'+native+'.jsonl');
  await writeFile(archive,'ARCHIVED HISTORY\n');
  fixture.error=new CodexRpcError(`thread not loaded: ${native}`);
  fixture.command.mockResolvedValueOnce(JSON.stringify(archive));
  expect(await environmentRollout(context)).toBe(archive);
 });
 it('reads an explicitly bound rollout inside the account sessions root without broadening permissions',async()=>{expect(await environmentRollout(context)).toBe(fixture.path);expect(fixture.command).not.toHaveBeenCalled();});
 it('expands native paginated fork ancestry into the same public history',async()=>{
  fixture.native=true;const parent='019ff001-1111-7111-8111-111111111111';
  const line=(ordinal:number,type:string,payload:unknown)=>JSON.stringify({ordinal,type,payload})+'\n';
  const prefix=line(0,'session_meta',{id:parent})+line(1,'event_msg',{type:'user_message',message:'earlier message'});
  await writeFile(join(fixture.home,'sessions',`rollout-${parent}.jsonl`),prefix+line(2,'event_msg',{type:'user_message',message:'other branch'}));
  const child=line(2,'session_meta',{id:native,history_base:{thread_id:parent,end_byte_offset:Buffer.byteLength(prefix),end_ordinal_exclusive:2}})+line(3,'event_msg',{type:'agent_message',message:'continued answer'});
  await writeFile(fixture.path,child);
  const path=await environmentRollout({nativeId:native,session:{agent_environment_id:'native'}});
  expect(path).not.toBe(fixture.path);expect(await readFile(path!,'utf8')).toBe(prefix+child);
 });
 it('rejects a readable rollout outside the account directory',async()=>{fixture.path=join(db.dir,'other-account-'+native+'.jsonl');await writeFile(fixture.path,'PRIVATE OTHER ACCOUNT');await expect(environmentRollout(context)).rejects.toThrow('history_access');expect(fixture.command).toHaveBeenCalledOnce();});
 it('rejects a sessions symlink that resolves to another directory',async()=>{const outside=join(db.dir,'outside-'+native+'.jsonl');await writeFile(outside,'PRIVATE');fixture.path=join(fixture.home,'sessions','link-'+native+'.jsonl');await symlink(outside,fixture.path);await expect(environmentRollout(context)).rejects.toThrow('history_access');});
 it('never treats credentials as a conversation rollout',async()=>{fixture.path=join(fixture.home,'auth.json');expect(await environmentRollout(context)).toBeNull();expect(fixture.command).not.toHaveBeenCalled();});
 it('stages an independent owner-only copy and removes only the staging file',async()=>{const source=fixture.path;const staged=await stageEnvironmentHistory('native',source);expect(await readFile(staged.path,'utf8')).toBe('FULL NATIVE HISTORY\n');expect((await stat(staged.path)).mode&0o777).toBe(0o600);await staged.cleanup();await expect(access(staged.path)).rejects.toThrow();expect(await readFile(source,'utf8')).toBe('FULL NATIVE HISTORY\n');});
 it('rejects oversized history before making a staging copy',async()=>{await truncate(fixture.path,1024*1024*1024+1);await expect(stageEnvironmentHistory('native',fixture.path)).rejects.toThrow('1 GiB');});
});

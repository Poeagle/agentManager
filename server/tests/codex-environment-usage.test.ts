import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {getDb} from '../src/db/index.js';
import {createTestDatabase} from './helpers/database.js';
const state=vi.hoisted(()=>({pending:0,peak:0,busy:new Set<string>(),failed:new Set<string>(),kill:vi.fn()}));
vi.mock('../src/services/session-manager.js',()=>({killSession:state.kill,waitForStoppedSessionLifecycle:vi.fn(),isSessionActive:vi.fn(()=>false)}));
vi.mock(import('../src/services/agents/codex/environments.js'),async importOriginal=>({...await importOriginal(),engineForEnvironment:vi.fn(async()=>({socket:'/fixture'}))}));
vi.mock('../src/services/agents/codex/engine-context.js',()=>({runInCodexEngine:(_engine:unknown,action:()=>unknown)=>action()}));
vi.mock('../src/services/agents/codex/stream.js',()=>({withCodexConnection:async(action:any)=>action(async(_method:string,p:any)=>{
 state.peak=Math.max(state.peak,++state.pending);
 await Promise.resolve();state.pending--;
 if(state.failed.has(p.threadId))throw Error('Unavailable');
 return {thread:{id:p.threadId,model:'fixture-model',status:{type:state.busy.has(p.threadId)?'active':'idle'}}};
})}));
import {environmentTabs,environmentUsage,assertEnvironmentIdle,assertEnvironmentUnused,closeEnvironmentTabs} from '../src/services/agents/codex/environment-usage.js';
let db:ReturnType<typeof createTestDatabase>;
const one='019ff001-1111-7111-8111-111111111111',two='019ff001-2222-7222-8222-222222222222';
beforeEach(()=>{db=createTestDatabase();state.busy.clear();state.failed.clear();vi.clearAllMocks();getDb().prepare("INSERT INTO projects(id,name,path) VALUES('p','Project','/fixture/project')").run();for(const user of ['one','two'])getDb().prepare("INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,'member')").run(user,user,'fixture-not-used');for(const [id,user,native,status] of [['s1','one',one,'running'],['s2','two',two,'cancelled']]){getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,agent_id,native_session_id,agent_environment_id,created_by_user_id) VALUES(?,'p',?,?, 'codex','codex',?,'account:shared',?)").run(id,'task '+id,status,native,user);getDb().prepare('INSERT INTO user_ui_state(user_id,key,value) VALUES(?,?,?)').run(user,'project:p',JSON.stringify({terminalInstances:[{id,label:'Tab '+id}],activeTerminalId:id}));}
 state.kill.mockImplementation(async(id:string)=>{if(state.failed.has(id))throw Error('stop failed');getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);return true;});});
afterEach(()=>db.cleanup());
describe('all-user provider occupancy and bulk close',()=>{
 it('bounds concurrent status reads and preserves unknown results when one thread fails',async()=>{
  const insert=getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,agent_id,native_session_id,agent_environment_id,created_by_user_id) VALUES(?,'p','agent','running','codex','codex',?,'account:shared','one')");
  for(let n=0;n<17;n++)insert.run('extra-'+n,'native-'+n);
  state.peak=0;state.failed.add(two);
  const result=await environmentUsage('account:shared');
  expect(state.peak).toBeGreaterThan(1);
  expect(state.peak).toBeLessThanOrEqual(8);
  expect(result.verified).toBe(false);
  expect(result.tabs.filter(t=>t.busy===null).map(t=>t.native_id)).toEqual([two]);
  await expect(assertEnvironmentIdle('account:shared')).rejects.toThrow('无法确认');
 });
 it('includes idle and ended-but-open agents across all users and blocks deletion',()=>{expect(environmentTabs('account:shared').map(t=>t.id)).toEqual(['s1','s2']);expect(()=>assertEnvironmentUnused('account:shared')).toThrow('2 个 agent');});
 it('permits changes while every occupying agent is idle but rejects a running model task',async()=>{await expect(assertEnvironmentIdle('account:shared')).resolves.toBeUndefined();state.busy.add(two);await expect(assertEnvironmentIdle('account:shared')).rejects.toThrow('正在执行');const usage=await environmentUsage('account:shared');expect(usage.busy).toBe(true);expect(usage.tabs[1]).toMatchObject({busy:true,model:'fixture-model'});});
 it('closes selected tabs across users while preserving all conversation rows',async()=>{expect(await closeEnvironmentTabs('account:shared',['s1','s2'])).toEqual([{id:'s1',ok:true},{id:'s2',ok:true}]);expect(environmentTabs('account:shared')).toEqual([]);expect(getDb().prepare('SELECT count(*) n FROM sessions').get()).toEqual({n:2});expect(()=>assertEnvironmentUnused('account:shared')).not.toThrow();});
 it('queues deletion only for the requesting owner when explicitly confirmed',async()=>{
  getDb().prepare("UPDATE users SET role='admin' WHERE id='one'").run();
  const result=await closeEnvironmentTabs('account:shared',['s1','s2'],'one');
  expect(result).toEqual([{id:'s1',ok:true,deletion:'pending'},{id:'s2',ok:true}]);
  expect(getDb().prepare('SELECT session_id,state FROM session_record_deletions').all()).toEqual([{session_id:'s1',state:'pending'}]);
  expect(environmentTabs('account:shared')).toEqual([]);
  expect(()=>assertEnvironmentUnused('account:shared')).toThrow('清理');
  getDb().prepare("UPDATE session_record_deletions SET state='failed' WHERE session_id='s1'").run();
  expect(()=>assertEnvironmentUnused('account:shared')).toThrow('重试');
 });
 it('closes one selected tab and still blocks Provider deletion while another user retains a tab',async()=>{expect(await closeEnvironmentTabs('account:shared',['s1'])).toEqual([{id:'s1',ok:true}]);expect(environmentTabs('account:shared').map(t=>t.id)).toEqual(['s2']);expect(()=>assertEnvironmentUnused('account:shared')).toThrow('1 个 agent');expect(state.kill).not.toHaveBeenCalledWith('s2');});
 it('leaves a scheduled agent open while closing other selected agents', async () => {
  getDb().prepare(`INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,
    target_type,target_session_id) VALUES('fixture','one','p','Fixture','Fixture','daily','09:00','existing','s1')`).run();
  expect(await closeEnvironmentTabs('account:shared',['s1','s2'])).toEqual([
    {id:'s1',ok:false,error:expect.stringContaining('停用')},{id:'s2',ok:true},
  ]);
  expect(state.kill).not.toHaveBeenCalledWith('s1');
  expect(environmentTabs('account:shared').map(tab => tab.id)).toEqual(['s1']);
 });
 it('keeps failed tabs and reports partial success without closing an unrelated provider',async()=>{state.failed.add('s2');const result=await closeEnvironmentTabs('account:shared',['s1','s2']);expect(result[0].ok).toBe(true);expect(result[1]).toMatchObject({id:'s2',ok:false});expect(environmentTabs('account:shared').map(t=>t.id)).toEqual(['s2']);await expect(closeEnvironmentTabs('account:other',['s2'])).rejects.toThrow('不属于');});
});

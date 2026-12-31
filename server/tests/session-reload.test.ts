vi.mock('../src/services/agents/codex/controls.js',()=>({readModelPreference:vi.fn(()=>null),prepareCodexModelRecovery:vi.fn().mockResolvedValue(undefined)}));
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
vi.mock('../src/services/agents/codex/version.js',()=>({prepareCodexReload:vi.fn().mockResolvedValue('0.166.0')}));
vi.mock('../src/services/agents/codex/runtime.js',()=>({readCodexRuntime:vi.fn().mockResolvedValue({state:'idle'})}));
vi.mock('child_process',async original=>{
 const actual=await original<typeof import('child_process')>(),{EventEmitter}=await import('events');let serial=0;
 return {...actual,fork:vi.fn(()=>{const worker:any=new EventEmitter();worker.connected=true;worker.exitCode=null;worker.signalCode=null;worker.kill=vi.fn(()=>{worker.connected=false;worker.exitCode=0;queueMicrotask(()=>worker.emit('exit',0));});worker.send=vi.fn((message:any)=>{if(message.type==='spawn')queueMicrotask(()=>worker.emit('message',{type:'ready',pid:90000000+(serial++)}));if(message.type==='kill')worker.kill();});queueMicrotask(()=>worker.emit('message',{type:'worker-ready'}));return worker;})};
});
import {fork} from 'child_process';
import {getDb} from '../src/db/index.js';
import {config} from '../src/config.js';
import {createTestDatabase} from './helpers/database.js';
import { initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import { stopUsageJobs } from '../src/services/agents/codex/usage-collection-jobs.js';
import {reloadAgentSessionById,getSession,killSession,purgeSessionRecord} from '../src/services/session-manager.js';
import {ensureCodexConversationStreaming} from '../src/services/agents/codex/upgrade.js';
import {prepareCodexReload} from '../src/services/agents/codex/version.js';
import {readCodexRuntime} from '../src/services/agents/codex/runtime.js';
import * as stream from '../src/services/agents/codex/stream.js';
let cleanup:()=>void;
const saved={useTmux:config.useTmux,useDtach:config.useDtach},native='019ff001-3434-7434-8434-343434343434';
beforeEach(()=>{vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});vi.clearAllMocks();vi.spyOn(stream,'interruptStreamingCodexThread').mockResolvedValue();vi.mocked(readCodexRuntime).mockResolvedValue({state:'idle'} as any);vi.mocked(prepareCodexReload).mockResolvedValue('0.166.0');const db=createTestDatabase();cleanup=db.cleanup;vi.stubEnv('CODEX_HOME',db.dir);config.useTmux=false;config.useDtach=false;vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/fixture.sock');vi.stubEnv('AGENTMANAGER_CODEX_PROVIDER_ENGINES','');getDb().prepare("INSERT INTO projects(id,name,path) VALUES('reload-project','Reload',?)").run(db.dir);getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id) VALUES('reload-test','reload-project','Do not submit this old task','running','session','codex',?)").run(native);getDb().prepare("INSERT INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) VALUES('reload-test','attachment','k','text','[]')").run();initAccountUsage();});
afterEach(async()=>{await stopUsageJobs();await killSession('reload-test');vi.restoreAllMocks();vi.clearAllTimers();vi.useRealTimers();vi.unstubAllEnvs();Object.assign(config,saved);cleanup();});
describe('explicit agent reload',()=>{
 it('leaves a busy legacy engine untouched when an automatic streaming upgrade is requested',async()=>{
  vi.mocked(readCodexRuntime).mockResolvedValue({state:'running'} as any);
  expect(await reloadAgentSessionById('reload-test',{idleOnly:true})).toMatchObject({ok:false});expect(fork).not.toHaveBeenCalled();expect(getSession('reload-test')?.status).toBe('running');
 });
 it('rechecks native state after preflight so newly started work is not stopped',async()=>{
  vi.mocked(prepareCodexReload).mockImplementationOnce(async()=>{vi.mocked(readCodexRuntime).mockResolvedValue({state:'running'} as any);return '0.166.0';});
  expect((await reloadAgentSessionById('reload-test',{idleOnly:true})).ok).toBe(false);expect(fork).not.toHaveBeenCalled();
 });
 it('upgrades an idle legacy wrapper onto the exact native thread without starting a model turn',async()=>{
  vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/tmp/streaming-upgrade-test.sock');const methods:string[]=[];
  const interrupt=vi.spyOn(stream,'interruptStreamingCodexThread').mockResolvedValue();const rpc=vi.spyOn(stream,'withCodexConnection').mockImplementation(async action=>action(async(method)=>{methods.push(method);return {thread:{status:{type:'notLoaded'}}};},{userAgent:'codex/0.166.0'}));
  try{expect(await ensureCodexConversationStreaming('reload-test')).toBe(true);expect(getSession('reload-test')?.codex_session_id).toBe(native);expect(methods).toEqual(['thread/read','thread/resume']);expect(fork).not.toHaveBeenCalled();expect(getSession('reload-test')?.agent?.sessionHost).toBe('managed');}finally{await killSession('reload-test');vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/fixture.sock');rpc.mockRestore();}
 });
 it('reconnects the managed host on the same native thread and preserves its record and attachments',async()=>{
  expect(await reloadAgentSessionById('reload-test')).toMatchObject({ok:true,client_version:'0.166.0'});expect(getSession('reload-test')).toMatchObject({id:'reload-test',codex_session_id:native,status:'running'});expect(getDb().prepare("SELECT count(*) n FROM conversation_attachments WHERE session_id='reload-test'").get()).toEqual({n:1});expect(fork).not.toHaveBeenCalled();
 });
 it('shares duplicate reload requests and does not fork duplicate clients',async()=>{
  const [a,b]=await Promise.all([reloadAgentSessionById('reload-test'),reloadAgentSessionById('reload-test')]);expect(a).toEqual(b);expect(a.ok).toBe(true);expect(fork).not.toHaveBeenCalled();
 });
 it('preserves the running session when installed and engine versions cannot be matched',async()=>{
  vi.mocked(prepareCodexReload).mockRejectedValueOnce(new Error('请先升级共享服务'));expect(await reloadAgentSessionById('reload-test')).toMatchObject({ok:false,error:'请先升级共享服务'});expect(getSession('reload-test')?.status).toBe('running');expect(fork).not.toHaveBeenCalled();
 });
 it('cancels a reload if the user closes it while the version check is in flight',async()=>{
  let release!:(version:string)=>void,entered!:()=>void;const ready=new Promise<void>(resolve=>entered=resolve);vi.mocked(prepareCodexReload).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;entered();}));const reload=reloadAgentSessionById('reload-test');await ready;await killSession('reload-test');expect((await purgeSessionRecord('reload-test')).ok).toBe(false);release('0.166.0');expect((await reload).ok).toBe(false);expect(fork).not.toHaveBeenCalled();expect(getSession('reload-test')?.status).toBe('cancelled');expect((await purgeSessionRecord('reload-test')).ok).toBe(true);
 });
});

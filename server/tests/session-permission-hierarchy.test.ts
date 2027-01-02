import Fastify,{type FastifyInstance} from 'fastify';
import {randomBytes} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createSession,createUser,hashApiKey,setProjectToolAccess,watchSessionAccess} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {sessionRoutes} from '../src/routes/sessions.js';
import * as sessionManager from '../src/services/session-manager.js';
import {setRoleGrants} from '../src/services/rbac.js';
import {agentDocsLaunch,authenticatedPlatformTab} from '../src/services/agent-docs.js';
import {claimPrivateKnowledgeTab} from '../src/services/shared-knowledge.js';

describe('session permission hierarchy',()=>{
 let db:ReturnType<typeof createTestDatabase>,app:FastifyInstance;
 let owner:ReturnType<typeof createUser>,member:ReturnType<typeof createUser>,admin:ReturnType<typeof createUser>;
 let cookies:Record<string,string>;
 beforeEach(async()=>{
  db=createTestDatabase();
  owner=createUser({username:'owner',password:'password1'});
  member=createUser({username:'member',password:'password1'});
  admin=createUser({username:'admin',password:'password1',role:'admin'});
  cookies=Object.fromEntries([['owner',owner],['member',member],['admin',admin]].map(([name,user])=>[name,'agentmanager_session='+createSession(user.id)]));
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('project','Project','/tmp/permission-project',?)").run(owner.id);
  for(const user of [owner,member])setProjectToolAccess({projectId:'project',userId:user.id,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:admin.id});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,agent_environment_id) VALUES('tab','project','Private task','failed','session','codex',?,'native')").run(owner.id);
  app=Fastify();app.addHook('onRequest',authHook);await app.register(sessionRoutes,{prefix:'/api'});
 });
 afterEach(async()=>{await app.close();db.cleanup();vi.restoreAllMocks();});
 it.each(['claude','codex'])('shares reviewed text in a separate %s conversation bound to the recipient',async agent=>{
  const db=getDb();
  db.prepare("UPDATE sessions SET private_knowledge_state='used',cli_type=?,agent_environment_id=NULL WHERE id='tab'").run(agent);
  db.prepare("UPDATE sessions SET native_session_id='private-original' WHERE id='tab'").run();
  const url=`/api/sessions/tab/access/${member.id}`;
  const grant=(level:string,shared_history?:string)=>app.inject({method:'PUT',url,headers:{cookie:cookies.owner},payload:{level,shared_history}});
  expect((await grant('read')).statusCode).toBe(409);
  const first=await grant('read','Approved text');
  expect(first.statusCode).toBe(200);
  const id=first.json().shared_session_id;
  expect(id).toBeTruthy();
  expect(id).not.toBe('tab');
  expect((await grant('read','Approved text')).json().shared_session_id).toBe(id);
  expect((await grant('read','Different text')).statusCode).toBe(409);
  const headers={cookie:cookies.member};
  const read=()=>app.inject({url:`/api/sessions/${id}`,headers});
  const start=()=>app.inject({method:'POST',url:`/api/sessions/${id}/resume`,headers,payload:{initial_input:'Continue'}});
  expect((await read()).json().session).toMatchObject({shared_history:'Approved text',my_access_level:'read',can_manage_access:false,native_session_id:null});
  expect((await app.inject({url:'/api/sessions/tab',headers})).statusCode).toBe(404);
  expect((await app.inject({url:`/api/sessions/${id}/access`,headers})).statusCode).toBe(404);
  expect((await app.inject({url:`/api/sessions/${id}`,headers:{cookie:cookies.admin}})).statusCode).toBe(404);
  const list=await app.inject({url:'/api/sessions?view=summary&project_id=project',headers});
  expect(list.json().sessions.map((s:any)=>s.id)).toEqual([id]);
  expect(list.body).not.toContain('Private task');
  expect((await start()).statusCode).toBe(403);
  expect((await grant('write')).json().shared_session_id).toBe(id);
  expect(claimPrivateKnowledgeTab('tab',owner.id)).toBe(true);
  expect(claimPrivateKnowledgeTab(id,member.id)).toBe(false);
  const spawn=vi.spyOn(sessionManager,'spawnSession').mockImplementation(async()=>{
   db.prepare("UPDATE sessions SET status='running',native_session_id='clean' WHERE id=?").run(id);
  });
  expect((await start()).statusCode).toBe(200);
  expect((await start()).statusCode).toBe(409);
  expect(spawn).toHaveBeenCalledOnce();
  expect(spawn.mock.calls[0][2]).toContain('Approved text');
  expect(spawn.mock.calls[0][2]).not.toContain('Private task');
  await expect(sessionManager.newSessionConversation(id)).resolves.toMatchObject({ok:false,error:'共享对话仅支持在当前会话中继续'});
  const tab=sessionManager.getSession(id)!;
  const auth='Bearer '+agentDocsLaunch(tab)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  expect(authenticatedPlatformTab(auth,sessionManager.getSession)?.created_by_user_id).toBe(member.id);
  const stop=vi.spyOn(sessionManager,'killSession').mockResolvedValue(true);
  expect((await grant('read')).statusCode).toBe(200);
  expect(stop).toHaveBeenCalledWith(id);
  expect(authenticatedPlatformTab(auth,sessionManager.getSession)).toBeUndefined();
  const revoked=vi.fn(),unwatch=watchSessionAccess(id,member.id,'read',revoked);
  try{
   expect((await app.inject({method:'DELETE',url,headers:{cookie:cookies.owner}})).statusCode).toBe(200);
   expect(revoked).toHaveBeenCalledOnce();
   expect((await read()).statusCode).toBe(404);
   expect(sessionManager.getSession('tab')?.native_session_id).toBe('private-original');
  }finally{unwatch();}
 });
 it('removes recipient conversations when the source is deleted',async()=>{
  getDb().prepare("UPDATE sessions SET private_knowledge_state='used',agent_environment_id=NULL WHERE id='tab'").run();
  const headers={cookie:cookies.owner};
  const grant=await app.inject({method:'PUT',url:`/api/sessions/tab/access/${member.id}`,headers,payload:{level:'read',shared_history:'Approved'}});
  const id=grant.json().shared_session_id;
  expect(id).toBeTruthy();
  const removed=await app.inject({method:'DELETE',url:'/api/sessions/tab/record?close_tab=true',headers});
  expect(removed.statusCode).toBe(202);
  expect((await app.inject({url:`/api/sessions/${id}`,headers:{cookie:cookies.member}})).statusCode).toBe(404);
  await vi.waitFor(()=>expect(sessionManager.getSession(id)).toBeNull());
  await vi.waitFor(()=>expect(sessionManager.getSession('tab')).toBeNull());
 });
 it('revoking agent_api blocks browser reads and deletion of an owned agent',async()=>{
  setRoleGrants('member',{settings:'read'});
  expect((await app.inject({url:'/api/sessions/tab',headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  expect(getDb().prepare("SELECT 1 FROM sessions WHERE id='tab'").get()).toBeTruthy();
 });
 it('shares one agent at read, write and delete levels without exposing unrelated agents',async()=>{
  const purge=vi.spyOn(sessionManager,'purgeSessionRecord').mockResolvedValue({ok:true} as any);
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,agent_environment_id) VALUES('other-tab','project','Other task','failed','session','codex',?,'native')").run(owner.id);
  expect((await app.inject({url:'/api/sessions/tab',headers:{cookie:cookies.member}})).statusCode).toBe(404);
  const grant=(level:string)=>app.inject({method:'PUT',url:`/api/sessions/tab/access/${member.id}`,headers:{cookie:cookies.owner},payload:{level}});
  expect((await grant('read')).statusCode).toBe(200);
  expect((await app.inject({url:'/api/sessions/tab',headers:{cookie:cookies.member}})).statusCode).toBe(200);
  expect((await app.inject({url:'/api/sessions/other-tab',headers:{cookie:cookies.member}})).statusCode).toBe(404);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.member}})).statusCode).toBe(403);
  expect((await grant('write')).statusCode).toBe(200);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.member}})).statusCode).toBe(403);
  expect((await grant('delete')).statusCode).toBe(200);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.member}})).statusCode).toBe(403);
  setProjectToolAccess({projectId:'project',userId:member.id,accessLevel:'delete',canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:admin.id});
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.member}})).statusCode).toBe(200);
  expect(purge).toHaveBeenCalledOnce();
 });
 it('caps a direct agent grant at project access and records effective level',async()=>{
  setProjectToolAccess({projectId:'project',userId:member.id,accessLevel:'read',canSession:false,canTerminal:false,
    sessionClients:[],grantedBy:admin.id});
  const granted=await app.inject({method:'PUT',url:`/api/sessions/tab/access/${member.id}`,
    headers:{cookie:cookies.owner},payload:{level:'delete'}});
  expect(granted.statusCode).toBe(200);
  const access=await app.inject({url:'/api/sessions/tab/access',headers:{cookie:cookies.owner}});
  expect(access.json().grants).toEqual(expect.arrayContaining([expect.objectContaining({user_id:member.id,level:'delete',effective_level:'read'})]));
  const detail=await app.inject({url:'/api/sessions/tab',headers:{cookie:cookies.member}});
  expect(detail.statusCode).toBe(200);
  expect(detail.json().session.my_access_level).toBe('read');
  const resume=vi.spyOn(sessionManager,'resumeSessionById').mockResolvedValue({ok:true});
  expect((await app.inject({method:'POST',url:'/api/sessions/tab/resume',headers:{cookie:cookies.member},payload:{automatic:true}})).statusCode).toBe(403);
  expect(resume).not.toHaveBeenCalled();
  expect((await app.inject({method:'POST',url:'/api/sessions/tab/reload',headers:{cookie:cookies.member}})).statusCode).toBe(403);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.member}})).statusCode).toBe(403);
  expect(getDb().prepare("SELECT 1 FROM events WHERE type='session.access.changed' AND session_id='tab'").get()).toBeTruthy();
 });
 it('requires project access for a direct share and keeps administrators from stopping another user agent',async()=>{
  setProjectToolAccess({projectId:'project',userId:member.id,accessLevel:null,canSession:false,canTerminal:false,
    sessionClients:[],grantedBy:admin.id});
  expect((await app.inject({method:'PUT',url:`/api/sessions/tab/access/${member.id}`,
    headers:{cookie:cookies.owner},payload:{level:'read'}})).statusCode).toBe(403);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab',headers:{cookie:cookies.admin}})).statusCode).toBe(404);
  expect(getDb().prepare("SELECT 1 FROM sessions WHERE id='tab'").get()).toBeTruthy();
 });
 it('intersects API Key grants with the current agent permission',async()=>{
  const key='amk_'+randomBytes(32).toString('base64url');
  getDb().prepare(`INSERT INTO api_keys(id,user_id,name,token_hash,grants,created_at,expires_at)
    VALUES('key',?,'read',?,?,datetime('now'),datetime('now','+1 day'))`)
    .run(member.id,hashApiKey(key),JSON.stringify({agent_api:'read'}));
  const headers={authorization:'Bearer '+key};
  expect((await app.inject({url:'/api/sessions/tab',headers})).statusCode).toBe(404);
  expect((await app.inject({method:'PUT',url:`/api/sessions/tab/access/${member.id}`,
    headers:{cookie:cookies.owner},payload:{level:'write'}})).statusCode).toBe(200);
  expect((await app.inject({url:'/api/sessions/tab',headers})).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url:'/api/sessions/tab/reload',headers})).statusCode).toBe(403);
 });
 it('keeps unavailable session environments forbidden without assuming a specific engine',async()=>{
  getDb().prepare("UPDATE sessions SET agent_id='freehand',cli_type='freehand',status='running',agent_environment_id='provider:missing' WHERE id='tab'").run();
  for(const cookie of [cookies.owner,cookies.admin]){
   const response=await app.inject({url:'/api/sessions/tab',headers:{cookie}});
   expect(response.statusCode).toBe(403);
   expect(response.json()).toEqual({error:'会话环境不可用或权限不足'});
  }
 });
 it('keeps an ended owner record readable and deletable after Engine use is revoked',async()=>{
  getDb().prepare("INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES('native',?,0)").run(owner.id);
  const purge=vi.spyOn(sessionManager,'purgeSessionRecord').mockResolvedValue({ok:true} as any);
  expect((await app.inject({url:'/api/sessions/tab',headers:{cookie:cookies.owner}})).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url:'/api/sessions/tab/reload',headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  expect((await app.inject({method:'DELETE',url:'/api/sessions/tab/record',headers:{cookie:cookies.owner}})).statusCode).toBe(200);
  expect(purge).toHaveBeenCalledOnce();
 });
 it('notifies an active agent observer immediately when its share is revoked',async()=>{
  const url=`/api/sessions/tab/access/${member.id}`;
  expect((await app.inject({method:'PUT',url,headers:{cookie:cookies.owner},payload:{level:'read'}})).statusCode).toBe(200);
  const revoked=vi.fn(),unwatch=watchSessionAccess('tab',member.id,'read',revoked);
  try{
    expect((await app.inject({method:'DELETE',url,headers:{cookie:cookies.owner}})).statusCode).toBe(200);
    expect(revoked).toHaveBeenCalledOnce();
    expect((await app.inject({url:'/api/sessions/tab',headers:{cookie:cookies.member}})).statusCode).toBe(404);
    const audit=getDb().prepare("SELECT data FROM events WHERE type='session.access.changed' AND session_id='tab' ORDER BY id DESC LIMIT 1").get() as {data:string};
    expect(JSON.parse(audit.data)).toMatchObject({actorUserId:owner.id,targetUserId:member.id,action:'revoke'});
  }finally{unwatch();}
 });
});

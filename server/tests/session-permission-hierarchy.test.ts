import Fastify,{type FastifyInstance} from 'fastify';
import {randomBytes} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createSession,createUser,hashApiKey,setProjectToolAccess,watchSessionAccess} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {sessionRoutes} from '../src/routes/sessions.js';
import * as sessionManager from '../src/services/session-manager.js';
import {setRoleGrants} from '../src/services/rbac.js';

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

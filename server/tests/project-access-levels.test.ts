import Fastify,{type FastifyInstance} from 'fastify';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {authHook,createSession,createUser,readOnlyProjectPaths,setProjectToolAccess,userOwnsFilesystemPath} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {fileRoutes} from '../src/routes/files.js';
import {projectRoutes} from '../src/routes/projects.js';
import {setRoleGrants} from '../src/services/rbac.js';
import {createTestDatabase} from './helpers/database.js';

describe('project instance access levels',()=>{
  let fixture:ReturnType<typeof createTestDatabase>,app:FastifyInstance,member:ReturnType<typeof createUser>;
  let root:string,cookie:string;
  beforeEach(async()=>{
    fixture=createTestDatabase();
    member=createUser({username:'project-reader',password:'password1'});
    root=join(fixture.dir,'project');mkdirSync(root);
    getDb().prepare("INSERT INTO projects(id,name,path) VALUES('project','Project',?)").run(root);
    cookie='agentmanager_session='+createSession(member.id);
    app=Fastify();app.addHook('onRequest',authHook);await app.register(fileRoutes,{prefix:'/api'});
    await app.register(projectRoutes,{prefix:'/api'});
  });
  afterEach(async()=>{await app.close();fixture.cleanup();});
  it('allows project reads but rejects file mutations until write is granted',async()=>{
    setProjectToolAccess({projectId:'project',userId:member.id,accessLevel:'read',canSession:false,canTerminal:false,
      sessionClients:[],grantedBy:member.id});
    expect(userOwnsFilesystemPath(member.id,root,'read')).toBe(true);
    expect(userOwnsFilesystemPath(member.id,root,'write')).toBe(false);
    expect(readOnlyProjectPaths(member.id)).toContain(root);
    expect((await app.inject({url:`/api/files?project_id=project&path=${encodeURIComponent(root)}`,headers:{cookie}})).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/api/files/directory?project_id=project',headers:{cookie},
      payload:{path:join(root,'new')}})).statusCode).toBe(403);
    setProjectToolAccess({projectId:'project',userId:member.id,accessLevel:'write',canSession:false,canTerminal:false,
      sessionClients:[],grantedBy:member.id});
    expect(userOwnsFilesystemPath(member.id,root,'write')).toBe(true);
    expect(readOnlyProjectPaths(member.id)).not.toContain(root);
    expect((await app.inject({method:'POST',url:'/api/files/directory?project_id=project',headers:{cookie},
      payload:{path:join(root,'new')}})).statusCode).toBe(200);
  });
  it('lets a project owner grant a read-only member and audits the change',async()=>{
    const recipient=createUser({username:'recipient',password:'password1'});
    getDb().prepare("UPDATE projects SET owner_id=? WHERE id='project'").run(member.id);
    const url=`/api/projects/project/access/${recipient.id}`;
    expect((await app.inject({method:'PUT',url,headers:{cookie},payload:{access_level:'read',
      can_session:false,can_terminal:false,session_clients:[]}})).statusCode).toBe(200);
    const recipientCookie='agentmanager_session='+createSession(recipient.id);
    const projects=await app.inject({url:'/api/projects',headers:{cookie:recipientCookie}});
    expect(projects.json().projects).toEqual(expect.arrayContaining([expect.objectContaining({id:'project',tool_access:expect.objectContaining({access_level:'read'})})]));
    expect((await app.inject({url:`/api/files?project_id=project&path=${encodeURIComponent(root)}`,headers:{cookie:recipientCookie}})).statusCode).toBe(200);
    expect((await app.inject({method:'PUT',url,headers:{cookie},payload:{access_level:'read',
      can_session:true,can_terminal:false,session_clients:['claude']}})).statusCode).toBe(400);
    const event=getDb().prepare("SELECT data FROM events WHERE type='project.access.changed' ORDER BY id DESC LIMIT 1").get() as {data:string};
    expect(JSON.parse(event.data)).toMatchObject({actorUserId:member.id,targetUserId:recipient.id,action:'grant',level:'read'});
  });
  it('rejects browser file reads and writes after the Agent API role is revoked',async()=>{
    setProjectToolAccess({projectId:'project',userId:member.id,accessLevel:'write',canSession:false,canTerminal:false,
      sessionClients:[],grantedBy:member.id});
    setRoleGrants('member',{settings:'read'});
    expect((await app.inject({url:`/api/files?project_id=project&path=${encodeURIComponent(root)}`,headers:{cookie}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/api/files/directory?project_id=project',headers:{cookie},
      payload:{path:join(root,'new')}})).statusCode).toBe(403);
  });
});

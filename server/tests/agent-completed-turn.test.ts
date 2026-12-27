import Fastify, {type FastifyInstance} from 'fastify';
import websocket from '@fastify/websocket';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {authHook,createSession,createUser,setProjectToolAccess} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {agentRoutes} from '../src/routes/agent.js';
import * as context from '../src/services/prompt-context.js';
import {createTestDatabase} from './helpers/database.js';

describe('native completed-turn observation API',()=>{
  let app: FastifyInstance;
  let cleanup: ()=>void;
  let cookie: string;
  beforeEach(async()=>{
    ({cleanup}=createTestDatabase());
    const owner=createUser({username:'owner',password:'password1'});
    const other=createUser({username:'other',password:'password1'});
    cookie=`agentmanager_session=${createSession(owner.id)}`;
    getDb().prepare("INSERT INTO projects (id,name,path,owner_id) VALUES ('p','Project','/tmp/completed-turn',?)").run(owner.id);
    setProjectToolAccess({projectId:'p',userId:owner.id,canSession:true,canTerminal:false,sessionClients:['codex'],grantedBy:owner.id});
    getDb().prepare("INSERT INTO sessions (id,project_id,task,mode,cli_type,created_by_user_id) VALUES ('own','p','Task','session','codex',?),('other','p','Other task','session','codex',?)").run(owner.id,other.id);
    app=Fastify();await app.register(websocket);app.addHook('onRequest',authHook);await app.register(agentRoutes,{prefix:'/api'});await app.ready();
  });
  afterEach(async()=>{await app.close();vi.restoreAllMocks();cleanup();});
  it('returns only the authorized session native user/final pair without requiring a live process',async()=>{
    const load=vi.spyOn(context,'loadRecentPromptContext').mockResolvedValue([{user:'Do work [Platform task reference: one]',assistant:'Done; tests passed.'}]);
    const result=await app.inject({url:'/api/sessions/own/completed-turn',headers:{cookie}});
    expect(result.statusCode).toBe(200);expect(result.json().turns).toHaveLength(1);
    expect(load).toHaveBeenCalledWith(expect.objectContaining({cli_type:'codex',project_path:'/tmp/completed-turn'}),1);
    const forbidden=await app.inject({url:'/api/sessions/other/completed-turn',headers:{cookie}});
    expect(forbidden.statusCode).toBe(404);expect(load).toHaveBeenCalledTimes(1);
  });
  it('returns no completed turn when native history is unavailable',async()=>{
    const result=await app.inject({url:'/api/sessions/own/completed-turn',headers:{cookie}});
    expect(result.statusCode).toBe(200);expect(result.json()).toEqual({turns:[]});
  });
  it('reads public agent messages from an authorized terminal tab and checks access before reading history',async()=>{
    getDb().prepare("UPDATE sessions SET mode='terminal' WHERE id='own'").run();
    const owner=getDb().prepare("SELECT created_by_user_id AS id FROM sessions WHERE id='own'").get() as {id:string};
    setProjectToolAccess({projectId:'p',userId:owner.id,canSession:false,canTerminal:true,sessionClients:[],grantedBy:owner.id});
    const messages=[{role:'assistant' as const,phase:'commentary' as const,text:'正在检查现有配置',timestamp:null}];
    const load=vi.spyOn(context,'loadRecentAgentMessages').mockResolvedValue(messages);
    const result=await app.inject({url:'/api/sessions/own/agent-messages',headers:{cookie}});
    expect(result.statusCode).toBe(200);expect(result.json()).toMatchObject({messages,available:true,project_name:'Project'});
    expect((await app.inject({url:'/api/sessions/other/agent-messages',headers:{cookie}})).statusCode).toBe(404);
    expect(load).toHaveBeenCalledTimes(1);
  });
  it.each(['agent-messages','completed-turn'])('discards %s results after a native rebind',async route=>{
    const rebind=async()=>{
      getDb().prepare("UPDATE sessions SET native_session_id='new-thread' WHERE id='own'").run();
      return [];
    };
    vi.spyOn(context,'loadRecentAgentMessages').mockImplementation(rebind);
    vi.spyOn(context,'loadRecentPromptContext').mockImplementation(rebind);
    const result=await app.inject({url:'/api/sessions/own/'+route,headers:{cookie}});
    expect(result.statusCode).toBe(404);
  });
  it.each(['display','output','rendered-output','execute','cancel'])('does not expose retired %s even to the owner',async action=>{
    const result=await app.inject({method:['execute','cancel'].includes(action)?'POST':'GET',url:'/api/sessions/own/'+action,headers:{cookie}});
    expect(result.statusCode).toBe(404);
  });
});

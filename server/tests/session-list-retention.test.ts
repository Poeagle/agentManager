import * as access from '../src/services/agents/environment-access.js';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import * as previews from '../src/services/conversation-preview.js';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createSession as createAuthSession,createUser} from '../src/auth.js';
import Fastify from 'fastify';
import {sessionRoutes} from '../src/routes/sessions.js';
import {getDb} from '../src/db/index.js';
import {listSessions,listSessionsForUser} from '../src/services/session-manager.js';
let cleanup:()=>void,owner:string,other:string;
beforeEach(()=>{const fixture=createTestDatabase();cleanup=fixture.cleanup;owner=createUser({username:'owner',password:'password1'}).id;other=createUser({username:'other',password:'password2'}).id;const insert=getDb().prepare('INSERT INTO sessions(id,task,status,created_by_user_id,created_at) VALUES(?,?,?,?,?)');for(let i=0;i<60;i++){insert.run(`ended-${i}`,'ended','completed',owner,`2026-10-${String(i%28+1).padStart(2,'0')} 00:00:00`);insert.run(`foreign-${i}`,'foreign','completed',other,'2026-11-01 00:00:00');}for(const status of ['running','pending','launching','detached','released'])insert.run(`old-${status}`,'old',status,owner,'2020-01-01 00:00:00');});
afterEach(()=>cleanup());
it('retains every process-bearing old session beyond the 50-record history window',()=>{for(const rows of [listSessions(),listSessionsForUser(owner)])for(const status of ['running','pending','launching','detached','released'])expect(rows.some(row=>row.id===`old-${status}`)).toBe(true);});
it('applies the history limit within the owner and never imports another account into their agents',()=>{const rows=listSessionsForUser(owner);expect(rows).toHaveLength(55);expect(rows.every(row=>row.created_by_user_id===owner)).toBe(true);expect(listSessionsForUser(owner,'detached').map(row=>row.id)).toEqual(['old-detached']);});

it('returns authorized workspace identities without opening native history for the summary view',async()=>{
 const db=getDb();
 db.prepare("UPDATE sessions SET cli_type='codex',mode='session' WHERE id='old-running'").run();
 const preview=vi.spyOn(previews,'readConversationPreview').mockResolvedValue(null);
 const app=Fastify();
 app.addHook('onRequest',authHook);
 await app.register(sessionRoutes,{prefix:'/api'});
 try{
  const headers={cookie:`agentmanager_session=${createAuthSession(owner)}`};
  const summary=await app.inject({url:'/api/sessions?view=summary',headers});
  expect(summary.statusCode).toBe(200);
  const result=summary.json<{view:string;sessions:Array<{id:string;created_by_user_id:string}>}>();
  expect(result.view).toBe('summary');
  expect(result.sessions.find(row=>row.id==='old-running')).toMatchObject({agent:{id:'codex',presentation:{icon:'codex'}}});
  expect(result.sessions).toHaveLength(55);
  expect(result.sessions.every(row=>row.created_by_user_id===owner)).toBe(true);
  expect((await app.inject({url:'/api/sessions?view=summary'})).statusCode).toBe(401);
  expect((await app.inject({url:'/api/sessions?view=invalid',headers})).statusCode).toBe(400);
  expect(preview).not.toHaveBeenCalled();
  const one=await app.inject({url:'/api/sessions?session_id=old-running',headers});
  expect(one.json().sessions.map((row:{id:string})=>row.id)).toEqual(['old-running']);
  expect(preview).toHaveBeenCalledOnce();
  const foreign=await app.inject({url:'/api/sessions?session_id=foreign-0',headers});
  expect(foreign.json().sessions).toEqual([]);
  expect(preview).toHaveBeenCalledOnce();
  const full=await app.inject({url:'/api/sessions',headers});
  expect(full.statusCode).toBe(200);
  expect(full.json().sessions.map((row:{id:string})=>row.id)).toEqual(summary.json().sessions.map((row:{id:string})=>row.id));
  expect(preview).toHaveBeenCalled();
 }finally{
  preview.mockRestore();
  await app.close();
 }
});

it('shows the latest terminal sequence time and falls back to the session row without output', async () => {
 const db = getDb();
 db.prepare("UPDATE sessions SET updated_at = '2026-11-01 01:00:00', mode = 'terminal' WHERE id IN ('old-running', 'old-detached')").run();
 const output = db.prepare('INSERT INTO pty_output(session_id, seq, data, created_at) VALUES (?, ?, ?, ?)');
 output.run('old-running', 3, 'latest sequence', '2026-11-02 00:00:00');
 output.run('old-running', 2, 'arrived later', '2026-11-03 00:00:00');
 const app = Fastify();
 app.addHook('onRequest', authHook);
 await app.register(sessionRoutes, { prefix: '/api' });
 try {
  const response = await app.inject({
   method: 'GET', url: '/api/sessions', headers: { cookie: `agentmanager_session=${createAuthSession(owner)}` },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().sessions).toEqual(expect.arrayContaining([
   expect.objectContaining({ id: 'old-running', last_activity_at: '2026-11-02T00:00:00Z' }),
   expect.objectContaining({ id: 'old-detached', last_activity_at: '2026-11-01T01:00:00Z' }),
  ]));
 } finally {
  await app.close();
 }
});


it('reports memory pressure for the current cancellation in list and detail responses', async () => {
 const db = getDb();
 db.prepare("UPDATE sessions SET status='cancelled', completed_at='2026-11-02 00:00:00' WHERE id IN ('old-running','old-detached')").run();
 const event = db.prepare("INSERT INTO events (session_id,type,timestamp) VALUES (?,'session.memory_cleanup',?)");
 event.run('old-running','2026-11-02 00:00:00');
 event.run('old-detached','2026-11-01 00:00:00');
 const app = Fastify();
 app.addHook('onRequest', authHook);
 await app.register(sessionRoutes, {prefix:'/api'});
 try {
  const headers = {cookie:`agentmanager_session=${createAuthSession(owner)}`};
  const list = (await app.inject({url:'/api/sessions?status=cancelled',headers})).json().sessions;
  expect(list.find((session:{id:string})=>session.id==='old-running')).toHaveProperty('stop_reason','memory_pressure');
  expect(list.find((session:{id:string})=>session.id==='old-detached')).not.toHaveProperty('stop_reason');
  expect((await app.inject({url:'/api/sessions/old-running',headers})).json().session).toHaveProperty('stop_reason','memory_pressure');
 } finally { await app.close(); }
});

it('checks a shared environment once per list response and rechecks it after a change', async () => {
 const token=createAuthSession(owner);
 getDb().prepare("UPDATE sessions SET cli_type='codex',agent_environment_id='native' WHERE created_by_user_id=?").run(owner);
 const app=Fastify();
 app.addHook('onRequest',authHook);
 await app.register(sessionRoutes,{prefix:'/api'});
 const allowed=vi.spyOn(access,'canUseSessionEnvironment').mockReturnValue(true);
 const list=async()=> (await app.inject({
   url:'/api/sessions?view=summary',headers:{cookie:'agentmanager_session='+token},
 })).json().sessions as {id:string;status:string}[];
 try{
  expect(await list()).toHaveLength(55);
  expect(allowed).toHaveBeenCalledOnce();
  allowed.mockReturnValue(false);
  const historical=await list();
  expect(historical).toHaveLength(50);
  expect(historical.every(row=>row.status==='completed')).toBe(true);
  expect(allowed).toHaveBeenCalledTimes(2);
 }finally{
  allowed.mockRestore();
  await app.close();
 }
});

it('includes older authorized shared agents in a project search without including unshared records',async()=>{
  const db=getDb();
  db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p','p','/fixture',?)").run(owner);
  const create=db.prepare("INSERT INTO sessions(id,project_id,task,status,created_by_user_id,mode,cli_type) VALUES(?,'p','example','completed',?,'session','claude')");
  db.transaction(()=>{
    create.run('private',other);
    for(let i=0;i<105;i++){
      create.run('shared-'+i,other);
      db.prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES(?,?,'read')").run('shared-'+i,owner);
    }
  })();
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(sessionRoutes,{prefix:'/api'});
  try{
    const headers={cookie:'agentmanager_session='+createAuthSession(owner)};
    const page=await app.inject({url:'/api/sessions?project_id=p&view=summary',headers});
    expect(page.statusCode).toBe(200);
    expect(page.json().sessions.map((s:{id:string})=>s.id).sort()).toEqual(Array.from({length:105},(_,i)=>'shared-'+i).sort());
  }finally{await app.close()}
});

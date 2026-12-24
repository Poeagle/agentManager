import Fastify, { type FastifyInstance } from 'fastify';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import * as claudeArchive from '../src/services/agents/claude/archive.js';
import {getAgent} from '../src/services/agents/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession as createAuthSession, createUser, hashApiKey, setProjectToolAccess } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { scheduledTaskRoutes } from '../src/routes/scheduled-tasks.js';
import { subscribe, type Event } from '../src/services/event-store.js';
import * as sessionManager from '../src/services/session-manager.js';
import * as agentHost from '../src/services/agents/host.js';
import { listNotifications } from '../src/services/notifications.js';
import { createTabShareLink, resolveTabShareLink } from '../src/services/tab-share-links.js';
import { createTestDatabase } from './helpers/database.js';
import { writeAgentManagement } from '../src/services/agents/management-store.js';
import { accountUsageSources, initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import { stopUsageJobs } from '../src/services/agents/codex/usage-collection-jobs.js';

describe('session kill ownership', () => {
  let app: FastifyInstance;
  let cleanup: () => void;
  let fixtureDir: string;
  let ownerId: string;
  let ownerCookie: string;
  let viewerCookie: string;

  beforeEach(async () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    fixtureDir = database.dir;
    vi.stubEnv('CODEX_HOME', fixtureDir);
    initAccountUsage();

    const owner = createUser({ username: 'kill-owner', password: 'password1' });
    const viewer = createUser({ username: 'kill-viewer', password: 'password2', role: 'admin' });
    ownerId = owner.id;
    ownerCookie = `agentmanager_session=${createAuthSession(owner.id)}`;
    viewerCookie = `agentmanager_session=${createAuthSession(viewer.id)}`;

    getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
      .run('project-1', 'Project', database.dir, viewer.id);
    setProjectToolAccess({
      projectId: 'project-1',
      userId: owner.id,
      canSession: true,
      canTerminal: true,
      sessionClients: ['claude', 'codex'],
      grantedBy: viewer.id,
    });

    app = Fastify({ logger: false });
    app.addHook('onRequest', authHook);
    await app.register(sessionRoutes, { prefix: '/api' });
    await app.register(scheduledTaskRoutes, { prefix: '/api' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await stopUsageJobs();
    vi.unstubAllEnvs();
    cleanup();
  });

  it.each(['failed','completed','cancelled'])('deletes an ended %s session even when its native runtime is gone',async status=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id) VALUES('broken','project-1','',?,'codex','019ff001-3434-7434-8434-343434343434',?)").run(status,ownerId);
    const codex=getAgent('codex');
    const interrupt=vi.spyOn(codex.lifecycle,'interrupt').mockRejectedValue(new Error('thread not loaded'));
    vi.spyOn(codex.identity,'purgeHistory').mockResolvedValue();
    const response=await app.inject({method:'DELETE',url:'/api/sessions/broken/record?stop=true',headers:{cookie:ownerCookie}});
    expect(response.statusCode, response.body).toBe(200);expect(interrupt).not.toHaveBeenCalled();expect(sessionManager.getSession('broken')).toBeNull();
  });

  it.each(['codex', 'claude'])('accepts a permanent %s agent close before stop, revokes agent resources and retries failed cleanup', async agent => {
    const id = 'permanent-tab', native = '019ff001-3434-7434-8434-343434343434';
    const db = getDb();
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id)
      VALUES(?,'project-1','Closable','running','session',?,?,?)`).run(id, agent, native, ownerId);
    db.prepare(`INSERT INTO scheduled_tasks(id,user_id,project_id,target_type,target_session_id,name,prompt,schedule_kind,schedule_value)
      VALUES('close-schedule',?,'project-1','existing',?,'Schedule','Work','interval','60')`).run(ownerId,id);
    db.prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:project-1',?)")
      .run(ownerId, JSON.stringify({terminalInstances:[{id}],activeTerminalId:id}));
    const link = createTabShareLink(id, ownerId, 'read', Date.now()+60_000)!;
    const credential = 'Bearer '+link.share_path.split('#')[1];
    expect(resolveTabShareLink(credential)).not.toBeNull();
    const adapter = getAgent(agent);
    let finishStop!: () => void;
    const stopGate = new Promise<void>(resolve => { finishStop = resolve; });
    const stop = vi.spyOn(adapter.lifecycle, 'interrupt').mockReturnValue(stopGate);
    vi.spyOn(adapter.lifecycle, 'release').mockResolvedValue();
    vi.spyOn(adapter.history.file!, 'locate').mockResolvedValue(null);
    const preserve = adapter.statistics.facts?.preserveAccountUsage
      ? vi.spyOn(adapter.statistics.facts, 'preserveAccountUsage').mockRejectedValueOnce(new Error('usage unavailable')).mockResolvedValue()
      : undefined;
    const purge = vi.spyOn(adapter.identity, 'purgeHistory').mockImplementation(async () => {
      if (agent === 'claude' && purge.mock.calls.length === 1) throw new Error('history unavailable');
      if (preserve) expect(preserve).toHaveBeenCalledTimes(2);
    });
    const req = (cookie = ownerCookie) => app.inject({method:'DELETE',url:`/api/sessions/${id}/record?close_tab=true`,headers:{cookie}});
    const record = async () => app.inject({url:`/api/sessions/${id}`,headers:{cookie:ownerCookie}});
    try {
      expect([403,404]).toContain((await req(viewerCookie)).statusCode);
      expect((await req()).statusCode).toBe(202);
      expect((await req()).statusCode).toBe(202);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect((await record()).json().session).toMatchObject({status:'running',record_deletion:'pending',tab_closed:true});
      expect(db.prepare("SELECT 1 FROM scheduled_tasks WHERE id='close-schedule'").get()).toBeUndefined();
      expect(resolveTabShareLink(credential)).toBeNull();
      const saved = db.prepare("SELECT value FROM user_ui_state WHERE user_id=? AND key='project:project-1'").get(ownerId) as {value:string};
      expect(JSON.parse(saved.value)).toMatchObject({terminalInstances:[],activeTerminalId:null});
      expect(purge).not.toHaveBeenCalled();
      finishStop();
      await vi.waitFor(async () => expect((await record()).json().session).toMatchObject({record_deletion:'failed',tab_closed:true}));
      expect(listNotifications(ownerId).notifications).toMatchObject([{session_id:id,title:'agent 清理失败'}]);
      if (preserve) expect(purge).not.toHaveBeenCalled();
      expect((await req()).statusCode).toBe(202);
      await vi.waitFor(async () => expect((await record()).statusCode).toBe(404));
      expect(listNotifications(ownerId).notifications).toHaveLength(0);
    } finally {
      finishStop();
    }
  });

  it.each(['first close', 'retry after an empty source'])('cleans a shared Claude Provider through the Codex usage worker on %s', async scenario => {
    vi.stubEnv('HOME', fixtureDir);
    const id = 'shared-close';
    const account = 'provider:_claude_fixture';
    const native = '019ff001-3434-7434-8434-343434343434';
    const db = getDb();
    writeAgentManagement('claude', { defaults: {}, providers: [{
      id: 'fixture', name: 'Fixture', enabled: true, kind: 'anthropic',
      fields: { baseUrl: 'https://fixture.invalid/v1', models: ['fixture-model'] },
    }] });
    const home = join(fixtureDir, '.codex-agentmanager', '_claude_fixture');
    const directory = join(home, 'sessions');
    const history = join(directory, `rollout-${native}.jsonl`);
    const sibling = join(directory, 'rollout-019ff001-3434-7434-8434-343434343435.jsonl');
    mkdirSync(directory, { recursive: true });
    writeFileSync(sibling, '{}\n');
    const records: Array<{ type: string; payload: object }> = [{ type: 'session_meta', payload: { id: native, cwd: fixtureDir } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
      { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn' } }];
    const retry = scenario !== 'first close';
    if (retry) {
      db.prepare('INSERT INTO codex_usage_sources(account,identity) VALUES(?,?)').run(account, JSON.stringify(['provider', '', null]));
      db.prepare("INSERT INTO codex_usage_status(account,partial,error) VALUES(?,1,'unknown directory')").run(account);
    } else {
      records.splice(2, 0, { type: 'token_usage_record', payload: { turn_id: 'turn', response_id: 'last',
        usage: { input_tokens: 90, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 100 } } });
    }
    writeFileSync(history, records.map(record => JSON.stringify({ ...record, timestamp: '2026-12-24T12:00:00Z' }) + '\n').join(''));
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,agent_id,cli_type,native_session_id,codex_session_id,agent_environment_id,created_by_user_id)
      VALUES(?,'project-1','Fixture','cancelled','session','codex','codex',?,?,?,?)`).run(id, native, native, account, ownerId);
    if (retry) db.prepare("INSERT INTO session_record_deletions(session_id,state,close_tab) VALUES(?,'failed',1)").run(id);
    const purge = vi.spyOn(sessionManager, 'purgeSessionRecord');
    const response = await app.inject({ method: 'DELETE', url: `/api/sessions/${id}/record?close_tab=true`, headers: { cookie: ownerCookie } });
    expect(response.statusCode, response.body).toBe(202);
    await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());
    await expect(purge.mock.results[0].value).resolves.toEqual({ ok: true });
    expect(accountUsageSources(account).history).toEqual([directory, join(home, 'archived_sessions')]);
    expect(db.prepare('SELECT count(*) FROM codex_usage_dedup_events WHERE account=?').pluck().get(account)).toBe(retry ? 0 : 1);
    expect(sessionManager.getSession(id)).toBeNull();
    expect(listNotifications(ownerId).notifications).toHaveLength(0);
    expect(existsSync(history)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
  });

  it('retains a running record when its native interrupt fails for an unknown reason',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id) VALUES('uncertain','project-1','Task','running','codex','019ff001-3434-7434-8434-343434343434',?)").run(ownerId);
    vi.spyOn(getAgent('codex').lifecycle,'interrupt').mockRejectedValue(new Error('Engine unavailable'));
    const response=await app.inject({method:'DELETE',url:'/api/sessions/uncertain/record?stop=true',headers:{cookie:ownerCookie}});
    expect(response.statusCode).toBe(503);expect(sessionManager.getSession('uncertain')?.status).toBe('running');
  });

  it('reconnect is idempotent for an already attached agent and returns current session data',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('attached','project-1','Work','running','session','codex',?)").run(ownerId);
    vi.spyOn(sessionManager,'isSessionActive').mockReturnValue(true);const reconnect=vi.spyOn(sessionManager,'reconnectSession');
    const result=await app.inject({method:'POST',url:'/api/sessions/attached/reconnect',headers:{cookie:ownerCookie}});
    expect(result.statusCode).toBe(200);expect(result.json()).toMatchObject({ok:true,session:{id:'attached',status:'running'}});expect(reconnect).not.toHaveBeenCalled();
  });

  it('reload requires effective agent write and Agent write permission',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('reload-owned','project-1','Work','running','session','codex','019ff001-3434-7434-8434-343434343434',?)").run(ownerId);
    const reload=vi.spyOn(sessionManager,'reloadAgentSessionById').mockResolvedValue({ok:true,client_version:'0.166.0'});
    const admin=await app.inject({method:'POST',url:'/api/sessions/reload-owned/reload',headers:{cookie:viewerCookie}});expect(admin.statusCode).toBe(200);expect(reload).toHaveBeenCalledOnce();reload.mockClear();
    getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(ownerId);getDb().prepare('DELETE FROM rbac_user_roles WHERE user_id=?').run(ownerId);expect((await app.inject({method:'POST',url:'/api/sessions/reload-owned/reload',headers:{cookie:ownerCookie}})).statusCode).toBe(403);expect(reload).not.toHaveBeenCalled();
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(ownerId);const result=await app.inject({method:'POST',url:'/api/sessions/reload-owned/reload',headers:{cookie:ownerCookie}});expect(result.statusCode).toBe(200);expect(result.json().session.id).toBe('reload-owned');expect(reload).toHaveBeenCalledExactlyOnceWith('reload-owned');
  });
  it('defers an owned terminal reload until the native stream is idle',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('deferred','project-1','Work','running','session','codex','019ff001-3434-7434-8434-343434343434',?)").run(ownerId);
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(ownerId);
    let emit:(frame:any)=>void=()=>{};const stop=vi.fn();const observe=vi.spyOn(agentHost,'observeAgentConversation').mockImplementation((_session,listener)=>{emit=listener;return Object.assign(stop,{respond:vi.fn()}) as any;});
    const reload=vi.spyOn(sessionManager,'reloadAgentSessionById').mockResolvedValue({ok:true,client_version:'0.166.0'});
    const req=()=>app.inject({method:'POST',url:'/api/sessions/deferred/reload',headers:{cookie:ownerCookie},payload:{when_idle:true}});
    expect((await req()).statusCode).toBe(202);expect((await req()).statusCode).toBe(202);expect(observe).toHaveBeenCalledOnce();
    emit({type:'snapshot',busy:true,stage:'tools'});await Promise.resolve();expect(reload).not.toHaveBeenCalled();
    emit({type:'patch',state:{busy:false,stage:'idle'},upserts:[],deltas:[]});await vi.waitFor(()=>expect(reload).toHaveBeenCalledExactlyOnceWith('deferred',{idleOnly:true}));expect(stop).toHaveBeenCalledOnce();
  });
  it('keeps waiting when the session becomes busy during the idle recheck',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('race','project-1','Work','running','session','codex','019ff001-3434-7434-8434-343434343434',?)").run(ownerId);getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(ownerId);
    let emit:(frame:any)=>void=()=>{};const stop=vi.fn();vi.spyOn(agentHost,'observeAgentConversation').mockImplementation((_session,listener)=>{emit=listener;return Object.assign(stop,{respond:vi.fn()}) as any;});
    const reload=vi.spyOn(sessionManager,'reloadAgentSessionById').mockResolvedValueOnce({ok:false,error:'会话仍在执行或等待交互'}).mockResolvedValueOnce({ok:true});
    expect((await app.inject({method:'POST',url:'/api/sessions/race/reload',headers:{cookie:ownerCookie},payload:{when_idle:true}})).statusCode).toBe(202);emit({type:'snapshot',busy:false,stage:'idle'});
    await vi.waitFor(()=>expect(reload).toHaveBeenCalledTimes(1));expect(stop).not.toHaveBeenCalled();emit({type:'snapshot',busy:false,stage:'idle'});await vi.waitFor(()=>expect(reload).toHaveBeenCalledTimes(2));expect(stop).toHaveBeenCalledOnce();
  });
  it('cancels a deferred reload if its owner loses write permission',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('revoked','project-1','Work','running','session','codex','019ff001-3434-7434-8434-343434343434',?)").run(ownerId);getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(ownerId);
    let emit:(frame:any)=>void=()=>{};const stop=vi.fn();vi.spyOn(agentHost,'observeAgentConversation').mockImplementation((_session,listener)=>{emit=listener;return Object.assign(stop,{respond:vi.fn()}) as any;});const reload=vi.spyOn(sessionManager,'reloadAgentSessionById');
    expect((await app.inject({method:'POST',url:'/api/sessions/revoked/reload',headers:{cookie:ownerCookie},payload:{when_idle:true}})).statusCode).toBe(202);
    getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(ownerId);getDb().prepare('DELETE FROM rbac_user_roles WHERE user_id=?').run(ownerId);emit({type:'snapshot',busy:false,stage:'idle'});
    await vi.waitFor(()=>expect(stop).toHaveBeenCalledOnce());expect(reload).not.toHaveBeenCalled();
  });
  it('batch schedules only the owner terminals whose current screen shows a reconnect timeout',async()=>{
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(ownerId);
    const add=getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES(?,'project-1','Work','running','session','codex',?,?)");
    add.run('broken','019ff001-3434-7434-8434-343434343434',ownerId);add.run('healthy','019ff001-4545-7454-8454-454545454545',ownerId);
    const viewer=getDb().prepare("SELECT id FROM users WHERE username='kill-viewer'").get() as {id:string};add.run('other-owner','019ff001-5656-7565-8565-565656565656',viewer.id);
    const detect=vi.spyOn(sessionManager,'terminalReconnectTimedOut').mockImplementation(async id=>id==='broken');let emit:(frame:any)=>void=()=>{};const stop=vi.fn();
    vi.spyOn(agentHost,'observeAgentConversation').mockImplementation((_session,listener)=>{emit=listener;return Object.assign(stop,{respond:vi.fn()}) as any;});const reload=vi.spyOn(sessionManager,'reloadAgentSessionById').mockResolvedValue({ok:true});
    const request=(body:object)=>app.inject({method:'POST',url:'/api/sessions/recover-terminals',headers:{cookie:ownerCookie},payload:body});
    expect((await request({})).statusCode).toBe(400);const result=await request({confirmed_no_drafts:true});expect(result.json()).toMatchObject({examined:2,scheduled:1,unavailable:0});expect(detect).not.toHaveBeenCalledWith('other-owner');expect(reload).not.toHaveBeenCalled();
    emit({type:'patch',state:{busy:false,stage:'idle'},upserts:[],deltas:[]});await vi.waitFor(()=>expect(reload).toHaveBeenCalledExactlyOnceWith('broken',{idleOnly:true}));expect(stop).toHaveBeenCalledOnce();
  });
  it('explicit deletion stops the owned running session before purging its record',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('delete-running','project-1','Task','running','session','codex',?)").run(ownerId);
    const kill=vi.spyOn(sessionManager,'killSession').mockImplementation(async id=>{getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);return true;});
    const result=await app.inject({method:'DELETE',url:'/api/sessions/delete-running/record?stop=true',headers:{cookie:ownerCookie}});
    expect(result.statusCode).toBe(200);expect(kill).toHaveBeenCalledExactlyOnceWith('delete-running');expect(sessionManager.getSession('delete-running')).toBeNull();
  });
  it.each(['claude', 'codex'])('keeps a %s tab until every enabled task targeting it is paused', async agent => {
    const db = getDb();
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
      VALUES('scheduled-tab','project-1','Work','running','session',?,?)`).run(agent, ownerId);
    db.prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:project-1',?)")
      .run(ownerId, JSON.stringify({ terminalInstances: [{ id: 'scheduled-tab' }] }));
    const headers = { cookie: ownerCookie };
    const createTask = (name: string, target_type: 'existing' | 'new' = 'existing') => app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers, payload: {
        project_id: 'project-1', name, prompt: 'fixture', timezone: 'UTC', target_type,
        ...(target_type === 'existing' ? { target_session_id: 'scheduled-tab' } : {}),
      },
    });
    const first = await createTask('First task');
    const second = await createTask('Second task');
    const unrelated = await createTask('New agent task', 'new');
    expect([first.statusCode, second.statusCode, unrelated.statusCode]).toEqual([200, 200, 200]);
    const update = (id: string, enabled: boolean) => app.inject({
      method: 'PATCH', url: '/api/scheduled-tasks/' + id, headers, payload: { enabled },
    });
    const firstId = first.json().task.id, secondId = second.json().task.id;
    const remove = (suffix: string, cookie = ownerCookie) => app.inject({
      method: 'DELETE', url: '/api/sessions/scheduled-tab' + suffix, headers: { cookie },
    });
    const kill = vi.spyOn(sessionManager, 'killSession').mockImplementation(async id => {
      db.prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
      return true;
    });
    expect((await remove('?close_tab=true', viewerCookie)).statusCode).toBe(404);
    for (const suffix of ['?close_tab=true', '/record?stop=true', '/record?stop=true&background=true']) {
      const blocked = await remove(suffix);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toMatchObject({ code: 'scheduled_tasks_enabled', error: expect.stringContaining('停用') });
    }
    expect(kill).not.toHaveBeenCalled();
    expect(sessionManager.getSession('scheduled-tab')?.status).toBe('running');
    expect((await update(firstId, false)).statusCode).toBe(200);
    expect((await remove('?close_tab=true')).statusCode).toBe(409);
    expect((await update(secondId, false)).statusCode).toBe(200);
    expect((await remove('?close_tab=true')).statusCode).toBe(200);
    expect(kill).toHaveBeenCalledExactlyOnceWith('scheduled-tab');
    expect(db.prepare("SELECT json_extract(value, '$.hiddenSessionIds') AS hidden FROM user_ui_state WHERE user_id=? AND key='project:project-1'")
      .get(ownerId)).toEqual({ hidden: '["scheduled-tab"]' });
    expect((await update(firstId, true)).statusCode).toBe(400);
    expect((await remove('/record?stop=true&background=true')).statusCode).toBe(202);
    await vi.waitFor(() => expect(sessionManager.getSession('scheduled-tab')).toBeNull());
    expect(db.prepare('SELECT enabled, target_session_id FROM scheduled_tasks WHERE id=?').get(firstId))
      .toEqual({ enabled: 0, target_session_id: null });
  });

  it('keeps a tab when a schedule is enabled while its session is stopping for deletion', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
      VALUES('stop-race','project-1','Work','running','terminal','claude',?)`).run(ownerId);
    const headers = { cookie: ownerCookie };
    let finishStop = () => {};
    const kill = vi.spyOn(sessionManager, 'killSession').mockImplementation(id => new Promise(resolve => {
      finishStop = () => {
        db.prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
        resolve(true);
      };
    }));
    const deletion = app.inject({ method: 'DELETE', url: '/api/sessions/stop-race/record?stop=true&background=true', headers });
    try {
      await vi.waitFor(() => expect(kill).toHaveBeenCalledOnce());
      const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers, payload: {
        project_id: 'project-1', name: 'Added while stopping', prompt: 'Fixture', timezone: 'UTC',
        target_type: 'existing', target_session_id: 'stop-race',
      } });
      expect(created.statusCode).toBe(200);
      finishStop();
      const response = await deletion;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'scheduled_tasks_enabled' });
      expect(sessionManager.getSession('stop-race')).toMatchObject({ status: 'cancelled' });
      expect(db.prepare("SELECT 1 FROM session_record_deletions WHERE session_id='stop-race'").get()).toBeUndefined();
    } finally {
      finishStop();
    }
  });

  describe.each(['claude','codex'])('%s native history', agentId => {
    it.each([
      {status:'running',query:'?stop=true&background=true',responseStatus:202},
      {status:'cancelled',query:'',responseStatus:200},
    ])('removes the selected $status conversation file and database session',async ({status,query,responseStatus})=>{
      const nativeId='019ff001-3434-7434-8434-343434343434';
      const otherId='019ff001-4545-7454-8454-454545454545';
      const directory=join(fixtureDir,'sessions');
      mkdirSync(directory);
      const filename=(id:string)=>join(directory,`${agentId==='codex'?'rollout-':''}${id}.jsonl`);
      writeFileSync(filename(nativeId),'{}\n');
      writeFileSync(filename(otherId),'{}\n');
      vi.stubEnv('CODEX_HOME',fixtureDir);
      vi.spyOn(claudeArchive,'resolveClaudeDir').mockReturnValue(directory);
      const adapter=getAgent(agentId);
      vi.spyOn(adapter.lifecycle,'interrupt').mockResolvedValue();
      vi.spyOn(adapter.lifecycle,'release').mockResolvedValue();
      if(adapter.statistics.facts?.preserveAccountUsage)vi.spyOn(adapter.statistics.facts,'preserveAccountUsage').mockResolvedValue();
      getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id)
        VALUES('delete-fixture','project-1','Work',?,?,?,?)`).run(status,agentId,nativeId,ownerId);
      try {
        const response=await app.inject({method:'DELETE',url:`/api/sessions/delete-fixture/record${query}`,headers:{cookie:ownerCookie}});
        expect(response.statusCode).toBe(responseStatus);
        await vi.waitFor(()=>expect(sessionManager.getSession('delete-fixture')).toBeNull());
        expect(existsSync(filename(nativeId))).toBe(false);
        expect(existsSync(filename(otherId))).toBe(true);
      }finally{vi.unstubAllEnvs();}
    });
  });
  it('acknowledges a background deletion while native cleanup is still pending', async () => {
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('queued','project-1','Work','running','session','codex',?)").run(ownerId);
    const kill = vi.spyOn(sessionManager, 'killSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
      return true;
    });
    let finish!: (result: {ok:boolean}) => void;
    const purge = vi.spyOn(sessionManager, 'purgeSessionRecord').mockImplementation((_id, ...options) => options.length ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ok:false}));
    const request = (cookie: string) => app.inject({method:'DELETE',url:'/api/sessions/queued/record?stop=true&background=true',headers:{cookie}});
    expect((await request(viewerCookie)).statusCode).toBe(403);
    try {
      const accepted = await request(ownerCookie);
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toEqual({ok:true,accepted:true});
      await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());
      expect((await request(ownerCookie)).statusCode).toBe(202);
      expect(kill).toHaveBeenCalledOnce();
      const record = () => app.inject({method:'GET',url:'/api/sessions/queued',headers:{cookie:ownerCookie}});
      expect((await record()).json().session.record_deletion).toBe('pending');
      finish({ok:false});
      await vi.waitFor(async () => expect((await record()).json().session.record_deletion).toBe('failed'));
      expect(sessionManager.getSession('queued')?.status).toBe('cancelled');
    } finally { finish?.({ok:false}); }
  });

  it.each([['codex', 'provider:removed'], ['claude', 'claude-provider:removed']])(
    'cleans up only the owner’s platform data for a removed %s provider', async (agent, environment) => {
      getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,cli_type,agent_environment_id,native_session_id,created_by_user_id)
        VALUES('orphan','project-1','Old','cancelled',?,?,'019ff001-3434-7434-8434-343434343434',?)`).run(agent,environment,ownerId);
      const purge = vi.spyOn(getAgent(agent).identity, 'purgeHistory').mockResolvedValue();
      const submit = (cookie: string, confirmed = true) => app.inject({
        method: 'POST', url: '/api/sessions/records/ended', headers: {cookie},
        payload: {project_id: 'project-1', session_ids: ['orphan'], ...(confirmed ? {platform_only_ids: ['orphan']} : {})},
      });
      expect((await submit(viewerCookie)).json().rejected_ids).toEqual(['orphan']);
      expect((await submit(ownerCookie, false)).json().rejected_ids).toEqual(['orphan']);
      const list = await app.inject({url: '/api/sessions?project_id=project-1&view=summary&include_usage=1', headers: {cookie:ownerCookie}});
      expect(list.json().sessions[0]).toMatchObject({id:'orphan', platform_only_deletion:true});
      expect((await submit(ownerCookie)).json().accepted_ids).toEqual(['orphan']);
      await vi.waitFor(() => expect(sessionManager.getSession('orphan')).toBeNull());
      expect(purge).not.toHaveBeenCalled();
    });

  it('accepts batches across projects while native cleanup is pending and scopes each result', async () => {
    const add = getDb().prepare(`INSERT INTO sessions
      (id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id)
      VALUES (?,'project-1','Work',?,'session',?,?,?)`);
    add.run('batch-claude', 'completed', 'claude', '019ff001-3434-7434-8434-343434343434', ownerId);
    add.run('batch-codex', 'cancelled', 'codex', '019ff001-4545-7454-8454-454545454545', ownerId);
    add.run('batch-active', 'running', 'codex', null, ownerId);
    add.run('batch-unselected', 'completed', 'claude', null, ownerId);
    getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)')
      .run('project-2', 'Other Project', join(fixtureDir, 'other'), ownerId);
    getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
      VALUES('batch-project-two','project-2','Other work','completed','session','claude',?)`).run(ownerId);
    const viewer = getDb().prepare("SELECT id FROM users WHERE username='kill-viewer'").get() as { id: string };
    add.run('batch-other-owner', 'completed', 'claude', null, viewer.id);
    const tabs = { terminalInstances: [{ id: 'batch-claude' }, { id: 'batch-codex' }] };
    getDb().prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:project-1',?)").run(ownerId, JSON.stringify(tabs));
    const savedTabs = () => JSON.parse((getDb().prepare("SELECT value FROM user_ui_state WHERE user_id=? AND key='project:project-1'").get(ownerId) as { value: string }).value).terminalInstances;
    let finish!: () => void;
    const cleanupPending = new Promise<void>(resolve => { finish = resolve; });
    const claude = getAgent('claude');
    const codex = getAgent('codex');
    for (const adapter of [claude, codex]) {
      vi.spyOn(adapter.lifecycle, 'release').mockResolvedValue();
      vi.spyOn(adapter.history.file!, 'locate').mockResolvedValue(null);
      if (adapter.statistics.facts?.preserveAccountUsage) vi.spyOn(adapter.statistics.facts, 'preserveAccountUsage').mockResolvedValue();
    }
    const claudeCleanup = vi.spyOn(claude.identity, 'purgeHistory').mockReturnValue(cleanupPending);
    const codexCleanup = vi.spyOn(codex.identity, 'purgeHistory').mockRejectedValueOnce(new Error('cleanup unavailable')).mockResolvedValue();
    const kill = vi.spyOn(sessionManager, 'killSession');
    const events: Event[] = [];
    const unsubscribe = subscribe(event => { if (event.type === 'session.record-deletion') events.push(event); });
    const request = (ids: unknown[], cookie = ownerCookie, projectId = 'project-1') => app.inject({
      method: 'POST', url: '/api/sessions/records/ended', headers: { cookie },
      payload: { project_id: projectId, session_ids: ids },
    });
    const record = async (id: string) => (await app.inject({ method: 'GET', url: `/api/sessions/${id}`, headers: { cookie: ownerCookie } })).json().session;
    try {
      const key = `amk_${Buffer.alloc(32, 9).toString('base64url')}`;
      getDb().prepare(`INSERT INTO api_keys(id,user_id,name,token_hash,grants,created_at,expires_at) VALUES(?,?,?,?,?,?,?)`)
        .run('batch-fixture-key', viewer.id, 'fixture', hashApiKey(key), JSON.stringify({ agent_api: 'write' }),
          new Date().toISOString(), new Date(Date.now() + 3600000).toISOString());
      const headers = { authorization: `Bearer ${key}` };
      expect((await app.inject({ url: '/api/sessions/batch-other-owner', headers })).statusCode).toBe(200);
      const keyRequest = await app.inject({ method: 'POST', url: '/api/sessions/records/ended',
        headers, payload: { project_id: 'project-1', session_ids: ['batch-other-owner'] } });
      expect(keyRequest.statusCode).toBe(403);
      expect((await request(['batch-claude', 12])).statusCode).toBe(400);
      const unauthorized = await request(['batch-claude'], viewerCookie);
      expect(unauthorized.json()).toEqual({ accepted_ids: [], rejected_ids: ['batch-claude'] });
      const selected = ['batch-claude', 'batch-codex', 'batch-claude', 'batch-active', 'batch-other-owner'];
      const result = await request(selected);
      expect(result.statusCode).toBe(202);
      expect(result.json()).toEqual({ accepted_ids: ['batch-claude', 'batch-codex'], rejected_ids: ['batch-active', 'batch-other-owner'] });
      await vi.waitFor(() => expect(claudeCleanup).toHaveBeenCalledOnce());
      const nextProject = await request(['batch-project-two'], ownerCookie, 'project-2');
      expect(nextProject.statusCode).toBe(202);
      expect(nextProject.json()).toEqual({ accepted_ids: ['batch-project-two'], rejected_ids: [] });
      expect((await record('batch-project-two')).record_deletion).toBe('pending');
      expect(events).toHaveLength(0);
      expect((await request(['batch-claude'])).json()).toEqual({ accepted_ids: ['batch-claude'], rejected_ids: [] });
      expect((await record('batch-claude')).record_deletion).toBe('pending');
      expect((await record('batch-codex')).record_deletion).toBe('pending');
      expect(savedTabs()).toEqual(tabs.terminalInstances);
      expect(kill).not.toHaveBeenCalled();
      finish();
      await vi.waitFor(async () => expect((await record('batch-codex')).record_deletion).toBe('failed'));
      expect(sessionManager.getSession('batch-claude')).toBeNull();
      expect(savedTabs()).toEqual([{ id: 'batch-codex' }]);
      await vi.waitFor(() => expect(sessionManager.getSession('batch-project-two')).toBeNull());
      expect(events.map(event => ({ ...event, data: JSON.parse(event.data || '{}') }))).toMatchObject([
        { session_id: 'batch-claude', project_id: 'project-1', data: { user_id: ownerId, state: 'deleted', project_pending: true } },
        { session_id: 'batch-codex', project_id: 'project-1', data: { user_id: ownerId, state: 'failed', project_pending: false } },
        { session_id: 'batch-project-two', project_id: 'project-2', data: { user_id: ownerId, state: 'deleted', project_pending: false } },
      ]);
      expect((await request(['batch-codex'])).statusCode).toBe(202);
      await vi.waitFor(() => expect(sessionManager.getSession('batch-codex')).toBeNull());
      expect(codexCleanup).toHaveBeenCalledTimes(2);
      expect(savedTabs()).toEqual([]);
      for (const id of ['batch-unselected', 'batch-active', 'batch-other-owner']) expect(sessionManager.getSession(id)).not.toBeNull();
    } finally {
      unsubscribe();
      finish();
    }
  });

  it.each([
    { count: 172, backlog: 91, accepted: 172 },
    { count: 1000, backlog: 1000, accepted: 1000 },
    { count: 1000, backlog: 1100, accepted: 900 },
  ])('accepts $accepted of $count selected records with $backlog pending', async ({ count, backlog, accepted }) => {
    const db = getDb();
    const insert = db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
      VALUES(?,'project-1','Work','completed','session',?,?)`);
    const addPending = db.prepare("INSERT INTO session_record_deletions(session_id,state) VALUES(?,'pending')");
    const selected = Array.from({ length: count }, (_, index) => `selected-${index}`);
    db.transaction(() => {
      for (let index = 0; index < backlog; index++) {
        const id = `backlog-${index}`;
        insert.run(id, 'codex', ownerId);
        addPending.run(id);
      }
      selected.forEach((id, index) => insert.run(id, index % 2 ? 'claude' : 'codex', ownerId));
    })();
    const cleanup = Promise.withResolvers<{ ok: boolean }>();
    const purge = vi.spyOn(sessionManager, 'purgeSessionRecord')
      .mockReturnValueOnce(cleanup.promise).mockResolvedValue({ ok: false });
    try {
      await app.ready();
      await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());
      const response = await app.inject({
        method: 'POST', url: '/api/sessions/records/ended', headers: { cookie: ownerCookie },
        payload: { project_id: 'project-1', session_ids: selected },
      });
      expect(response.statusCode).toBe(202);
      const result = response.json();
      expect(result).toEqual({ accepted_ids: selected.slice(0, accepted), rejected_ids: selected.slice(accepted) });
      expect(db.prepare("SELECT count(*) AS total FROM session_record_deletions WHERE state='pending'").get())
        .toEqual({ total: backlog + accepted });
    } finally {
      cleanup.resolve({ ok: false });
      await app.close();
    }
  });

  it('cleans up a queued history record when the saved project UI state is null', async () => {
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,created_by_user_id) VALUES('batch-legacy','project-1','Work','completed','claude',?)").run(ownerId);
    getDb().prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:project-1','null')").run(ownerId);
    const result = await app.inject({ method: 'POST', url: '/api/sessions/records/ended', headers: { cookie: ownerCookie },
      payload: { project_id: 'project-1', session_ids: ['batch-legacy'] } });
    expect(result.statusCode).toBe(202);
    await vi.waitFor(() => expect(sessionManager.getSession('batch-legacy')).toBeNull());
  });

  it.each(['claude','codex'])('resumes pending %s cleanup after startup', async agentId => {
    const id = 'interrupted-deletion';
    const native = '019ff001-3434-7434-8434-343434343434';
    await app.close();
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id) VALUES(?,'project-1','Work','cancelled',?,?,?)")
      .run(id,agentId,native,ownerId);
    getDb().prepare("INSERT INTO session_record_deletions(session_id,state) VALUES(?,'pending')").run(id);
    expect(await sessionManager.resumeSessionById(id)).toMatchObject({ok:false,error:'会话正在后台删除'});

    const adapter=getAgent(agentId);
    vi.spyOn(adapter.history.file!, 'locate').mockResolvedValue(null);
    if (adapter.statistics.facts?.preserveAccountUsage) vi.spyOn(adapter.statistics.facts,'preserveAccountUsage').mockResolvedValue();
    const purgeHistory=vi.spyOn(adapter.identity,'purgeHistory').mockResolvedValue();
    app = Fastify({logger:false});
    app.addHook('onRequest', authHook);
    await app.register(sessionRoutes,{prefix:'/api'});
    await app.ready();
    await vi.waitFor(()=>expect(sessionManager.getSession(id)).toBeNull());
    expect(purgeHistory).toHaveBeenCalledOnce();
    expect(getDb().prepare('SELECT 1 FROM session_record_deletions WHERE session_id=?').get(id)).toBeUndefined();
  });

  it('checks ownership before stopping, and retains the record if stopping fails',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('delete-running','project-1','Task','running','session','codex',?)").run(ownerId);
    const kill=vi.spyOn(sessionManager,'killSession').mockRejectedValue(new Error('stop unavailable'));
    expect((await app.inject({method:'DELETE',url:'/api/sessions/delete-running/record?stop=true',headers:{cookie:viewerCookie}})).statusCode).toBe(403);expect(kill).not.toHaveBeenCalled();
    expect((await app.inject({method:'DELETE',url:'/api/sessions/delete-running/record?stop=invalid',headers:{cookie:ownerCookie}})).statusCode).toBe(400);expect(kill).not.toHaveBeenCalled();
    const result=await app.inject({method:'DELETE',url:'/api/sessions/delete-running/record?stop=true',headers:{cookie:ownerCookie}});expect(result.statusCode).toBe(503);expect(result.json().error).toContain('记录已保留');expect(sessionManager.getSession('delete-running')?.status).toBe('running');
  });
  it('does not let a viewer kill another user\'s open tab', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('owner-session', 'project-1', 'Owner work', 'running', 'session', 'claude', ?)
    `).run(ownerId);
    const kill = vi.spyOn(sessionManager, 'killSession').mockResolvedValue(true);

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/sessions/owner-session',
      headers: { cookie: viewerCookie },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Session not found' });
    expect(kill).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT status FROM sessions WHERE id = ?').get('owner-session'))
      .toEqual({ status: 'running' });
  });

  it('still lets a user kill their own agent', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('own-session', 'project-1', 'Own work', 'running', 'session', 'claude', ?)
    `).run(ownerId);
    const kill = vi.spyOn(sessionManager, 'killSession').mockResolvedValue(true);

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/sessions/own-session',
      headers: { cookie: ownerCookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith('own-session');
  });

  it('does not expose the retired desktop-terminal pop-out action', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('own-session', 'project-1', 'Own work', 'running', 'session', 'claude', ?)
    `).run(ownerId);
    const response = await app.inject({ method: 'POST', url: '/api/sessions/own-session/pop-out', headers: { cookie: ownerCookie } });
    expect(response.statusCode).toBe(404);
    expect(response.json().message).toContain('not found');
    expect(getDb().prepare('SELECT status FROM sessions WHERE id = ?').get('own-session')).toEqual({ status: 'running' });
  });

  it.each(['completed', 'failed', 'cancelled'])('deletes an owned %s session and its saved history', async (status) => {
    getDb().prepare(`INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('delete-record', 'project-1', 'Ended work', ?, 'session', 'codex', ?)`).run(status, ownerId);
    getDb().prepare("INSERT INTO pty_output (session_id, seq, data) VALUES ('delete-record', 1, 'saved output')").run();
    getDb().prepare("INSERT INTO session_snapshots (session_id, rendered) VALUES ('delete-record', 'saved screen')").run();
    getDb().prepare("INSERT INTO events (session_id, type) VALUES ('delete-record', 'session_end')").run();
    const response = await app.inject({ method: 'DELETE', url: '/api/sessions/delete-record/record', headers: { cookie: ownerCookie } });
    expect(response.statusCode).toBe(200);
    for (const table of ['sessions', 'pty_output', 'session_snapshots', 'events']) {
      expect(getDb().prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
  });

  it.each(['running', 'pending', 'launching', 'detached', 'released'])('preserves %s sessions when record deletion is requested', async (status) => {
    getDb().prepare(`INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('active-record', 'project-1', 'Active work', ?, 'session', 'codex', ?)`).run(status, ownerId);
    const response = await app.inject({ method: 'DELETE', url: '/api/sessions/active-record/record', headers: { cookie: ownerCookie } });
    expect(response.statusCode).toBe(409);
    expect(getDb().prepare("SELECT status FROM sessions WHERE id = 'active-record'").get()).toEqual({ status });
  });

  it('does not let an administrator delete another user\'s session through the personal history API', async () => {
    getDb().prepare(`INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('other-record', 'project-1', 'Ended work', 'cancelled', 'session', 'codex', ?)`).run(ownerId);
    const response = await app.inject({ method: 'DELETE', url: '/api/sessions/other-record/record', headers: { cookie: viewerCookie } });
    expect(response.statusCode).toBe(403);
    expect(getDb().prepare("SELECT id FROM sessions WHERE id = 'other-record'").get()).toEqual({ id: 'other-record' });
  });

  it('bulk-deletes only the current user\'s ended records in the selected project', async () => {
    const insert = getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES (?, 'project-1', ?, ?, 'session', 'claude', ?)
    `);
    insert.run('owner-ended', 'Finished owner work', 'completed', ownerId);
    insert.run('owner-running', 'Active owner work', 'running', ownerId);
    const viewer = getDb().prepare('SELECT id FROM users WHERE username = ?').get('kill-viewer') as { id: string };
    insert.run('viewer-ended', 'Finished viewer work', 'cancelled', viewer.id);
    getDb().prepare(`
      INSERT INTO session_snapshots (session_id, rendered) VALUES ('owner-ended', 'saved screen')
    `).run();
    getDb().prepare(`
      INSERT INTO events (session_id, type) VALUES ('owner-ended', 'session_end')
    `).run();

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/sessions/records/ended?project_id=project-1',
      headers: { cookie: ownerCookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, deleted: 1, failed: 0 });
    expect(getDb().prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual([
      { id: 'owner-running' },
      { id: 'viewer-ended' },
    ]);
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM session_snapshots').get()).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM events').get()).toEqual({ count: 0 });
  });

  it.each(['completed', 'failed', 'cancelled'])('closes an ended %s session idempotently without signalling its historical PID', async (status) => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id, pid)
      VALUES ('ended-session', 'project-1', 'Finished work', ?, 'session', 'codex', ?, ?)
    `).run(status, ownerId, process.pid);
    getDb().prepare("INSERT INTO pty_output (session_id, seq, data) VALUES ('ended-session', 1, 'buffer')").run();
    const signal = vi.spyOn(process, 'kill');
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.inject({ method: 'DELETE', url: '/api/sessions/ended-session', headers: { cookie: ownerCookie } });
      expect(response.statusCode).toBe(200);
    }
    expect(signal).not.toHaveBeenCalled();
    expect(getDb().prepare("SELECT pid, status FROM sessions WHERE id = 'ended-session'").get()).toEqual({ pid: null, status });
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM pty_output WHERE session_id = 'ended-session'").get()).toEqual({ count: 0 });
  });
  it('rejects stale browser automatic-resume requests without starting a process', async () => {
    getDb().prepare(`INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('resume-session','project-1','work','failed','session','codex',?)`).run(ownerId);
    const resume = vi.spyOn(getAgent('codex').launch, 'prepare');
    const response = await app.inject({ method: 'POST', url: '/api/sessions/resume-session/resume',
      headers: { cookie: ownerCookie }, payload: { automatic: true } });
    expect(response.statusCode).toBe(409); expect(resume).not.toHaveBeenCalled();
  });

  it('allows an explicit Resume action through the existing permission checks', async () => {
    getDb().prepare(`INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('resume-session','project-1','work','failed','session','codex',?)`).run(ownerId);
    const resume = vi.spyOn(sessionManager, 'resumeSessionById').mockResolvedValue({ ok: true });
    const response = await app.inject({ method: 'POST', url: '/api/sessions/resume-session/resume',
      headers: { cookie: ownerCookie }, payload: {} });
    expect(response.statusCode).toBe(200); expect(resume).toHaveBeenCalledWith('resume-session');
  });

});

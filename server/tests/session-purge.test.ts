import { createSessionRecordDeletionWorker } from '../src/services/session-record-deletion.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db/index.js';
import {
  markSessionCancelledIfProcessBearing,
  purgeSessionRecord,
} from '../src/services/session-manager.js';
import { createTestDatabase } from './helpers/database.js';
import { codexAdapter } from '../src/services/agents/codex/adapter.js';
import { purgeCodexHistory } from '../src/services/agents/codex/identity.js';
import * as stream from '../src/services/agents/codex/stream.js';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { join } from 'path';
import { tmpdir } from 'os';
import { WebSocketServer } from 'ws';
import { managedCodexSocket } from '../src/services/agents/codex/provider-config.js';
import { writeAgentManagement } from '../src/services/agents/management-store.js';

let cleanup: (() => void) | undefined;
afterEach(() => { vi.restoreAllMocks(); cleanup?.(); });

describe('session record purge safety', () => {
  it('persists the failure stage and retries a transient failure without blocking another job', async () => {
    cleanup = createTestDatabase().cleanup;
    const db = getDb();
    for (const id of ['a','b']) {
      db.prepare("INSERT INTO sessions(id,task,status) VALUES(?,'','cancelled')").run(id);
    }
    const log = vi.fn();
    const calls: string[] = [];
    const worker = createSessionRecordDeletionWorker(async id => {
      calls.push(id);
      if (calls.length === 1) return {ok:false, error:'fixture sensitive message', stage:'native', code:'EBUSY'};
      db.prepare('DELETE FROM sessions WHERE id=?').run(id);
      return {ok:true};
    }, log);
    try {
      worker.enqueue('a');
      worker.enqueue('b');
      await vi.waitFor(() => expect(calls).toEqual(['a','b']));
      expect(db.prepare("SELECT last_error FROM session_record_deletions WHERE session_id='a'").pluck().get()).toContain('EBUSY');
      expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive');
      await vi.waitFor(() => expect(calls).toEqual(['a','b','a']), {timeout:3000});
      expect(db.prepare('SELECT * FROM session_record_deletions').all()).toEqual([]);
    } finally { await worker.close(); }
  });

  it('keeps the retry limit and platform-only scope across restarts and manual retries', async () => {
    cleanup = createTestDatabase().cleanup;
    const db = getDb();
    db.prepare("INSERT INTO sessions(id,task,status) VALUES('retry','','failed')").run();
    db.prepare(`INSERT INTO session_record_deletions(session_id,state,attempts,platform_only)
      VALUES('retry','pending',2,1)`).run();
    const read = db.prepare("SELECT state,attempts,platform_only,last_error FROM session_record_deletions WHERE session_id='retry'");
    const purge = vi.fn(async () => ({ok:false, stage:'files' as const, code:'EBUSY'}));
    const worker = createSessionRecordDeletionWorker(purge, vi.fn());
    try {
      worker.start();
      await vi.waitFor(() => expect(read.get()).toEqual({
        state:'failed', attempts:3, platform_only:1, last_error:'清理归档文件失败（EBUSY）',
      }));
      expect(purge).toHaveBeenCalledOnce();
      expect(worker.enqueue('retry',true)).toBe(true);
      expect(read.get()).toEqual({state:'pending',attempts:0,platform_only:1,last_error:null});
    } finally { await worker.close(); }
  });

  it('cleans an external Provider in the same default directory as its launcher', async () => {
    const database=createTestDatabase();
    cleanup=database.cleanup;
    vi.stubEnv('HOME',database.dir);
    const id='019ff001-3434-7434-8434-343434343434';
    const folder=join(database.dir,'.codex-fixture','sessions');
    mkdirSync(folder,{recursive:true});
    const path=join(folder,`rollout-${id}.jsonl`);
    writeFileSync(path,'fixture');
    writeAgentManagement('codex',{defaults:{},providers:[{id:'fixture',kind:'responses',name:'Fixture',enabled:true,fields:{}}]});
    vi.spyOn(stream,'withCodexConnection').mockRejectedValue(Error('offline'));
    try {
      await purgeCodexHistory({session:{agent_environment_id:'provider:fixture'},nativeId:id});
      expect(()=>readFileSync(path)).toThrow(/ENOENT/);
    } finally {vi.unstubAllEnvs();}
  });

  it('sends each thread deletion only to the session’s bound Codex engine', async () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    const nativeHome = join(database.dir, 'native');
    const providerHome = join(database.dir, 'provider');
    const nativeSocket = join(database.dir, 'native.sock');
    const providerSocket = managedCodexSocket('fixture');
    mkdirSync(join(database.dir, 'codex-providers'));
    vi.stubEnv('CODEX_HOME', nativeHome);
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', nativeSocket);
    writeAgentManagement('codex', { defaults: {}, providers: [
      { id: 'fixture', name: 'Fixture', kind: 'api', enabled: true, fields: { codexHome: providerHome, models: ['fixture-model'] } },
    ] });
    const sessions = [
      { id: 'native-history', nativeId: '019ff001-1111-7111-8111-111111111111', environment: 'native', home: nativeHome, socket: nativeSocket },
      { id: 'provider-history', nativeId: '019ff001-2222-7222-8222-222222222222', environment: 'provider:fixture', home: providerHome, socket: providerSocket },
    ];
    const calls: Array<{ environment: string; threadId: string }> = [];
    const close: Array<() => Promise<void>> = [];
    try {
      const insert = getDb().prepare(`
        INSERT INTO sessions (id, task, status, cli_type, mode, codex_session_id, agent_environment_id)
        VALUES (?, 'Fixture', 'cancelled', 'codex', 'runtime', ?, ?)
      `);
      for (const session of sessions) {
        const dir = join(session.home, 'sessions');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `rollout-${session.nativeId}.jsonl`), '{}\n');
        insert.run(session.id, session.nativeId, session.environment);
        const server = createServer();
        const wss = new WebSocketServer({ server });
        close.push(async () => {
          for (const client of wss.clients) client.terminate();
          await new Promise<void>(resolve => wss.close(() => resolve()));
          await new Promise<void>(resolve => server.close(() => resolve()));
        });
        wss.on('connection', socket => socket.on('message', raw => {
          const request = JSON.parse(raw.toString());
          if (request.id === undefined) return;
          if (request.method === 'thread/delete') calls.push({ environment: session.environment, threadId: request.params.threadId });
          socket.send(JSON.stringify({ id: request.id, result: request.method === 'thread/list' ? {data:[]} : {} }));
        }));
        await new Promise<void>((resolve, reject) => server.once('error', reject).listen(session.socket, resolve));
      }
      vi.spyOn(codexAdapter.history.file!, 'locate').mockResolvedValue(null);
      vi.spyOn(codexAdapter.statistics.facts!, 'preserveAccountUsage').mockResolvedValue();

      for (const session of sessions) {
        await expect(purgeSessionRecord(session.id)).resolves.toEqual({ ok: true });
        expect(getDb().prepare('SELECT id FROM sessions WHERE id=?').get(session.id)).toBeUndefined();
        expect(() => readFileSync(join(session.home, 'sessions', `rollout-${session.nativeId}.jsonl`))).toThrow();
      }
      expect(calls).toEqual(sessions.map(session => ({ environment: session.environment, threadId: session.nativeId })));
    } finally {
      vi.unstubAllEnvs();
      await Promise.all(close.map(stop => stop()));
    }
  });

  it('flushes verified descendants before cascading thread deletion and retains originals on collection failure', async () => {
    const database=createTestDatabase();
    cleanup=database.cleanup;
    const home=join(database.dir,'codex-home'), dir=join(home,'sessions');
    mkdirSync(dir,{recursive:true});
    vi.stubEnv('CODEX_HOME',home);
    const root='019ff001-9999-7999-8999-999999999999', child='019ff001-9999-7999-8999-999999999998';
    const file=join(dir,'rollout-'+root+'.jsonl'), childFile=join(dir,'rollout-'+child+'.jsonl');
    writeFileSync(file,'{}\n');
    writeFileSync(childFile,[
      {type:'session_meta',ordinal:0,payload:{id:child,source:{subagent:{thread_spawn:{parent_thread_id:root}}},subagent_history_start_ordinal:2}},
      {type:'session_meta',ordinal:1,payload:{id:root}},
      {type:'token_usage_record',ordinal:2,timestamp:'2026-12-23T01:32:00Z',payload:{response_id:'new',turn_id:'t',model:'gpt-6.2-sol',
        usage:{input_tokens:90,cached_input_tokens:80,output_tokens:10,reasoning_output_tokens:1,total_tokens:100}}},
    ].map(row=>JSON.stringify(row)+'\n').join(''));
    const context={session:{agent_environment_id:'native'},nativeId:root};
    const preserved=vi.spyOn(codexAdapter.statistics.facts!,'preserveAccountUsage')
      .mockRejectedValueOnce(Error('ledger unavailable')).mockResolvedValue();
    const deleted=vi.fn();
    const request=vi.fn(async(method:string,params:any)=>{
      if(method==='thread/list') return params.cursor
        ? {data:[{id:child,parentThreadId:root,status:{type:'idle'}}]}
        : {data:[{id:'unrelated',parentThreadId:'other'}],nextCursor:'page2'};
      if(method==='thread/delete') {
        deleted(getDb().prepare('SELECT SUM(total_tokens) FROM statistics_receipts WHERE inherited IS NOT 1').pluck().get());
        rmSync(childFile);
      }
      return {};
    });
    vi.spyOn(stream,'withCodexConnection').mockImplementation(async action=>action(request as never,{userAgent:null}));
    try {
      await expect(purgeCodexHistory(context)).rejects.toThrow('ledger unavailable');
      expect(deleted).not.toHaveBeenCalled();
      expect(readFileSync(file,'utf8')).toBe('{}\n');
      await purgeCodexHistory(context);
      expect(deleted).toHaveBeenCalledWith(100);
      expect(preserved.mock.calls.map(([ctx])=>ctx.nativeId)).toEqual([child,child]);
      expect(getDb().prepare('SELECT parent_native_id FROM statistics_native_parents').pluck().get()).toBe(root);
    } finally { vi.unstubAllEnvs(); }
  });

  it('deletes the native thread before removing an ended Codex record', async () => {
    ({ cleanup } = createTestDatabase());
    const home=join(tmpdir(),'codex-purge-'+Math.random().toString(36).slice(2));
    mkdirSync(join(home,'sessions'),{recursive:true});
    const file=join(home,'sessions','rollout-019ff001-9999-7999-8999-999999999999.jsonl');
    writeFileSync(file,'{}\n');
    vi.stubEnv('CODEX_HOME',home);
    const request=vi.fn().mockResolvedValue({data:[]});
    const connection=vi.spyOn(stream,'withCodexConnection').mockImplementation(async action=>action(request as never,{userAgent:null}));
    try {
      await purgeCodexHistory({session:{agent_environment_id:'native'},nativeId:'019ff001-9999-7999-8999-999999999999'});
      expect(request).toHaveBeenCalledWith('thread/delete',{threadId:'019ff001-9999-7999-8999-999999999999'});
      expect(connection).toHaveBeenCalledOnce();
      expect(()=>readFileSync(file)).toThrow();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home,{recursive:true,force:true});
    }
  });
  it.each(['launching', 'released'])('refuses to purge a %s session that may still own a process', async (status) => {
    ({ cleanup } = createTestDatabase());
    getDb().prepare(`
      INSERT INTO sessions (id, task, status, cli_type, mode)
      VALUES (?, 'Terminal', ?, 'claude', 'terminal')
    `).run(`session-${status}`, status);

    expect(await purgeSessionRecord(`session-${status}`)).toEqual({
      ok: false,
      error: 'Stop the session before deleting it',
    });
    expect(getDb().prepare('SELECT status FROM sessions WHERE id = ?').get(`session-${status}`))
      .toEqual({ status });
  });

  it.each(['launching', 'released'])('force-cancels the %s state used by kill timeout recovery', (status) => {
    ({ cleanup } = createTestDatabase());
    getDb().prepare(`
      INSERT INTO sessions (id, task, status, cli_type, mode)
      VALUES (?, 'Terminal', ?, 'claude', 'terminal')
    `).run(`kill-${status}`, status);

    expect(markSessionCancelledIfProcessBearing(`kill-${status}`)).toBe(true);
    expect(getDb().prepare('SELECT status FROM sessions WHERE id = ?').get(`kill-${status}`))
      .toEqual({ status: 'cancelled' });
  });

  it('keeps the platform history row when deleting the Codex source rollout fails', async () => {
    ({ cleanup } = createTestDatabase());
    getDb().prepare(`
      INSERT INTO sessions (id, task, status, cli_type, mode, codex_session_id, agent_environment_id)
      VALUES ('codex-history', 'Codex history', 'cancelled', 'codex', 'runtime', '019ff001-9999-7999-8999-999999999999', 'provider:xindu')
    `).run();
    vi.spyOn(codexAdapter.identity, 'purgeHistory').mockRejectedValue(new Error('source unavailable'));
    vi.spyOn(codexAdapter.history.file!, 'locate').mockResolvedValue(null);
    vi.spyOn(codexAdapter.statistics.facts!, 'preserveAccountUsage').mockResolvedValue();

    await expect(purgeSessionRecord('codex-history')).resolves.toEqual({
      ok: false,
      error: '删除会话原始历史失败：source unavailable',
    });
    expect(getDb().prepare('SELECT id FROM sessions WHERE id=?').get('codex-history')).toEqual({ id: 'codex-history' });
  });

  it('keeps shared native history until the last ended binding is deleted', async () => {
    ({ cleanup } = createTestDatabase());
    const add = getDb().prepare(`INSERT INTO sessions (id,task,status,cli_type,mode,native_session_id)
      VALUES (?, 'History', 'cancelled', 'codex', 'session', '019ff001-9999-7999-8999-999999999999')`);
    add.run('old-copy');
    add.run('remaining');
    const purge = vi.spyOn(codexAdapter.identity, 'purgeHistory').mockResolvedValue();
    vi.spyOn(codexAdapter.history.file!, 'locate').mockResolvedValue(null);
    vi.spyOn(codexAdapter.statistics.facts!, 'preserveAccountUsage').mockResolvedValue();
    const first = purgeSessionRecord('old-copy', {background:true});
    expect(await purgeSessionRecord('remaining', {background:true})).toMatchObject({ok:false,code:'EBUSY'});
    expect(await first).toEqual({ok:true});
    expect(purge).not.toHaveBeenCalled();
    expect(await purgeSessionRecord('remaining', {background:true})).toEqual({ok:true});
    expect(purge).toHaveBeenCalledOnce();
  });

  it('purges the Codex rollout before removing the platform history row', async () => {
    ({ cleanup } = createTestDatabase());
    getDb().prepare(`
      INSERT INTO sessions (id, task, status, cli_type, mode, codex_session_id, agent_environment_id)
      VALUES ('codex-history', 'Codex history', 'cancelled', 'codex', 'runtime', '019ff001-9999-7999-8999-999999999999', 'provider:xindu')
    `).run();
    const purge = vi.spyOn(codexAdapter.identity, 'purgeHistory').mockResolvedValue();
    vi.spyOn(codexAdapter.history.file!, 'locate').mockResolvedValue(null);
    const preserve=vi.spyOn(codexAdapter.statistics.facts!, 'preserveAccountUsage').mockImplementation(async()=>{
      expect(purge).not.toHaveBeenCalled();
    });

    await expect(purgeSessionRecord('codex-history')).resolves.toEqual({ ok: true });
    expect(purge).toHaveBeenCalledOnce();
    expect(preserve).toHaveBeenCalledOnce();
    expect(getDb().prepare('SELECT id FROM sessions WHERE id=?').get('codex-history')).toBeUndefined();
  });
});

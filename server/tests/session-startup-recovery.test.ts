import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('child_process',async original=>({...await original<typeof import('child_process')>(),fork:vi.fn(()=>{throw Error('must not launch CLI')})}));
import { fork } from 'child_process';
import {detachManagedAgent,isManagedAgentActive} from '../src/services/agents/host.js';
import {getAgent} from '../src/services/agents/index.js';
import { getDb } from '../src/db/index.js';
import { cleanupStaleRunningSessions, recoverSessionOnAttach } from '../src/services/session-manager.js';
import { createTestDatabase } from './helpers/database.js';
let database: ReturnType<typeof createTestDatabase>;
const nativeId = '019f7f9d-6ad7-7110-8615-8410399fd932';
beforeEach(() => {
  vi.clearAllMocks(); database=createTestDatabase();
  getDb().prepare('INSERT INTO projects (id,name,path) VALUES (?,?,?)').run('project', 'Project', database.dir);
});
afterEach(()=>{detachManagedAgent('alive');vi.restoreAllMocks();database.cleanup();});
function session(id: string, status = 'running') {
  getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,cli_type,codex_session_id) VALUES (?,'project','old task',?,'codex',?)`).run(id, status, nativeId);
}
describe('manual-only recovery', () => {
  it('preserves history and native IDs without launching any of 19 stale direct sessions', async () => {
    for(let i=0;i<19;i++)session('stale-'+i,i?'running':'pending');
    getDb().exec("UPDATE sessions SET mode='terminal',agent_session_host='terminal'");
    await cleanupStaleRunningSessions();
    expect(fork).not.toHaveBeenCalled();
    expect(getDb().prepare("SELECT count(*) AS n FROM sessions WHERE status='failed' AND codex_session_id=?").get(nativeId)).toEqual({ n: 19 });
    expect(getDb().prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 1 });
  });
  it('attaches only the managed conversation with an identity',async()=>{
    session('alive');session('vanished');
    getDb().exec("UPDATE sessions SET codex_session_id=NULL WHERE id='vanished'");
    vi.spyOn(getAgent('codex').stream,'observe').mockReturnValue(Object.assign(()=>{},{respond:vi.fn()}));
    await cleanupStaleRunningSessions();
    expect(fork).not.toHaveBeenCalled();
    expect(isManagedAgentActive('alive')).toBe(true);
    expect(getDb().prepare('SELECT id,status FROM sessions ORDER BY id').all()).toEqual([
      {id:'alive',status:'running'},{id:'vanished',status:'failed'},
    ]);
  });
  it('does not start an ended conversation when its browser tab reconnects', async () => {
    session('ended', 'failed');
    expect(await recoverSessionOnAttach('ended')).toBe(false);
    expect(fork).not.toHaveBeenCalled();
    expect(getDb().prepare("SELECT status FROM sessions WHERE id='ended'").get()).toEqual({ status: 'failed' });
  });
  it('preserves sessions for agent adapters that are no longer installed', async () => {
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,cli_type,agent_id) VALUES ('legacy-dsh','project','old task','detached','dsh','dsh')`).run();
    await expect(cleanupStaleRunningSessions()).resolves.toBeUndefined();
    expect(getDb().prepare("SELECT status,agent_id FROM sessions WHERE id='legacy-dsh'").get()).toEqual({ status: 'detached', agent_id: 'dsh' });
    expect(fork).not.toHaveBeenCalled();
  });
});

import Fastify from 'fastify';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { createSession as createAgent } from '../src/services/session-manager.js';
import { settingsRoutes } from '../src/routes/settings.js';
import { agentDescriptors, getAgent } from '../src/services/agents/index.js';
import { managedBin } from '../src/services/agents/management-cli.js';
import { setUserRoles } from '../src/services/rbac.js';
import { createTestDatabase } from './helpers/database.js';

let app: ReturnType<typeof Fastify>;
let fixture: ReturnType<typeof createTestDatabase>;
let admin: { cookie: string }, member: { cookie: string }, memberId: string;
const url = '/api/settings/agent-programs';
const executable = (path: string, script: string) => writeFile(path, `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o700 });
const install = (id: string, headers = admin, payload = {}) => app.inject({
  method: 'POST', url: `${url}/${id}/install`, headers, payload,
});

const change = (id: string, action: 'update' | 'uninstall', scope = 'managed', headers = admin) => app.inject({
  method: 'POST', url: `${url}/${id}/${action}`, headers, payload: { scope },
});
async function program(id: string) {
  const response = await app.inject({ url, headers: admin });
  return response.json().programs.find((row: any) => row.agent.id === id);
}

beforeEach(async () => {
  fixture = createTestDatabase();
  const owner = createUser({ username: 'owner', password: 'password1', role: 'admin' });
  memberId = createUser({ username: 'reader', password: 'password2' }).id;
  admin = { cookie: `agentmanager_session=${createSession(owner.id)}` };
  member = { cookie: `agentmanager_session=${createSession(memberId)}` };
  app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(settingsRoutes, { prefix: '/api' });
  vi.stubEnv('PATH', fixture.dir);
  for (const key of ['OPENCODE', 'PI', 'DSH']) vi.stubEnv(`AGENTMANAGER_${key}_BIN`, '');
  vi.stubEnv('AGENTMANAGER_FREEHAND_HOME', join(fixture.dir, 'venv'));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const name = new URL(url).searchParams.get('text');
    const date = '2026-12-29T10:00:00.000Z';
    if (!name) return Response.json({ info: { name: 'freehand-ai', version: '0.2.2' }, urls: [{ upload_time_iso_8601: date }] });
    if (name === 'opencode-ai') throw Error('unreachable');
    return Response.json({ objects: [
      { package: { name: 'another', version: '9.9.9' } },
      { package: { name, version: '2.0.1', date } },
    ] });
  }));
});

afterEach(async () => {
  await app.close();
  fixture.cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('edits each launch executable independently and restores the adapter default on clear', async () => {
  const save = (settings: Record<string, unknown>, headers = admin) =>
    app.inject({ method: 'PUT', url: '/api/settings', headers, payload: { settings } });
  const initial = (await app.inject({ url: '/api/settings', headers: admin })).json().settings;
  const dir = join(fixture.dir, 'custom tools', 'bin');
  await mkdir(dir, { recursive: true });
  await executable(join(dir, 'python3'), 'exit 0');
  await writeFile(join(dir, '..', 'pyvenv.cfg'), 'home = /fixture');
  for (const id of ['opencode', 'deepseek', 'pi', 'freehand']) {
    const key = `session_${id}_command`;
    const entry = getAgent(id).management.program!;
    const original = entry.command();
    const path = join(dir, id);
    await executable(path, 'echo 1.4.3');
    expect(initial[key]).toBe('');
    expect((await save({ [key]: path }, member)).statusCode).toBe(403);
    expect((await save({ [key]: path })).json().settings[key]).toBe(path);
    expect(entry.command()).toBe(path);
    expect(await program(id)).toMatchObject({ version: '1.4.3', scope: null, executable: { defaultCommand: original } });
    expect((await app.inject({ url: '/api/settings', headers: admin })).json().settings[key]).toBe(path);
    expect((await save({ [key]: '' })).json().settings[key]).toBe('');
    expect(entry.command()).toBe(original);
  }
  for (const value of ['bad\ncommand', 5, '../pi', 'pi --version', 'missing', dir]) {
    expect((await save({ session_pi_command: value, app_theme: 'light' })).statusCode).toBe(400);
  }
  expect((await save({ session_freehand_command: join(dir, 'pi') })).statusCode).toBe(400);
  expect((await app.inject({ url: '/api/settings', headers: admin })).json().settings.app_theme).toBe('midnight');
});

it('reads installed, missing and failed programs independently of login and release availability', async () => {
  await mkdir(managedBin(), { recursive: true });
  await executable(join(managedBin(), 'pi'), 'echo 1.12.0');
  await executable(join(fixture.dir, 'opencode'), 'echo 1.19.5');
  await executable(join(fixture.dir, 'dsh'), 'echo 0.4.0-rc.1');
  await executable(join(fixture.dir, 'claude'), 'echo private-diagnostic >&2; exit 1');
  const res = await app.inject({ url, headers: member });
  expect(res.statusCode).toBe(200);
  expect(res.body).not.toContain('private-diagnostic');
  const { programs } = res.json();
  expect(programs.map((row: any) => row.agent.id)).toEqual(agentDescriptors().map(agent => agent.id));
  expect(programs).toMatchObject([
    { status: 'missing', version: null, latestVersion: '2.0.1', publishedAt: '2026-12-29T10:00:00.000Z' },
    { status: 'error', version: null },
    { status: 'installed', version: '1.19.5', latestVersion: null, publishedAt: null },
    { status: 'installed', version: '0.4.0-rc.1' },
    { status: 'installed', version: '1.12.0' },
    { status: 'missing', installVersion: '0.2.1', latestVersion: '0.2.2' },
  ]);
  expect((await install('pi', member)).statusCode).toBe(403);
  setUserRoles(memberId, []);
  expect((await app.inject({ url, headers: member })).statusCode).toBe(403);
  expect((await app.inject({ url })).statusCode).toBe(401);
  expect((await install('invalid')).statusCode).toBe(400);
  expect((await install('pi', admin, { command: 'other' })).statusCode).toBe(400);
  expect((await change('pi', 'uninstall')).statusCode).toBe(409);
  expect((await change('opencode', 'update', 'global')).statusCode).toBe(409);
  for (const action of ['update', 'uninstall'] as const) {
    const payload = { scope: 'managed', path: '/other' };
    expect((await app.inject({ method: 'POST', url: `${url}/pi/${action}`, headers: admin, payload })).statusCode).toBe(400);
  }
});

it('publishes only verified installations, merges concurrent requests and retries failed installs safely', async () => {
  const npm = join(fixture.dir, 'npm');
  await executable(npm, `
    /bin/mkdir -p node_modules/.bin
    printf '#!/bin/sh\\necho private-diagnostic >&2\\nexit 1\\n' > node_modules/.bin/pi
    /bin/chmod +x node_modules/.bin/pi
  `);
  const failure = await install('pi');
  expect(failure.statusCode).toBe(502);
  expect(failure.body).not.toContain('private-diagnostic');
  expect(await readdir(join(fixture.dir, 'managed-tools'))).toEqual(['bin']);
  await executable(npm, `
    echo "$@" >> '${fixture.dir}/calls'
    /bin/mkdir -p node_modules/.bin
    case "$*" in
      *'@earendil-works/pi-coding-agent@latest'*) bin=pi ;;
      *'@openai/codex@latest'*) bin=codex ;;
      *'@anthropic-ai/claude-code@latest'*) bin=claude ;;
      *'opencode-ai@latest'*) bin=opencode ;;
      *'@deepseek-ai/dsh@latest node@24'*) bin=dsh; /bin/ln -s /bin/sh node_modules/.bin/node ;;
      *) exit 2 ;;
    esac
    printf '#!/bin/sh\\necho 2.0.1\\n' > node_modules/.bin/$bin
    /bin/chmod +x node_modules/.bin/$bin
  `);
  const responses = await Promise.all(['pi', 'pi', 'codex', 'claude', 'opencode', 'deepseek'].map(id => install(id)));
  for (const result of responses) expect(result.json()).toEqual({ status: 'installed', version: '2.0.1' });
  expect((await install('pi')).statusCode).toBe(200);
  expect((await readFile(join(fixture.dir, 'calls'), 'utf8')).trim().split('\n')).toHaveLength(5);
  const { programs } = (await app.inject({ url, headers: member })).json();
  for (const row of programs.slice(0, 5)) {
    expect(row).toMatchObject({ status: 'installed', version: '2.0.1', scope: 'managed', canUpdate: false });
    expect((await change(row.agent.id, 'uninstall')).json()).toEqual({ status: 'missing', version: null });
  }
  expect(await readdir(join(fixture.dir, 'managed-tools'))).toEqual(['bin']);
});

it('installs the supported Python release in an independent environment and preserves configured paths', async () => {
  vi.stubEnv('AGENTMANAGER_PI_BIN', join(fixture.dir, 'custom-pi'));
  expect((await install('pi')).statusCode).toBe(409);
  await executable(join(fixture.dir, 'uv'), `
    if [ "$1" = venv ]; then /bin/mkdir bin; exit 0; fi
    if [ "$5" = 'freehand-ai==0.2.2' ]; then
      printf '#!/bin/sh\\necho freehand 0.2.2\\n' > bin/freehand
      /bin/chmod +x bin/freehand
      exit 0
    fi
    [ "$5" = 'freehand-ai==0.2.1' ]
    printf '#!/bin/sh\\necho freehand 0.2.1\\n' > bin/freehand
    /bin/chmod +x bin/freehand
  `);
  expect((await install('freehand')).json()).toEqual({ status: 'installed', version: '0.2.1' });
  const { programs } = (await app.inject({ url, headers: member })).json();
  expect(programs.find((item: any) => item.agent.id === 'freehand')).toMatchObject({ status: 'installed', version: '0.2.1', canUpdate: true });
  expect((await change('freehand', 'update')).json()).toEqual({ status: 'installed', version: '0.2.2' });
  expect((await change('freehand', 'uninstall')).json()).toEqual({ status: 'missing', version: null });
});

it('closes the installer process group before cleaning an interrupted installation', async () => {
  const marker = join(fixture.dir, 'started');
  await executable(join(fixture.dir, 'npm'), `echo $$ > '${marker}'
exec /bin/sleep 20`);
  const request = install('pi').then(result => result.statusCode);
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toMatch(/^\d+/), { timeout: 4000 });
  const blocked = await app.inject({ method: 'PUT', url: '/api/settings', headers: admin, payload: { settings: { session_pi_command: '' } } });
  expect(blocked.statusCode).toBe(409);
  const pid = Number(await readFile(marker, 'utf8'));
  await app.close();
  expect(await request).toBe(502);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await readdir(join(fixture.dir, 'managed-tools'))).toEqual(['bin']);
});

it('updates only to a higher verified version, protects live bindings and cleans up managed programs', async () => {
  const npm = join(fixture.dir, 'npm');
  const publish = (version: string) => executable(npm, `
    /bin/mkdir -p node_modules/.bin
    printf '#!/bin/sh\\necho ${version}\\n' > node_modules/.bin/pi
    /bin/chmod +x node_modules/.bin/pi
  `);
  await publish('2.0.1-rc.10');
  await install('pi');
  expect(await program('pi')).toMatchObject({ scope: 'managed', canUpdate: true, inUse: false });
  for (const action of ['update', 'uninstall'] as const) {
    expect((await change('pi', action, 'managed', member)).statusCode).toBe(403);
    expect((await change('pi', action, 'global')).statusCode).toBe(409);
  }
  const session = createAgent('', 'test', undefined, 'pi');
  expect(await program('pi')).toMatchObject({ inUse: true, canUpdate: true });
  expect((await change('pi', 'uninstall')).statusCode).toBe(409);
  await publish('2.0.0');
  expect((await change('pi', 'update')).statusCode).toBe(502);
  expect(await program('pi')).toMatchObject({ version: '2.0.1-rc.10' });
  await publish('2.0.1');
  expect((await change('pi', 'update')).json()).toMatchObject({ status: 'installed', version: '2.0.1' });
  expect(await program('pi')).toMatchObject({ canUpdate: false });
  expect((await change('pi', 'update')).statusCode).toBe(409);
  getDb().prepare("UPDATE sessions SET status='completed' WHERE id=?").run(session.id);
  getDb().prepare(`INSERT INTO platform_ai_conversations(id, user_id, external_user_id, external_chat_id, session_id)
    VALUES('chat', ?, 'external', 'chat', ?)`).run(memberId, session.id);
  expect((await change('pi', 'uninstall')).statusCode).toBe(409);
  getDb().prepare('DELETE FROM platform_ai_conversations WHERE id=?').run('chat');
  getDb().prepare(`INSERT INTO user_ui_state(user_id,key,value) VALUES(?, 'project:fixture', ?)`)
    .run(memberId, JSON.stringify({ terminalInstances: [{ id: session.id }] }));
  expect((await change('pi', 'uninstall')).statusCode).toBe(409);
  getDb().prepare(`DELETE FROM user_ui_state WHERE user_id=? AND key='project:fixture'`).run(memberId);
  expect((await change('pi', 'uninstall')).json()).toMatchObject({ status: 'missing', version: null });
  expect(await readdir(join(fixture.dir, 'managed-tools'))).toEqual(['bin']);
});

it('recognizes a global npm package, checks numeric rc ordering and blocks competing launches during uninstall', async () => {
  const prefix = join(fixture.dir, 'global');
  const dir = join(prefix, 'lib/node_modules/@deepseek-ai/dsh');
  await mkdir(dir, { recursive: true });
  await mkdir(join(prefix, 'bin'));
  vi.stubEnv('PATH', `${prefix}/bin:${fixture.dir}`);
  await symlink(join(dir, 'cli'), join(prefix, 'bin/dsh'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', bin: { dsh: 'cli' } }));
  vi.stubGlobal('fetch', async () => Response.json({ objects: [{ package: { name: '@deepseek-ai/dsh', version: '0.4.0-rc.10' } }] }));
  await executable(join(dir, 'cli'), 'echo 0.4.0-rc.11');
  expect(await program('deepseek')).toMatchObject({ canUpdate: false });
  expect((await change('deepseek', 'update', 'global')).statusCode).toBe(409);
  await executable(join(dir, 'cli'), 'echo 0.4.0-rc.2');
  expect(await program('deepseek')).toMatchObject({ scope: 'global', canUpdate: true });
  await executable(join(fixture.dir, 'npm'), `
    case "$*" in
      *'--global'*'--prefix ${prefix}'*'@deepseek-ai/dsh@0.4.0-rc.10') printf '#!/bin/sh\\necho 0.4.0-rc.10\\n' > '${dir}/cli' ;;
      uninstall*'--global'*'--prefix ${prefix}'*'@deepseek-ai/dsh')
        echo yes > '${fixture.dir}/started'
        /bin/sleep 0.4
        /bin/rm '${prefix}/bin/dsh' ;;
      *) exit 2 ;;
    esac`);
  expect((await change('deepseek', 'update', 'global')).json()).toMatchObject({ version: '0.4.0-rc.10' });
  const request = change('deepseek', 'uninstall', 'global').then(r => r.statusCode);
  await vi.waitFor(async () => expect(await readFile(join(fixture.dir, 'started'), 'utf8')).toContain('yes'));
  expect(() => createAgent('', 'test', undefined, 'deepseek')).toThrow(/卸载/);
  expect((await change('deepseek', 'update', 'global')).statusCode).toBe(409);
  expect(await request).toBe(200);
  expect(await program('deepseek')).toMatchObject({ status: 'missing' });
});

it('updates and removes only the requested package in a pre-existing Python environment and permits reinstall', async () => {
  const dir = join(fixture.dir, 'venv');
  await mkdir(join(dir, 'bin'), { recursive: true });
  await writeFile(join(dir, 'pyvenv.cfg'), 'venv');
  await executable(join(dir, 'bin/python3'), 'exit 1');
  await executable(join(dir, 'bin/freehand'), 'echo 0.2.1');
  await executable(join(fixture.dir, 'uv'), `
    [ "$4" = '${dir}/bin/python3' ]
    if [ "$2" = uninstall ]; then
      [ "$5" = freehand-ai ]
      /bin/rm bin/freehand
      exit 0
    fi
    printf '#!/bin/sh\\necho %s\\n' "\${5#freehand-ai==}" > bin/freehand
    /bin/chmod +x bin/freehand
  `);
  expect(await program('freehand')).toMatchObject({ scope: 'environment', canUpdate: true });
  expect((await change('freehand', 'update', 'environment')).json()).toMatchObject({ version: '0.2.2' });
  expect((await change('freehand', 'uninstall', 'environment')).json()).toMatchObject({ status: 'missing' });
  expect(await readFile(join(dir, 'pyvenv.cfg'), 'utf8')).toBe('venv');
  expect((await install('freehand')).json()).toMatchObject({ version: '0.2.1' });
});

it('removes a legacy local package and its dangling bin link, preserving adjacent packages', async () => {
  const dir = join(fixture.dir, 'managed-tools');
  const pkg = join(dir, 'node_modules/@earendil-works/pi-coding-agent');
  await mkdir(pkg, { recursive: true });
  await mkdir(managedBin());
  await mkdir(join(dir, 'node_modules/.bin'));
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: 'cli' } }));
  await executable(join(pkg, 'cli'), 'echo 1.9.0');
  await symlink(join(pkg, 'cli'), join(dir, 'node_modules/.bin/pi'));
  await symlink('../node_modules/.bin/pi', join(managedBin(), 'pi'));
  await executable(join(managedBin(), 'other'), 'echo 1');
  await executable(join(fixture.dir, 'npm'), `
    [ "$1" = uninstall ]
    [ "$3" = '${dir}' ]
    /bin/rm node_modules/.bin/pi
  `);
  expect(await program('pi')).toMatchObject({ scope: 'local', canUpdate: true });
  expect((await change('pi', 'uninstall', 'local')).json()).toMatchObject({ status: 'missing' });
  expect(await readdir(managedBin())).toEqual(['other']);
});

it('accepts updates in the background, shares progress across clients and returns verified results without probing on each read', async () => {
  const npm = join(fixture.dir, 'npm');
  const publish = (version: string, delay = '') => executable(npm, `
    ${delay}
    /bin/mkdir -p node_modules/.bin
    printf '#!/bin/sh\\necho ${version}\\n' > node_modules/.bin/pi
    /bin/chmod +x node_modules/.bin/pi
  `);
  await publish('1.0.0');
  await install('pi');
  const headers = { ...admin, prefer: 'respond-async' };
  const start = () => change('pi', 'update', 'managed', headers);
  const progress = () => app.inject({ url: `${url}/progress`, headers: member });
  const current = async () => (await progress()).json().jobs.find((job: any) => job.agentId === 'pi');
  await publish('2.0.1', '/bin/sleep 0.6');
  const reply = await start();
  expect(reply.statusCode).toBe(202);
  const { job } = reply.json();
  expect(job).toMatchObject({ agentId: 'pi', action: 'update', state: 'running', stage: 'checking' });
  expect((await start()).json().job.id).toBe(job.id);
  expect((await change('pi', 'uninstall', 'managed', headers)).statusCode).toBe(409);
  await vi.waitFor(async () => expect(await current()).toMatchObject({ id: job.id, stage: 'applying', state: 'running' }));
  expect((await current()).elapsedMs).toBeGreaterThanOrEqual(0);
  await vi.waitFor(async () => expect(await current()).toMatchObject({ id: job.id, state: 'succeeded', version: '2.0.1' }), { timeout: 3000 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await program('pi')).toMatchObject({ version: '2.0.1', canUpdate: false });
  expect((await change('pi', 'update', 'managed', { ...member, prefer: 'respond-async' })).statusCode).toBe(403);
  setUserRoles(memberId, []);
  expect((await progress()).statusCode).toBe(403);
});

it('reports safe background failures, permits retry and drains detached work during shutdown', async () => {
  const npm = join(fixture.dir, 'npm');
  const headers = { ...admin, prefer: 'respond-async' };
  await executable(npm, 'echo private-diagnostic >&2; exit 1');
  const first = await install('pi', headers);
  expect(first.statusCode).toBe(202);
  await vi.waitFor(async () => {
    const response = await app.inject({ url: `${url}/progress`, headers: admin });
    expect(response.json().jobs).toMatchObject([{ id: first.json().job.id, state: 'failed', error: expect.stringContaining('安装') }]);
    expect(response.body).not.toContain('private-diagnostic');
  });
  const marker = join(fixture.dir, 'started');
  await executable(npm, `echo $$ > '${marker}'\nexec /bin/sleep 20`);
  expect((await install('pi', headers)).json().job.id).not.toBe(first.json().job.id);
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toMatch(/^\d+/));
  const pid = Number(await readFile(marker, 'utf8'));
  await app.close();
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await readdir(join(fixture.dir, 'managed-tools'))).toEqual(['bin']);
});

it('queues shared npm writes, rechecks usage at execution and lets independent installs finish', async () => {
  const headers = { ...admin, prefer: 'respond-async' };
  const prefix = join(fixture.dir, 'global');
  await mkdir(join(prefix, 'bin'), { recursive: true });
  vi.stubEnv('PATH', `${prefix}/bin:${fixture.dir}`);
  for (const [bin, name] of [['pi', '@earendil-works/pi-coding-agent'], ['dsh', '@deepseek-ai/dsh']]) {
    const dir = join(prefix, 'lib/node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, bin: { [bin]: 'cli' } }));
    await executable(join(dir, 'cli'), 'echo 1.0.0');
    await symlink(join(dir, 'cli'), join(prefix, 'bin', bin));
  }
  await executable(join(fixture.dir, 'npm'), `
    case "$*" in
      install*'--global'*)
        while [ ! -f '${fixture.dir}/release' ]; do /bin/sleep 0.05; done
        printf '#!/bin/sh\\necho 2.0.1\\n' > '${prefix}/lib/node_modules/@deepseek-ai/dsh/cli' ;;
      install*'@openai/codex@latest')
        /bin/mkdir -p node_modules/.bin
        printf '#!/bin/sh\\necho 2.0.1\\n' > node_modules/.bin/codex
        /bin/chmod +x node_modules/.bin/codex ;;
      *) exit 2 ;;
    esac`);
  expect((await change('deepseek', 'update', 'global', headers)).statusCode).toBe(202);
  expect((await change('pi', 'uninstall', 'global', headers)).json().job.stage).toBe('queued');
  expect((await install('codex')).statusCode).toBe(200);
  createAgent('', 'bound while queued', undefined, 'pi');
  await writeFile(join(fixture.dir, 'release'), 'ok');
  await vi.waitFor(async () => {
    const { jobs } = (await app.inject({ url: `${url}/progress`, headers: member })).json();
    expect(jobs).toContainEqual(expect.objectContaining({ agentId: 'deepseek', state: 'succeeded' }));
    expect(jobs).toContainEqual(expect.objectContaining({ agentId: 'pi', state: 'failed', error: expect.stringContaining('使用') }));
  });
});

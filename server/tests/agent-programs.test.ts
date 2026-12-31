import Fastify from 'fastify';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser } from '../src/auth.js';
import { settingsRoutes } from '../src/routes/settings.js';
import { agentDescriptors } from '../src/services/agents/index.js';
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
  expect(programs.slice(0, 5).every((row: any) => row.status === 'installed' && row.version === '2.0.1')).toBe(true);
});

it('installs the supported Python release in an independent environment and preserves configured paths', async () => {
  vi.stubEnv('AGENTMANAGER_PI_BIN', join(fixture.dir, 'custom-pi'));
  expect((await install('pi')).statusCode).toBe(409);
  await executable(join(fixture.dir, 'uv'), `
    if [ "$1" = venv ]; then /bin/mkdir bin; exit 0; fi
    [ "$5" = 'freehand-ai==0.2.1' ]
    printf '#!/bin/sh\\necho freehand 0.2.1\\n' > bin/freehand
    /bin/chmod +x bin/freehand
  `);
  expect((await install('freehand')).json()).toEqual({ status: 'installed', version: '0.2.1' });
  const { programs } = (await app.inject({ url, headers: member })).json();
  expect(programs.find((item: any) => item.agent.id === 'freehand')).toMatchObject({ status: 'installed', version: '0.2.1' });
});

it('closes the installer process group before cleaning an interrupted installation', async () => {
  const marker = join(fixture.dir, 'started');
  await executable(join(fixture.dir, 'npm'), `echo $$ > '${marker}'
exec /bin/sleep 20`);
  const request = install('pi').then(result => result.statusCode);
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toMatch(/^\d+/), { timeout: 4000 });
  const pid = Number(await readFile(marker, 'utf8'));
  await app.close();
  expect(await request).toBe(502);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await readdir(join(fixture.dir, 'managed-tools'))).toEqual(['bin']);
});

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { getDb } from '../src/db/index.js';
import { createUser } from '../src/auth.js';
import { agentContext, getAgent } from '../src/services/agents/index.js';
import { freehand } from '../src/services/agents/freehand/driver.js';
import { sessionPlatformTools } from '../src/services/agents/session.js';
import type { Interaction, Setup } from '../src/services/agents/stdio/protocol.js';
import { tabFileDirectory } from '../src/services/tab-storage.js';
import { createTestDatabase } from './helpers/database.js';

it('advertises only usable platform skill entries for filesystem-isolated engines', async () => {
  const db = createTestDatabase();
  try {
    const user = createUser({ username: 'fixture', password: 'password1', role: 'admin' }).id;
    getDb()
      .prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('example','Test',?,?)")
      .run(db.dir, user);
    getDb()
      .prepare(
        "INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('tab','example','','running','session','freehand',?)",
      )
      .run(user);
    const session = {
      id: 'tab',
      created_by_user_id: user,
      project_id: 'example',
      agent_id: 'freehand',
      mode: 'session' as const,
      status: 'running',
    };
    const catalog = (await sessionPlatformTools(session)).platformSkillInstructions!;
    expect(catalog).toContain('skill.read');
    expect(catalog).toContain('agent_manager MCP server via freehand mcp');
    expect(catalog).not.toContain('mcp tools agent_manager');
    expect(catalog).toContain('agents_tab_identity');
    for (const agent_id of ['freehand','opencode','deepseek','pi']) {
      getDb().prepare("UPDATE sessions SET cli_type=? WHERE id='tab'").run(agent_id);
      const instructions=(await sessionPlatformTools({...session,agent_id})).platformSkillInstructions;
      expect(instructions).toContain('无新增价值就不写');
      expect(instructions).toContain('knowledge-write.md');
    }
    expect(catalog).not.toMatch(/platform_skills\.py|entry: "/);
    expect(getAgent('freehand').descriptor.capabilities.questions).toBe(false);
    getDb().prepare("UPDATE sessions SET cli_type='opencode' WHERE id='tab'").run();
    const standard = (await sessionPlatformTools({ ...session, agent_id: 'opencode' }))
      .platformSkillInstructions!;
    expect(standard).toContain('platform_skills.py');
    expect(standard.length).toBeGreaterThan(catalog.length);
  } finally {
    db.cleanup();
  }
});

it('requires the correct ACP engine and load capability before resuming', async () => {
  for (const hello of [
    { agentInfo: { name: 'another' }, agentCapabilities: { loadSession: true } },
    { agentInfo: { name: 'freehand' }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
  ]) {
    const call = vi.fn().mockResolvedValue({ protocolVersion: 1, ...hello });
    await expect(freehand.start({ call } as never, { context: {}, remote: 'id' } as Setup)).rejects.toThrow(
      'ACP',
    );
    expect(call).toHaveBeenCalledOnce();
  }
});

it('runs an administrator’s own project on the host with a private bridge and no inherited tokens', async () => {
  const db = createTestDatabase();
  const project = join(db.dir, 'project');
  const home = join(db.dir, 'state');
  const venv = join(db.dir, 'runtime');
  const local = createServer(socket => socket.end('connected'));
  let program;
  try {
    for (const dir of [project, home, join(venv, 'bin')]) mkdirSync(dir, {recursive: true});
    symlinkSync(execFileSync('python3', ['-c', 'import sys;print(sys.executable)'], {encoding:'utf8'}).trim(), join(venv, 'bin/python3'));
    writeFileSync(join(venv, 'bin/freehand'), '');
    vi.stubEnv('AGENTMANAGER_FREEHAND_HOME', venv);
    vi.stubEnv('PRIVATE_SERVER_VALUE', 'hidden');
    const actor = createUser({username:'host-owner', password:'password1', role:'admin'}).id;
    getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('host','Host',?,?)").run(project,actor);
    const context = agentContext({id:'tab', agent_id:'freehand',project_id:'host',project_path:project,created_by_user_id:actor}, {actorUserId:actor});
    const mode = freehand.executionMode?.(context,actor);
    expect(mode).toBe('host');
    expect(freehand.executionMode?.(context,undefined)).toBe('sandbox');
    expect(freehand.executionMode?.({...context,sharedAccess:true},actor)).toBe('host');
    expect(freehand.executionMode?.({...context,session:{...context.session,private_knowledge_state:'isolated'}},actor)).toBe('sandbox');
    expect(freehand.executionMode?.({...context,projectPath:db.dir},actor)).toBe('sandbox');
    getDb().prepare("UPDATE projects SET owner_id=NULL WHERE id='host'").run();
    expect(freehand.executionMode?.(context,actor)).toBe('sandbox');
    getDb().prepare("UPDATE projects SET owner_id=? WHERE id='host'").run(actor);
    program = await freehand.program({context,home,executionMode:mode,env:{PATH:process.env.PATH},
      gateway:{model:'test',token:'model-fixture'},active:()=>false} as unknown as Setup);
    expect(program.command).toBe(join(realpathSync(venv),'bin/python3'));
    expect(JSON.stringify(program)).not.toMatch(/model-fixture|PRIVATE_SERVER_VALUE/);
    local.listen(0,'127.0.0.1');
    await once(local,'listening');
    const address = local.address();
    if (!address || typeof address === 'string') throw Error('Expected TCP fixture');
    const probe = await promisify(execFile)(program.command, ['-I','-B','-c',`
import os, socket, runpy
bridge = runpy.run_path(os.path.join(os.environ['AGENT_BRIDGE'], 'agent.py'))
client = bridge['BridgeConnection']('127.0.0.1',8123,timeout=2)
client.request('POST','/approve',b'{}')
print(client.getresponse().status)
with socket.create_connection(('127.0.0.1', ${address.port}), timeout=2) as sock:
    with open('../outside', 'wb') as file:
        file.write(sock.recv(32))
`], {cwd:project,env:program.env,timeout:5000});
    expect(probe.stdout.trim()).toBe('403');
    expect(readFileSync(join(db.dir,'outside'),'utf8')).toBe('connected');
  } finally {
    if (local.listening) await new Promise<void>(resolve=>local.close(()=>resolve()));
    await program?.dispose?.();
    vi.unstubAllEnvs();
    db.cleanup();
  }
});

// Inspect the actual sandbox launch and route through its private socket. No CLI
// is installed or executed, and the test never connects to an upstream model.
const mac = process.platform === 'darwin';
it.runIf(mac || (process.platform === 'linux' && existsSync('/usr/bin/bwrap')))(
  'isolates credentials, approvals and gateway lifetime',
  async () => {
    const db = createTestDatabase();
    const directory = (name: string) => {
      const path = join(db.dir, name);
      mkdirSync(path, { recursive: true });
      return path;
    };
    const home = directory('state');
    const venv = directory('runtime');
    writeFileSync(join(directory('runtime/bin'), 'freehand'), '');
    const python = mac
      ? execFileSync('python3', ['-I', '-B', '-c', 'import sys; print(sys.executable)'], {
          encoding: 'utf8',
        }).trim()
      : '/bin/bash';
    symlinkSync(python, join(venv, 'bin/python3'));
    vi.stubEnv('AGENTMANAGER_FREEHAND_HOME', venv);
    const workspace = realpathSync(mkdtempSync('/tmp/agentmanager-wt-'));
    const project = join(workspace, 'sample-app');
    const tree = join(workspace, 'sample-worktrees', 'task 1');
    const context = agentContext({ id: 'tab', agent_id: 'freehand', project_path: project });
    const ask = vi.fn((_id, item: Interaction) => item.reply!(item.answer({ decision: 'decline' })));
    let active = false;
    const setup = {
      context,
      home,
      env: {},
      events: { ask, cancelQuestion: vi.fn() },
      active: () => active,
      gateway: {
        chat: false,
        model: 'test',
        token: 'model-fixture',
        headers: { 'x-octo-runtime': 'runtime-fixture' },
      },
    } as unknown as Setup;
    let program;
    try {
      // A host checkout made before engine transfer. Keep both staged and untracked changes.
      const git = (...args: string[]) => execFileSync('git', ['-C', workspace, ...args], {
        env: { PATH: process.env.PATH, HOME: workspace, GIT_CONFIG_NOSYSTEM: '1' },
      });
      git('init', '-q', project);
      git('-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '-qm', 'base');
      git('-C', project, 'worktree', 'add', '-q', '-b', 'task', tree);
      writeFileSync(join(tree, 'staged'), 'staged');
      git('-C', tree, 'add', 'staged');
      writeFileSync(join(tree, 'draft'), 'draft');
      const sibling = join(workspace, 'sample-worktrees', 'unrelated');
      mkdirSync(sibling);
      writeFileSync(join(sibling, 'private'), 'private');
      const registry = join(project, '.git', 'worktrees');
      const claim = (id: string, target: string) => {
        const admin = join(registry, id);
        mkdirSync(admin);
        writeFileSync(join(admin, 'commondir'), '../..\n');
        writeFileSync(join(admin, 'gitdir'), join(target, '.git') + '\n');
        return admin;
      };
      claim('unrelated', sibling);
      writeFileSync(join(sibling, '.git'), 'gitdir: /unrelated/repo\n');
      claim('missing', join(workspace, 'gone'));
      const link = join(workspace, 'sample-worktrees', 'alias');
      symlinkSync(tree, link);
      claim('alias', link);
      const fake = join(workspace, 'sample-worktrees', 'fake');
      mkdirSync(fake);
      const file = join(workspace, 'backlink');
      writeFileSync(file, `gitdir: ${claim('fake', fake)}\n`);
      symlinkSync(file, join(fake, '.git'));
      await expect(
        freehand.program({ ...setup, context: { ...context, projectPath: db.dir } }),
      ).rejects.toThrow('平台数据');
      program = await freehand.program(setup);
      const grants = mac
        ? program.args.filter(value => /^WORKTREE_\d+=/.test(value)).map(value => value.slice(value.indexOf('=') + 1))
        : program.args.filter((_, i, args) => args[i - 1] === '--bind' && args[i + 1] === args[i]);
      expect(grants.filter(path => path.startsWith(workspace) && path !== project)).toEqual([tree]);
      expect(JSON.stringify(program)).not.toMatch(/model-fixture|runtime-fixture/);
      const dir = mac ? program.env.AGENT_BRIDGE : program.args[program.args.indexOf('/run/octo') - 1];
      const config = join(mac ? home : dir, 'config.json');
      expect(JSON.parse(readFileSync(config, 'utf8')).hooks.pre_bash).toHaveLength(1);
      if (mac) {
        expect(program.command).toBe('/usr/bin/sandbox-exec');
        const project = context.projectPath!;
        writeFileSync(join(home, 'private'), 'private');
        symlinkSync(join(home, 'private'), join(project, 'link'));
        const sandbox = program.args.slice(0, program.args.indexOf(join(realpathSync(venv), 'bin/python3')));
        const probe = spawnSync(
          program.command,
          [
            ...sandbox,
            '/bin/bash',
            '-c',
            `set -e
           echo ok > project-file
           echo ok > "$TMPDIR/file"
           echo ok > "$FREEHAND_HOME/sessions/file"
           if cat link || echo bad > "$FREEHAND_HOME/config.json" || cat "$FREEHAND_HOME/private"; then exit 1; fi
           cat project-file`,
          ],
          { cwd: project, env: program.env, encoding: 'utf8' },
        );
        expect(probe.status, probe.stderr).toBe(0);
        expect(probe.stdout.trim()).toBe('ok');
        const local = createServer((socket) => socket.end());
        local.listen(0, '127.0.0.1');
        await once(local, 'listening');
        try {
          const address = local.address();
          if (!address || typeof address === 'string') throw Error('Expected TCP fixture');
          const run = promisify(execFile);
          const probe = await run(
            program.command,
            [
              ...sandbox,
              python,
              '-I',
              '-B',
              '-c',
              `
import os, runpy, socket
bridge = runpy.run_path(os.path.join(os.environ['AGENT_BRIDGE'], 'agent.py'))
client = bridge['BridgeConnection']('127.0.0.1', 8123, timeout=2)
client.request('POST', '/approve', b'{}')
print(client.getresponse().status)
try:
    socket.create_connection(('127.0.0.1', ${address.port}), timeout=2)
except PermissionError:
    print('denied')
`,
            ],
            { cwd: project, env: program.env, timeout: 5000 },
          );
          expect(probe.stdout.trim()).toBe('403\ndenied');
        } finally {
          await new Promise<void>((resolve) => local.close(() => resolve()));
        }
      } else {
        expect(program.args).toContain('--unshare-all');
        const attachments = tabFileDirectory('tab', 'attachments');
        expect(existsSync(attachments)).toBe(true);
        const mount = program.args.indexOf(attachments);
        expect(program.args.slice(mount - 1, mount + 2)).toEqual(['--ro-bind', attachments, attachments]);
      }
      // Execute the real filesystem policy, not the ACP client or any model.
      const end = mac ? program.args.indexOf(join(realpathSync(venv), 'bin/python3')) : program.args.indexOf('--') + 1;
      const check = spawnSync(program.command, [
        ...program.args.slice(0, end), '/bin/bash', '-ec', `
          test "$(cat "$1/draft")" = draft
          test "$(git -C "$1" show :staged)" = staged
          git worktree list --porcelain | grep -Fx "worktree $1"
          if git worktree list --porcelain | grep -F -A3 "worktree $1" | grep '^prunable'; then exit 1; fi
          if cat "$2/private"; then exit 1; fi
          echo continued > "$1/continued"
        `, 'probe', tree, sibling,
      ], { env: program.env, cwd: project, encoding: 'utf8', timeout: 5000 });
      expect(check.status, check.stderr).toBe(0);
      expect(readFileSync(join(tree, 'continued'), 'utf8')).toBe('continued\n');
      const post = (path: string) =>
        new Promise((resolve, reject) => {
          request({ socketPath: join(dir, 'api.sock'), path, method: 'POST' }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
            .on('error', reject)
            .end(JSON.stringify({ command: 'pwd' }));
        });
      expect(await post('/approve')).toBe(403);
      expect(ask).not.toHaveBeenCalled();
      active = true;
      expect(await post('/approve')).toBe(403);
      expect(ask).toHaveBeenCalledOnce();
      expect(await post('/mcp')).toBe(403);
      expect(await post('/v1/chat/completions')).toBe(403);
      expect(await post('/v1/responses')).toBe(401);
      expect(await post('/api/settings')).toBe(403);
      await program.dispose!();
      program = undefined;
      expect(existsSync(dir)).toBe(false);
    } finally {
      await program?.dispose?.();
      rmSync(workspace, { recursive: true, force: true });
      vi.unstubAllEnvs();
      db.cleanup();
    }
  },
);

it('delivers streamed and JSON replies exactly once across model calls', () => {
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      '-c',
      `
import runpy
from types import SimpleNamespace
bridge = runpy.run_path('src/data/freehand_acp.py')
class Agent:
    def observe(self, kind, **data):
        if kind == 'stream' and data['event'] == 'response.output_text.delta':
            print(data['data']['delta'])
    def submit(self, streamed):
        self.observe('model_call')
        if streamed:
            self.observe('stream', event='response.output_text.delta', data={'delta':'first'})
            return 'replied', 'first'
        self.observe('stream', event='response.output_text.delta', data={'delta':'progress'})
        self.observe('model_call')
        return 'replied', 'second'
control = SimpleNamespace(Agent=Agent)
bridge['install_reply_fallback'](control)
agent = control.Agent()
agent.submit(True)
agent.submit(False)
`,
    ],
    { encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual(['first', 'progress', 'second']);
});

it('restricts native steering to the running ACP prompt, including its final response race', () => {
  const result = spawnSync('python3', ['-I', '-B', 'tests/helpers/freehand-steer.py'], {
    encoding: 'utf8', timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(0);
});

it('requires image negotiation and never treats an ambiguous steer receipt as acceptance', async () => {
  const call = vi.fn().mockResolvedValue({ disposition: 'started' });
  const rpc = { call } as never;
  const accept = vi.fn();
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  await expect(freehand.steer!(rpc, 'look', [image], accept)).rejects.toMatchObject({ submission: 'rejected' });
  expect(call).not.toHaveBeenCalled();
  await expect(freehand.steer!(rpc, 'follow', [], accept)).rejects.toMatchObject({ submission: 'unknown' });
  expect(call).toHaveBeenCalledOnce();
  expect(accept).not.toHaveBeenCalled();
});

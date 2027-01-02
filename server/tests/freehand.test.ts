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
import { managedRuntime, freehand, freehandCodec, workspaceMode } from '../src/services/agents/freehand/driver.js';
import { sessionPlatformTools } from '../src/services/agents/session.js';
import type { Interaction, Setup } from '../src/services/agents/stdio/protocol.js';
import { ensureSuperAgentWorkspace, tabFileDirectory } from '../src/services/tab-storage.js';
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
      expect(instructions).toContain('主动记录');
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
    vi.stubEnv('AGENTMANAGER_FREEHAND_HOME', join(db.dir, 'missing'));
    getDb().prepare("INSERT INTO settings(key,value) VALUES('session_freehand_command',?)").run(join(venv, 'bin/freehand'));
    vi.stubEnv('PRIVATE_SERVER_VALUE', 'hidden');
    const actor = createUser({username:'host-owner', password:'password1', role:'admin'}).id;
    getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('host','Host',?,?)").run(project,actor);
    const context = agentContext({id:'tab', agent_id:'freehand',project_id:'host',project_path:project,created_by_user_id:actor}, {actorUserId:actor});
    const browser = {userId:actor};
    expect(freehand.executionMode?.(context,actor)).toBe('sandbox');
    const mode = freehand.executionMode?.(context,actor,browser);
    expect(mode).toBe('host');
    expect(freehand.executionMode?.(context,actor,{userId:actor,projectId:'host'})).toBe('host');
    expect(freehand.executionMode?.(context,actor,{userId:actor,projectId:'other'})).toBe('sandbox');
    expect(freehand.executionMode?.(context,actor,{userId:'other',projectId:'host'})).toBe('sandbox');
    expect(freehand.executionMode?.(context,undefined)).toBe('sandbox');
    expect(freehand.executionMode?.({...context,sharedAccess:true},actor,browser)).toBe('host');
    expect(freehand.executionMode?.({...context,session:{...context.session,private_knowledge_state:'isolated'}},actor,browser)).toBe('sandbox');
    expect(freehand.executionMode?.({...context,projectPath:db.dir},actor,browser)).toBe('sandbox');
    getDb().prepare("UPDATE projects SET owner_id=NULL WHERE id='host'").run();
    expect(freehand.executionMode?.(context,actor,browser)).toBe('sandbox');
    getDb().prepare("UPDATE projects SET owner_id=? WHERE id='host'").run(actor);
    program = await freehand.program({context,home,contextWindow:256000,executionMode:mode,env:{PATH:process.env.PATH},
      gateway:{model:'test',messages:true,token:'model-fixture'},active:()=>false} as unknown as Setup);
    expect(JSON.parse(program.args.at(-1)!)).toMatchObject({context_window:256000,provider:'anthropic',
      api_base:'http://127.0.0.1:8123',api_key_env:'FREEHAND_LOCAL_KEY'});
    expect(program.command).toBe(join(realpathSync(venv),'bin/python3'));
    expect(program.connect).toBeUndefined();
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
    expect(probe.stdout.trim()).toBe('410');
    expect(readFileSync(join(db.dir,'outside'),'utf8')).toBe('connected');
  } finally {
    if (local.listening) await new Promise<void>(resolve=>local.close(()=>resolve()));
    await program?.dispose?.();
    vi.unstubAllEnvs();
    db.cleanup();
  }
});

it('restricts a desktop grant to the named private web workspace and its current admin', () => {
  const db = createTestDatabase();
  const desktop = realpathSync(mkdtempSync('/tmp/fh-desktop-'));
  try {
    const actor = createUser({username:'owner', password:'password1', role:'admin'}).id;
    const sql = getDb();
    sql.prepare("INSERT INTO sessions(id,task,cli_type,created_by_user_id) VALUES('web','','freehand',?)").run(actor);
    sql.prepare(`INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id,session_id)
      VALUES('chat',?,'manager:chat','user','web')`).run(actor);
    sql.prepare("INSERT INTO platform_ai_channel_tabs(id,user_id,conversation_id) VALUES('web',?,'chat')").run(actor);
    const context = agentContext({id:'web',agent_id:'freehand',created_by_user_id:actor,project_path:ensureSuperAgentWorkspace('web')});
    const root = join(desktop,'样例 folder');
    mkdirSync(root);
    symlinkSync(root, join(desktop, 'alias'));
    const browser = {userId:actor};
    vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ', '');
    expect(freehand.executionMode?.(context, actor, browser)).toBe('host');
    expect(freehand.executionMode?.(context, actor)).toBe('sandbox');
    expect(freehand.executionMode?.(context, actor, {userId:actor,projectId:'project'})).toBe('sandbox');
    expect(freehand.executionMode?.(context, actor, {userId:'someone-else'})).toBe('sandbox');
    const grant = () => workspaceMode(context, actor, browser, desktop);
    for (const value of ['{', 'null', ...['.', '..', '../other', 'alias', 'missing', root].map(web=>JSON.stringify({web}))]) {
      vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ', value);
      expect(grant()).toBe('sandbox');
    }
    vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ', JSON.stringify({web:'样例 folder'}));
    expect(grant()).toBe('sandbox-read:'+root);
    expect(workspaceMode(context, actor, undefined, desktop)).toBe('sandbox');
    expect(workspaceMode(context, 'delegate', browser, desktop)).toBe('sandbox');
    // An administrator can manage shared accounts without sharing this tab.
    expect(workspaceMode({...context,sharedAccess:true}, actor, browser, desktop)).toBe('sandbox-read:'+root);
    vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ', '');
    const other = createUser({username:'guest',password:'password1'}).id;
    sql.prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES('web',?,'read')").run(other);
    expect(grant()).toBe('sandbox');
    sql.exec("DELETE FROM session_user_access");
    sql.prepare("INSERT INTO session_share_links VALUES('link','web',?,'sample','read',0,?,NULL)").run(actor, Date.now()+60000);
    expect(grant()).toBe('sandbox');
    sql.exec("DELETE FROM session_share_links");
    expect(grant()).toBe('host');
    expect(workspaceMode({...context,projectPath:desktop}, actor, browser, desktop)).toBe('sandbox');
    sql.prepare("UPDATE users SET role='member' WHERE id=?").run(actor);
    expect(grant()).toBe('sandbox');
    sql.prepare("UPDATE users SET role='admin' WHERE id=?").run(actor);
    sql.exec("UPDATE sessions SET private_knowledge_state='isolated'");
    expect(grant()).toBe('sandbox');
    sql.exec("UPDATE sessions SET private_knowledge_state='available'; UPDATE platform_ai_conversations SET external_chat_id='group'");
    expect(grant()).toBe('sandbox');
  } finally {
    vi.unstubAllEnvs();
    rmSync(desktop,{recursive:true,force:true});
    db.cleanup();
  }
});

it('explains the actual Mac filesystem boundary on a new or resumed prompt', () => {
  for (const mode of ['host','sandbox','sandbox-read:/Users/example/Desktop/sample'] as const) {
    const codec = freehandCodec(mode);
    const input = {id:1,method:'session/prompt',params:{sessionId:'existing',prompt:[{type:'text',text:'list files'}]}};
    const text = codec.encode(input)!.params.prompt[0].text;
    expect(text).toContain('list files');
    expect(text).toContain(mode === 'host' ? '宿主机' : '临时 HOME');
    expect(text).toContain(mode === 'sandbox' ? '管理员本人' : '文件与文件夹');
    if (mode.startsWith('sandbox-read')) expect(text).toContain('$HOME/Desktop/sample');
    expect(input.params.prompt[0].text).toBe('list files');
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
      expect(program.connect).toBeUndefined();
      expect(JSON.parse(program.args.at(-1)!)).toMatchObject({context_window:null});
      const grants = mac
        ? program.args.filter(value => /^WORKTREE_\d+=/.test(value)).map(value => value.slice(value.indexOf('=') + 1))
        : program.args.filter((_, i, args) => args[i - 1] === '--bind' && args[i + 1] === args[i]);
      expect(grants.filter(path => path.startsWith(workspace) && path !== project)).toEqual([tree]);
      expect(JSON.stringify(program)).not.toMatch(/model-fixture|runtime-fixture/);
      const dir = mac ? program.env.AGENT_BRIDGE : program.args[program.args.indexOf('/run/octo') - 1];
      const config = join(mac ? home : dir, 'config.json');
      expect(JSON.parse(readFileSync(config, 'utf8')).hooks.pre_bash).toHaveLength(1);
      const desktop = join(workspace, 'Desktop');
      const sample = join(desktop, 'sample folder');
      mkdirSync(sample, {recursive:true});
      writeFileSync(join(sample,'document'), 'example');
      symlinkSync(join(sibling, 'private'), join(sample, 'outside'));
      const commandArgs = (launch: typeof program) => launch.args.slice(0, mac
        ? launch.args.indexOf(join(realpathSync(venv),'bin/python3')) : launch.args.indexOf('--') + 1);
      const denied = spawnSync(program.command, [
        ...commandArgs(program), '/bin/bash', '-ec', `
          test ! -e "$HOME/Desktop/sample folder/document"
          if cat "$1/document"; then exit 1; fi
        `, 'probe', sample,
      ], { cwd:project, env:program.env, encoding:'utf8', timeout:5000 });
      expect(denied.status, denied.stderr).toBe(0);
      if (mac) {
        const granted = await freehand.program({...setup,executionMode:`sandbox-read:${sample}`});
        try {
          const check = spawnSync(granted.command, [
            ...commandArgs(granted), '/bin/bash', '-ec', `
              cd "$HOME/Desktop/sample folder"
              test "$(cat document)" = example
              test "$(cat "$1/document")" = example
              if cat outside || echo changed > document || ls "$1/.." || cat "$2"; then exit 1; fi
              python3 -I -B -c 'from pathlib import Path; assert Path("document") in list(Path(".").iterdir())'
            `, 'probe', sample, join(sibling,'private'),
          ], {cwd:project,env:granted.env,encoding:'utf8',timeout:5000});
          expect(check.status, check.stderr).toBe(0);
          expect(readFileSync(join(sample,'document'),'utf8')).toBe('example');
        } finally { await granted.dispose?.(); }
      }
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
          expect(probe.stdout.trim()).toBe('410\ndenied');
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
      const check = spawnSync(program.command, [
        ...commandArgs(program), '/bin/bash', '-ec', `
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
      expect(await post('/approve')).toBe(410);
      expect(ask).not.toHaveBeenCalled();
      active = true;
      expect(await post('/approve')).toBe(403);
      expect(ask).toHaveBeenCalledOnce();
      ask.mockImplementationOnce((_id, item) => item.reply!(item.answer({decision:'cancel'})));
      expect(await post('/approve')).toBe(409);
      ask.mockImplementationOnce((_id, item) => item.reply!(item.answer({decision:'accept'})));
      expect(await post('/approve')).toBe(204);
      vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
      try {
        const waiting = new Promise<Interaction>(resolve => ask.mockImplementationOnce((_id, item) => resolve(item)));
        const pending = post('/approve');
        const item = await waiting;
        vi.advanceTimersByTime(110000);
        expect(await pending).toBe(408);
        expect(setup.events.cancelQuestion).toHaveBeenCalledWith(item.requestId);
        expect(() => item.reply!(item.answer({decision:'accept'}))).toThrow();
      } finally { vi.useRealTimers(); }

      expect(await post('/mcp')).toBe(403);
      expect(await post('/v1/chat/completions')).toBe(403);
      expect(await post('/v1/responses')).toBe(401);
      setup.gateway.messages = true;
      expect(await post('/v1/messages?beta=true')).toBe(401);
      expect(await post('/v1/responses')).toBe(403);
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

it('reports distinct hook failures without running a declined or expired command', () => {
  const result = spawnSync('python3', ['-I','-B','-c', `
import io, runpy, sys
from types import SimpleNamespace
bridge = runpy.run_path('src/data/freehand_acp.py')
class Client:
    def __init__(self, *args, **kwargs): pass
    def request(self, *args): pass
    def getresponse(self): return SimpleNamespace(status=status)
bridge["approve"].__globals__["http"].client.HTTPConnection = Client
for status in [403, 408, 409, 410, 204]:
    sys.stdin = SimpleNamespace(buffer=io.BytesIO(b'{}'))
    try:
        bridge["approve"]()
        assert status == 204
    except SystemExit as e:
        print(str(e))
`], {encoding:'utf8', timeout:5000, env:{PATH:process.env.PATH}});
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual([
    expect.stringContaining('被拒绝'), expect.stringContaining('超时'), expect.stringContaining('已取消'),
    expect.stringContaining('已结束或已停止'),
  ]);
});

it('preserves the native Freehand prompt and transcript across new sessions, resumes and prompt reloads', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import runpy
from types import SimpleNamespace
bridge = runpy.run_path('src/data/freehand_acp.py')
class NativeAgent:
    def load_prompt(self):
        self.prompt = self.native_prompt
control = SimpleNamespace(Agent=NativeAgent)
bridge['install_managed_agent'](control)
for history in ([], [{'role': 'user', 'content': 'original task'}, {'role': 'assistant', 'content': 'decision'}]):
    agent = control.Agent()
    agent.items = history.copy()
    for native in ('Original prompt with input_image', 'Reloaded prompt with image_url'):
        agent.native_prompt = native
        agent.load_prompt()
        first = agent.prompt
        agent.load_prompt()
        assert agent.prompt == first and first.startswith(native)
        assert agent.items == history
        print(first[len(native):].strip().replace(chr(10), ' '))
`], { encoding: 'utf8', timeout: 5000 });
  expect(result.status, result.stderr).toBe(0);
  const notes = result.stdout.trim().split('\n');
  expect(notes).toHaveLength(4);
  expect(new Set(notes).size).toBe(1);
  expect(notes[0]).toBe(
    'Shorter contexts reduce recurring input costs and help you stay focused. ' +
    'Progress updates and final answers often capture the key findings from large, reproducible tool outputs in far fewer tokens. ' +
    'When editing transcript.json, keep or remove each tool call and its result together. Match them by call_id, since an unpaired item can invalidate the entire request. ' +
    'Prompt caching rewards unchanged prefixes. ' +
    'In one Astra test, trimming the last six characters from a previous 72K-token input before appending new content reduced cached tokens from 64K to 34K. ' +
    'In transcript.json, [harness] turn N follows model call N and its tool results. ' +
    'Its context count is for the input to call N, usually through the previous status line plus any intervening messages.',
  );
});

it('keeps only tool identities on the private accounting channel',()=>{
  const result=spawnSync('python3',['-I','-B','-c',`
import runpy,json
from types import SimpleNamespace
frames=[]
receipt=runpy.run_path('src/data/freehand_acp.py')['DirectReceipt'](SimpleNamespace(send=frames.append),1)
receipt.observe(json.dumps(dict(type='response.completed',response=dict(usage={},output=[dict(type='message',content='private'),dict(type='function_call',call_id='one',arguments='private')]))))
assert frames[0]['event']['response']['output']==[{'type':'function_call','call_id':'one'}]
assert 'private' not in json.dumps(frames)
`],{encoding:'utf8'});
  expect(result.status,result.stderr).toBe(0);
});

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
bridge['install_managed_agent'](control)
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

it('skips historical ACP replay and restricts steering to the running prompt through its final response race', () => {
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

it('checks managed dependencies separately on Linux and macOS',()=>{
  const db=createTestDatabase();
  try {
    expect(()=>managedRuntime('win32',false,()=>true)).toThrow(/托管.*支持/);
    for(const [os,tool] of [['darwin','sandbox-exec'],['linux','bwrap']] as const){
      expect(()=>managedRuntime(os,false,()=>false)).toThrow(new RegExp('缺少.*'+tool));
      expect(()=>managedRuntime(os,false,p=>String(p).endsWith(tool))).toThrow(/Python/);
      expect(managedRuntime(os,false,()=>true).sandbox).toBe('/usr/bin/'+tool);
      expect(managedRuntime(os,true,p=>!String(p).endsWith(tool)).mac).toBe(os==='darwin');
    }
  } finally {db.cleanup();}
});

it('shares a trusted project worker while keeping each Freehand ACP connection, receipt and close independent', async () => {
  const { Rpc } = await import('../src/services/agents/stdio/rpc.js');
  const db = createTestDatabase();
  const clients = new Set<InstanceType<typeof Rpc>>();
  const programs: Awaited<ReturnType<typeof freehand.program>>[] = [];
  const pids = new Set<number>();
  try {
    const project = join(db.dir, 'project'),
      runtime = join(db.dir, 'runtime');
    mkdirSync(project);
    mkdirSync(join(runtime, 'bin'), { recursive: true });
    vi.stubEnv('AGENTMANAGER_FREEHAND_HOME', runtime);
    writeFileSync(join(runtime, 'bin/freehand'), '');
    const python = execFileSync('python3', ['-IB', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(
      join(runtime, 'bin/python3'),
      `#!/bin/sh\nexec "${python}" -IB "${process.cwd()}/tests/helpers/freehand-host.py" "$@"\n`,
      { mode: 0o700 },
    );
    const open = async (tab: string, binding = 'provider:A', owner = 'owner', projectId = 'project') => {
      const home = join(db.dir, tab);
      mkdirSync(home, { recursive: true });
      const context = agentContext(
        {
          id: tab,
          agent_id: 'freehand',
          project_id: projectId,
          project_path: project,
          agent_environment_id: binding,
          created_by_user_id: owner,
        },
        { actorUserId: owner },
      );
      const receipts: string[] = [];
      const updates: string[] = [];
      const program = await freehand.program({
        context,
        home,
        executionMode: 'host',
        env: { PATH: process.env.PATH },
        gateway: {
          model: 'test',
          url: 'https://example.invalid/v1',
          direct(pipe: import('node:stream').Duplex) {
            pipe.write(JSON.stringify({ label: tab }) + '\n');
            pipe.setEncoding('utf8').on('data', (data) => {
              receipts.push(JSON.parse(data).label);
              pipe.write('{}\n');
            });
          },
        },
        active: () => true,
      } as unknown as Setup);
      programs.push(program);
      const rpc = new Rpc(
        program,
        project,
        (_, p) => updates.push(p.sessionId),
        () => {},
      );
      clients.add(rpc);
      const { pid } = await rpc.call('initialize', {}, 4000);
      pids.add(pid);
      return { rpc, pid, receipts, updates };
    };
    const [a, b, c] = await Promise.all([open('tab-a'), open('tab-b'), open('tab-c', 'provider:B')]);
    expect(a.pid).toBe(b.pid);
    expect(b.pid).not.toBe(c.pid);
    expect((await open('other-user', 'provider:A', 'other')).pid).not.toBe(a.pid);
    expect((await open('other-project', 'provider:A', 'owner', 'other')).pid).not.toBe(a.pid);
    const prompt = (client: typeof a, sessionId: string) => client.rpc.call('session/prompt', { sessionId }, 3000);
    const [first, second] = await Promise.all([prompt(a, 'tab-a'), prompt(b, 'tab-b')]);
    expect(first).toMatchObject({ home: 'tab-a', label: 'tab-a' });
    expect(second).toMatchObject({ home: 'tab-b', label: 'tab-b' });
    expect(a.receipts).toEqual(['tab-a']);
    expect(b.receipts).toEqual(['tab-b']);
    expect(a.updates).toEqual(['tab-a']);
    expect(b.updates).toEqual(['tab-b']);
    const wait = a.rpc.call('session/prompt', { sessionId: 'tab-a', wait: true }, 3000);
    const accepted = vi.fn();
    await freehand.steer!(a.rpc, 'follow', [], accepted);
    expect(accepted).toHaveBeenCalledTimes(1);
    freehand.cancel!(a.rpc, 'tab-a');
    await expect(wait).resolves.toMatchObject({ stopReason: 'cancelled' });
    await a.rpc.stop();
    clients.delete(a.rpc);
    expect(await prompt(b, 'tab-b')).toEqual(second);
    const resumed = await open('tab-a');
    expect(resumed.pid).toBe(b.pid);
    expect(await prompt(resumed, 'tab-a')).toEqual(first);
    const extra = await Promise.all(Array.from({ length: 7 }, (_, i) => open(`extra-${i}`)));
    expect(extra.filter((item) => item.pid === b.pid)).toHaveLength(6);
    const overflow = extra.find((item) => item.pid !== b.pid)!;
    expect(overflow.pid).not.toBe(c.pid);
    await expect(b.rpc.call('crash', {}, 3000)).rejects.toMatchObject({ submission: 'unknown' });
    await expect(resumed.rpc.call('initialize', {}, 3000)).rejects.toThrow();
    expect((await open('tab-d')).pid).toBe(overflow.pid);
    expect(await prompt(c, 'tab-c')).toMatchObject({ home: 'tab-c' });
  } finally {
    await Promise.all([...clients].map((client) => client.stop()));
    await Promise.all(programs.map((program) => program.dispose?.()));
    vi.unstubAllEnvs();
    db.cleanup();
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  }
}, 15000);

it('passes only safe tool pairing rejections to Freehand for native rollback and closes each receipt once', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import io, json, runpy, urllib.request, urllib.error
from types import SimpleNamespace
bridge = runpy.run_path('src/data/freehand_acp.py')
for status, message, expected in [
    (400, 'No tool call found for function call output with call_id fc_sample.', 'No tool call found for function call output'),
    (400, 'No tool output found for function call call_sample.', 'No tool output found for function call'),
    (400, 'Tool calls must be followed by tool messages responding to each id', 'must be followed by tool messages responding to each'),
    (400, 'invalid reasoning_effort', None),
    (401, 'No tool call found for function call output', None),
    (400, 'x' * 66000 + 'No tool call found for function call output', None),
    (400, None, None),
]:
    secret = 'private-marker'
    raw = json.dumps({'error':{'message':'Gateway: ' + message + secret}}).encode() if message else b'not-json'
    stream = io.BytesIO(raw)
    frames = []
    channel = SimpleNamespace(send=lambda frame,reply: frames.append(frame))
    receipt = bridge['DirectReceipt'](channel,1)
    channel.start = lambda url,raw: (receipt, {'Authorization':secret}, raw)
    def fail(req,timeout):
        raise urllib.error.HTTPError(req.full_url,status,secret,{'X-Detail':secret},stream)
    client = bridge['DirectChannel'].opener(channel, SimpleNamespace(handlers=[],open=fail))
    req = urllib.request.Request('https://fixture.invalid/v1/responses',data=b'{}')
    try:
        client.open(req,1)
        raise AssertionError('missing rejection')
    except urllib.error.HTTPError as exc:
        assert expected and exc.code == status
        with exc:
            data = exc.read().decode()
            assert expected in json.loads(data)['error']['message']
            assert secret not in data + str(exc) + str(exc.headers)
    except OSError as exc:
        assert expected is None and secret not in str(exc)
    assert stream.closed and not req.has_header('Authorization')
    assert frames == [dict(id=1,end=True,status=status,complete=False)]
`], { encoding:'utf8', timeout:5000 });
  expect(result.status, result.stderr).toBe(0);
});

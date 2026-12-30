import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { getDb } from '../src/db/index.js';
import { createUser } from '../src/auth.js';
import { agentContext, getAgent } from '../src/services/agents/index.js';
import { freehand } from '../src/services/agents/freehand/driver.js';
import { sessionPlatformTools } from '../src/services/agents/session.js';
import type { Interaction, Setup } from '../src/services/agents/stdio/protocol.js';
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
    expect(catalog).toContain('freehand mcp call agent_manager');
    expect(catalog).toContain('agents_tab_identity');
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

// Inspect the actual sandbox launch and route through its private socket. No CLI
// is installed or executed, and the test never connects to an upstream model.
it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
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
    vi.stubEnv('AGENTMANAGER_FREEHAND_HOME', venv);
    const context = agentContext({ id: 'tab', agent_id: 'freehand', project_path: directory('project') });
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
      await expect(
        freehand.program({ ...setup, context: { ...context, projectPath: db.dir } }),
      ).rejects.toThrow('平台数据');
      program = await freehand.program(setup);
      expect(JSON.stringify(program)).not.toMatch(/model-fixture|runtime-fixture/);
      expect(program.args).toContain('--unshare-all');
      const dir = program.args[program.args.indexOf('/run/octo') - 1];
      expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).hooks.pre_bash).toHaveLength(1);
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
      vi.unstubAllEnvs();
      db.cleanup();
    }
  },
);

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgent } from '../src/services/agents/index.js';
import { antigravityCommand } from '../src/services/agents/antigravity/protocol.js';
import { antigravityTurnSettled, drainAntigravity } from '../src/services/agents/antigravity/runtime.js';
import type { AgentContext } from '../src/services/agents/types.js';
import type { AgentStreamFrame } from '../src/services/agents/events.js';

const fakePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/antigravity-acp-fake.mjs');
const previous = {
  command: process.env.AGENTMANAGER_ANTIGRAVITY_ACP_COMMAND,
  args: process.env.AGENTMANAGER_ANTIGRAVITY_ACP_ARGS,
  state: process.env.AGENTMANAGER_ANTIGRAVITY_STATE,
  fake: process.env.AGY_FAKE_STATE,
  auth: process.env.AGY_FAKE_AUTH,
};

let root = '';

function restoreEnv() {
  const values: Array<[string, string | undefined]> = [
    ['AGENTMANAGER_ANTIGRAVITY_ACP_COMMAND', previous.command],
    ['AGENTMANAGER_ANTIGRAVITY_ACP_ARGS', previous.args],
    ['AGENTMANAGER_ANTIGRAVITY_STATE', previous.state],
    ['AGY_FAKE_STATE', previous.fake],
    ['AGY_FAKE_AUTH', previous.auth],
  ];
  for (const [key, value] of values) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function context(dir: string, nativeId: string | null): AgentContext {
  return {
    session: {
      id: 'antigravity-session',
      agent_id: 'antigravity',
      cli_type: 'antigravity',
      native_session_id: nativeId,
      project_path: dir,
    },
    nativeId,
    projectPath: dir,
  };
}

function projectDir() {
  const dir = join(root, 'project');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function fakeState() {
  return JSON.parse(readFileSync(process.env.AGY_FAKE_STATE!, 'utf8')) as {
    sessions: Record<string, { prompts: number; cancels: number; configSets: string[]; permissions: string[]; options: Array<{ id: string; currentValue: string }> }>;
  };
}

function interactions(frames: AgentStreamFrame[]) {
  return frames.flatMap(frame => frame.type === 'snapshot' ? frame.interactions : frame.type === 'patch' ? frame.state?.interactions ?? [] : []);
}

function latestInteractions(frames: AgentStreamFrame[]) {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index];
    if (frame.type === 'snapshot') return frame.interactions;
    if (frame.type === 'patch' && frame.state?.interactions) return frame.state.interactions;
  }
  return [];
}

async function waitFor<T>(read: () => T | undefined) {
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('timed out waiting for Antigravity');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'antigravity-acp-'));
  process.env.AGENTMANAGER_ANTIGRAVITY_ACP_COMMAND = process.execPath;
  process.env.AGENTMANAGER_ANTIGRAVITY_ACP_ARGS = fakePath;
  process.env.AGENTMANAGER_ANTIGRAVITY_STATE = join(root, 'state');
  process.env.AGY_FAKE_STATE = join(root, 'fake.json');
  delete process.env.AGY_FAKE_AUTH;
});

afterEach(async () => {
  await drainAntigravity();
  restoreEnv();
  rmSync(root, { recursive: true, force: true });
});

describe('Antigravity ACP adapter', () => {
  it('launches one agy acp process per session without skipping permissions', () => {
    delete process.env.AGENTMANAGER_ANTIGRAVITY_ACP_COMMAND;
    delete process.env.AGENTMANAGER_ANTIGRAVITY_ACP_ARGS;
    delete process.env.AGENTMANAGER_ANTIGRAVITY_BIN;
    expect(antigravityCommand()).toEqual({
      command: 'agy',
      args: ['acp', '--process-per-session', '--disable-telemetry'],
    });
  });

  it('streams text and tools, then keeps the transcript after the process exits', async () => {
    const adapter = getAgent('antigravity');
    const project = projectDir();
    const plan = await adapter.launch.prepare(context(project, null), '你好', false);
    expect(plan.nativeId).toMatch(/^sess-/);
    await antigravityTurnSettled(plan.nativeId!);
    await adapter.lifecycle.release(context(project, plan.nativeId!));
    const page = await adapter.history.read(context(project, plan.nativeId!), {});
    expect(page?.messages.map(message => message.text)).toEqual(['你好', '收到：你好']);
    const assistant = page?.messages[1];
    expect(assistant?.content_blocks?.some(block => block.type === 'thinking' && block.text === '先看一下')).toBe(true);
    expect(assistant?.content_blocks?.some(block => block.type === 'tool_use' && block.name === 'read_file' && block.status === 'completed')).toBe(true);
  });

  it('grants only allow once and can reject the same request shape', async () => {
    const adapter = getAgent('antigravity');
    const project = projectDir();
    const plan = await adapter.launch.prepare(context(project, null), '', false);
    const bound = context(project, plan.nativeId!);
    const frames: AgentStreamFrame[] = [];
    const connection = adapter.stream.observe(bound, frame => { frames.push(frame); });
    await adapter.input.submit(bound, '需要确认');
    const request = await waitFor(() => interactions(frames).find(item => item.kind === 'file'));
    await connection.respond(request.id, { decision: 'accept' });
    await antigravityTurnSettled(plan.nativeId!);
    expect(fakeState().sessions[plan.nativeId!].permissions).toEqual(['allow-once']);
    const declined = adapter.input.submit(bound, '还需要确认');
    const denial = await waitFor(() => latestInteractions(frames).find(item => item.id !== request.id));
    await connection.respond(denial.id, { decision: 'decline' });
    await declined;
    await antigravityTurnSettled(plan.nativeId!);
    expect(fakeState().sessions[plan.nativeId!].permissions).toEqual(['allow-once', 'reject-once']);
    connection();
  });

  it('reports an explicit prompt rejection without keeping the user message', async () => {
    const adapter = getAgent('antigravity');
    const project = projectDir();
    const plan = await adapter.launch.prepare(context(project, null), '', false);
    const bound = context(project, plan.nativeId!);
    await expect(adapter.input.submit(bound, '无效')).rejects.toMatchObject({ submission: 'rejected' });
    const page = await adapter.history.read(bound, {});
    expect(page?.messages).toEqual([]);
    expect(fakeState().sessions[plan.nativeId!].prompts).toBe(0);
  });

  it('stops only the active turn and then accepts another prompt', async () => {
    const adapter = getAgent('antigravity');
    const project = projectDir();
    const plan = await adapter.launch.prepare(context(project, null), '', false);
    const bound = context(project, plan.nativeId!);
    let turnId = '';
    const connection = adapter.stream.observe(bound, frame => {
      const id = frame.type === 'snapshot' ? frame.turn_id : frame.type === 'patch' ? frame.state?.turn_id : null;
      if (id) turnId = id;
    });
    await adapter.input.submit(bound, '等待');
    expect(await adapter.input.submit(bound, '另一条')).toBe(false);
    expect(turnId).toMatch(/^prompt:/);
    expect(await adapter.lifecycle.stopTurn(bound, 'prompt:other')).toBe(false);
    expect(await adapter.lifecycle.stopTurn(bound, turnId)).toBe(true);
    await antigravityTurnSettled(plan.nativeId!);
    expect(fakeState().sessions[plan.nativeId!].cancels).toBe(1);
    expect(await adapter.input.submit(bound, '继续')).toBe(true);
    await antigravityTurnSettled(plan.nativeId!);
    connection();
  });

  it('resumes the same session without replaying the prompt', async () => {
    const adapter = getAgent('antigravity');
    const project = projectDir();
    const plan = await adapter.launch.prepare(context(project, null), '你好', false);
    await antigravityTurnSettled(plan.nativeId!);
    expect(fakeState().sessions[plan.nativeId!].prompts).toBe(1);
    await adapter.lifecycle.release(context(project, plan.nativeId!));
    const resumed = await adapter.launch.prepare(context(project, plan.nativeId!), '', true);
    expect(resumed.nativeId).toBe(plan.nativeId);
    expect(fakeState().sessions[plan.nativeId!].prompts).toBe(1);
    const page = await adapter.history.read(context(project, plan.nativeId!), {});
    expect(page?.messages.map(message => message.text)).toEqual(['你好', '收到：你好']);
  });

  it('stops at the login error instead of waiting for a browser', async () => {
    process.env.AGY_FAKE_AUTH = 'missing';
    const adapter = getAgent('antigravity');
    await expect(adapter.launch.prepare(context(projectDir(), null), '你好', false)).rejects.toThrow(/尚未登录/);
  });

  it('changes the model and thinking level while leaving the mode untouched', async () => {
    const adapter = getAgent('antigravity');
    const project = projectDir();
    const plan = await adapter.launch.prepare(context(project, null), '', false);
    const bound = context(project, plan.nativeId!);
    const initial = await adapter.controls.read(bound);
    expect(initial).toMatchObject({ model: 'gemini-test', effort: 'low', approval: 'default', loaded: true });
    await adapter.controls.apply(bound, { model: 'gemini-other', effort: 'high' });
    await expect(adapter.controls.read(bound)).resolves.toMatchObject({ model: 'gemini-other', effort: 'high', approval: 'default' });
    expect(fakeState().sessions[plan.nativeId!].configSets).toEqual(['model', 'thought_level']);
    await expect(adapter.controls.validate(bound, { model: 'missing', effort: 'low' })).rejects.toThrow(/不在当前账号的模型中/);
  });
});

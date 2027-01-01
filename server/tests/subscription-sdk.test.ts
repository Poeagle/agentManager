import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDatabase } from './helpers/database.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { sdkWorkspace } from '../src/services/tab-storage.js';
import { sdkSubscription, sdkInput } from '../src/services/agents/codex/subscription-sdk.js';
import * as runtime from '../src/services/agents/codex/sdk-runtime.js';

let db: ReturnType<typeof createTestDatabase>;
const route = {
  account: 'sample',
  key: 'key',
  resume: true,
  limits: { concurrency: 2, instances: 1, idle_seconds: 5 },
};
const message = (content: string, role = 'user') => ({ role, content });
const history = [message('hello'), message('hello!', 'assistant'), message('again')];
const input = (content: unknown = 'hello') => sdkInput({ model: 'text', input: content })!;
const streams = new Map<string, ReadableStreamDefaultController>();
const starts: string[] = [];
const resumed: string[] = [];
const interrupted: string[] = [];
const injected: object[] = [];
const disposed = vi.fn(async () => {});
let count = 0;
const open = vi.fn(async () => ({
  closed: false,
  dispose: disposed,
  subscribe(id: string) {
    return new ReadableStream({
      start(controller) {
        streams.set(id, controller);
      },
      cancel() {
        streams.delete(id);
      },
    });
  },
  unsubscribe(id: string) {
    streams.get(id)?.close();
    streams.delete(id);
  },
  async request(method: string, params: any): Promise<any> {
    const { threadId, cwd, model, modelProvider } = params;
    if (method === 'thread/start' || method === 'thread/resume') {
      if (threadId) resumed.push(threadId);
      else starts.push(cwd);
      return { thread: { id: threadId || 't' + ++count, ephemeral: false }, model, modelProvider, cwd };
    }
    if (method === 'thread/inject_items') injected.push(params.items);
    if (method === 'turn/interrupt') interrupted.push(threadId);
    if (method !== 'turn/start') return {};
    const controller = streams.get(threadId)!;
    const prompt = params.input[0].text;
    const emit = (method: string, data: object) =>
      controller.enqueue({ method, params: { threadId, turnId: 'turn', ...data } });
    if (prompt === 'lost') throw Error('private');
    if (prompt === 'failed') emit('error', { error: { message: 'private' } });
    else if (prompt !== 'pause') {
      emit('item/agentMessage/delta', { itemId: 'msg', delta: prompt });
      emit('item/completed', { item: { id: 'msg', type: 'agentMessage', text: prompt + '!' } });
      emit('thread/tokenUsage/updated', {
        tokenUsage: {
          total: { inputTokens: 999 },
          last: { inputTokens: 40, cachedInputTokens: 20, outputTokens: 2, totalTokens: 42 },
        },
      });
      emit('turn/completed', { turn: { id: 'turn', status: 'completed' } });
    }
    return { turn: { id: 'turn' } };
  },
}));
const call = (
  session: string,
  body = input(),
  options = route,
  signal = new AbortController().signal,
  check = () => {},
) => sdkSubscription(body, options, session, 'fixture@example.invalid', async () => ({}), check, signal);
beforeEach(() => {
  db = createTestDatabase();
  vi.clearAllMocks();
  starts.length = resumed.length = interrupted.length = injected.length = count = 0;
  vi.spyOn(runtime, 'openSdk').mockImplementation(open);
});
afterEach(async () => {
  await runtime.stopSdkPool();
  streams.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  db.cleanup();
});

it('captures SDK RPCs without inventing a network endpoint', async () => {
  const timing = { sending: vi.fn(), headers: vi.fn() };
  const response = await sdkSubscription(input(history), route, 'sample', 'fixture@example.invalid',
    async () => ({}), () => {}, new AbortController().signal, timing);
  await response.text();
  const [snapshot] = timing.sending.mock.calls[0];
  expect(snapshot).toMatchObject({ method: 'SDK', url: null, headers: {} });
  expect(JSON.parse(snapshot.payload).map((call: any) => call.method)).toEqual([
    'thread/start', 'thread/inject_items', 'turn/start',
  ]);
});

it('reuses only a matching complete transcript, resumes cold and forks on change', async () => {
  const frames = (await (await call('same')).text())
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  expect(
    frames
      .filter((e) => e.type === 'response.output_text.delta')
      .map((e) => e.delta)
      .join(''),
  ).toBe('hello!');
  expect(frames.at(-1)).toMatchObject({
    type: 'response.completed',
    response: {
      usage: { input_tokens: 40, output_tokens: 2, input_tokens_details: { cached_tokens: 20 } },
    },
  });
  await (await call('same', input(history))).text();
  expect(starts).toHaveLength(1);
  expect(resumed).toEqual([]);
  await runtime.stopSdkPool();
  await (await call('same', input([...history, message('again!', 'assistant'), message('last')]))).text();
  expect(resumed).toEqual(['t1']);
  await (await call('same', input(history))).text();
  await (await call('same', input(history), { ...route, key: 'other' })).text();
  expect(injected).toHaveLength(2);
  expect(starts[0]).toBe(join(db.dir, 'workspaces/api/sample/key'));
  expect(starts[2]).toBe(join(db.dir, 'workspaces/api/sample/other'));
  expect(getDb().prepare('SELECT count(*) FROM model_sdk_threads').pluck().get()).toBe(2);
});

it('bounds account concurrency across keys, rejects concurrent reuse and releases cancelled turns', async () => {
  const controller = new AbortController();
  const held = await call('a', input('pause'), route, controller.signal);
  expect((await call('a')).status).toBe(429);
  const other = await call('b', input('pause'), { ...route, key: 'another' });
  expect((await call('c')).status).toBe(429);
  await other.body!.cancel();
  controller.abort();
  await held.text();
  expect(interrupted.sort()).toEqual(['t1', 't2']);
  expect(await (await call('c')).text()).toContain('response.completed');
  expect(open).toHaveBeenCalledOnce();
});

it('keeps uncertain submissions unknown, sanitizes errors and checks access again before submission', async () => {
  await expect(call('a', input('lost'))).rejects.toThrow('提交结果未知');
  const failed = await (await call('a', input('failed'))).text();
  expect(failed).toContain('response.failed');
  expect(failed).not.toMatch(/private|response.completed/);
  let n = 0;
  await expect(
    call('a', input(), route, undefined, () => {
      if (++n > 1) throw Error();
    }),
  ).rejects.toMatchObject({ stage: 'connect' });
  expect(getDb().prepare('SELECT count(*) FROM model_sdk_threads').pluck().get()).toBe(0);
});

it('reclaims idle runtimes without creating sticky sessions for unidentified requests', async () => {
  vi.useFakeTimers();
  for (let n = 0; n < 2; n++) await (await call('a', input(), { ...route, resume: false })).text();
  expect(starts).toHaveLength(2);
  expect(getDb().prepare('SELECT count(*) FROM model_sdk_threads').pluck().get()).toBe(0);
  await vi.advanceTimersByTimeAsync(5100);
  expect(disposed).toHaveBeenCalledOnce();
});

it('keeps sandbox mounts under platform control and refuses unsupported parameters', () => {
  mkdirSync(join(db.dir, 'workspaces'));
  symlinkSync(db.dir, join(db.dir, 'workspaces', 'api'));
  expect(() => sdkWorkspace('sample', 'key')).toThrow();
  expect(() => sdkWorkspace('../escape', 'key')).toThrow();
  for (const patch of [
    { tools: [{}] },
    { max_output_tokens: 1 },
    { input: [message('x', 'assistant')] },
    { input: [{ role: 'user', content: [{ type: 'input_image' }] }] },
    { input: 'x'.repeat(524289) },
  ])
    expect(sdkInput({ model: 'text', input: 'x', ...patch })).toBeUndefined();
});

it('shares bounded instances per account without mixing streams or allowing a second user to resume by key alone', async () => {
  const opts = { ...route, limits: { ...route.limits, instances: 2, concurrency: 3 } };
  const batch = await Promise.all(['one', 'two', 'three'].map((id) => call(id, input(id), opts)));
  expect(open).toHaveBeenCalledTimes(2);
  expect((await call('four', input(), opts)).status).toBe(429);
  const another = await call('one', input('independent'), { ...opts, account: 'independent' });
  expect(await another.text()).toContain('independent!');
  expect(open).toHaveBeenCalledTimes(3);
  for (const [i, response] of batch.entries()) {
    const body = await response.text();
    expect(body).toContain(['one!', 'two!', 'three!'][i]);
    expect(body).not.toContain(['two!', 'three!', 'one!'][i]);
  }
  await (
    await call('one', input([message('unrelated'), message('one!', 'assistant'), message('again')]), opts)
  ).text();
  expect(injected).toHaveLength(1);
});

it('warms the catalog once without a turn, and shares startup with a concurrent request', async () => {
  const gate = Promise.withResolvers<void>();
  const load = vi.fn(async () => {
    const client = await open();
    await gate.promise;
    return client;
  });
  const warm = () => runtime.prewarmSdk(route.account, route.limits, 'fixture@example.invalid', load);
  const first = warm();
  const second = warm();
  const response = call('a');
  expect(starts).toHaveLength(0);
  gate.resolve();
  await Promise.all([first, second]);
  expect(await (await response).text()).toContain('hello!');
  expect(starts).toHaveLength(1);
  expect(load).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(runtime.sdkState(route.account)).toBe('ready');
});

it('keeps only a single standby process, releases threads and rotates within 15 minutes', async () => {
  vi.useFakeTimers();
  const warm = () => runtime.prewarmSdk(route.account, route.limits, 'fixture@example.invalid', open);
  await warm();
  expect(starts).toHaveLength(0);
  expect(runtime.sdkState(route.account)).toBe('ready');
  await vi.advanceTimersByTimeAsync(5100);
  expect(runtime.sdkState(route.account)).toBe('idle');
  await warm();
  runtime.retainSdk(route.account, true);
  await (await call('a')).text();
  await vi.advanceTimersByTimeAsync(5100);
  await (await call('a', input(history))).text();
  expect(resumed).toEqual(['t1']);
  expect(open).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15 * 60000);
  expect(runtime.sdkState(route.account)).toBe('idle');
  expect(disposed).toHaveBeenCalledTimes(2);
});

it('discards failed warmups and stale credentials without using a different account', async () => {
  await expect(
    runtime.prewarmSdk(route.account, route.limits, 'old', async () => {
      throw Error();
    }),
  ).rejects.toThrow();
  expect(runtime.sdkState(route.account)).toBe('idle');
  await runtime.prewarmSdk(route.account, route.limits, 'old', open);
  expect(await (await call('a')).text()).toContain('hello!');
  expect(disposed).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledTimes(2);
});

it('preserves existing forwarding and limits during upgrade without opting accounts into standby', async () => {
  getDb().exec(`ALTER TABLE model_sdk_settings DROP COLUMN prewarm_user;
    ALTER TABLE model_sdk_settings DROP COLUMN prewarm_binding;
    INSERT INTO model_sdk_settings VALUES ('sample','sdk',7,2,45)`);
  closeDb();
  await initDb();
  expect(getDb().prepare('SELECT * FROM model_sdk_settings').get()).toEqual({
    account: 'sample',
    forwarding: 'sdk',
    concurrency: 7,
    instances: 2,
    idle_seconds: 45,
    prewarm_user: null,
    prewarm_binding: null,
  });
});

it('reserves the last four slots for callers and drains active turns when standby is retired', async () => {
  for (let i = 0; i < 17; i++) await runtime.prewarmSdk('background-' + i, route.limits, 'snapshot', open);
  expect(open).toHaveBeenCalledTimes(12);
  const responses = await Promise.all(
    Array.from({ length: 4 }, (_, i) => call('s', input('pause'), { ...route, account: 'live-' + i })),
  );
  expect(responses.every((x) => x.ok)).toBe(true);
  expect((await call('overflow')).status).toBe(429);
  runtime.retireSdk('live-0');
  expect(disposed).not.toHaveBeenCalled();
  await Promise.all(responses.map((x) => x.body!.cancel()));
  expect(disposed).toHaveBeenCalledOnce();
  expect(interrupted).toHaveLength(4);
});

it('disposes the sandbox if catalog preparation fails and a real request can start normally', async () => {
  const load = async () => ({
    ...(await open()),
    request: async () => {
      throw Error('catalog unavailable');
    },
  });
  await expect(
    runtime.prewarmSdk(route.account, route.limits, 'fixture@example.invalid', load),
  ).rejects.toThrow();
  expect(disposed).toHaveBeenCalledOnce();
  expect(starts).toHaveLength(0);
  expect(await (await call('a')).text()).toContain('hello!');
});

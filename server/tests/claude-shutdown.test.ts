import {afterEach,expect,it,vi} from 'vitest';

const sdk=vi.hoisted(()=>({messages:[] as Promise<unknown>[],queries:[] as {closed:boolean}[],interrupts:0}));
vi.mock('@anthropic-ai/claude-agent-sdk',()=>({
  query:()=>{
    const handle={closed:false};
    sdk.queries.push(handle);
    return {
      async *[Symbol.asyncIterator](){for(const message of sdk.messages) yield message;},
      interrupt:async()=>{sdk.interrupts++;},
      close:()=>{handle.closed=true;},
    };
  },
}));

const session='019ff001-1212-7212-8212-121212121212';
const success={type:'result',subtype:'success',uuid:'result',is_error:false,session_id:session};
const done=()=>new Promise(resolve=>setImmediate(resolve));

afterEach(()=>{
  sdk.messages=[];
  sdk.queries=[];
  sdk.interrupts=0;
  vi.resetModules();
});

it('closes a stalled SDK query at the shutdown deadline without starting queued work',async()=>{
  const sdkRuntime=await import('../src/services/agents/claude/sdk-runtime.js');
  const runtime=sdkRuntime.ensureClaudeRuntime(session,'/fixture');
  const controller=new AbortController();
  try {
    sdk.messages=[new Promise(()=>{})];
    await runtime.submit('pending');
    await runtime.submit('follow-up','queued',[],undefined,true);
    await done();
    const shutdown=sdkRuntime.drainClaudeRuntimes(controller.signal);
    controller.abort();
    await shutdown;
    expect(sdk.queries).toHaveLength(1);
    expect(sdk.queries[0].closed).toBe(true);
    expect(runtime.hasQueuedFollowUp()).toBe(false);
  } finally {
    sdkRuntime.releaseClaudeRuntime(session);
  }
});

it('drains accepted SDK work before shutdown and rejects new submissions', async()=>{
  const sdkRuntime=await import('../src/services/agents/claude/sdk-runtime.js');
  const {getAgent}=await import('../src/services/agents/index.js');
  const claudeAdapter=getAgent('claude');
  const runtime=sdkRuntime.ensureClaudeRuntime(session,'/fixture');
  let finish!:(value:unknown)=>void, finishQueue!:(value:unknown)=>void;
  sdk.messages=[new Promise(resolve=>{finish=resolve;})];
  await runtime.submit('question');
  await runtime.submit('follow-up','queued',[],undefined,true);
  await done();
  const controller=new AbortController();
  try {
    let settled=false;
    const shutdown=claudeAdapter.lifecycle.drainForShutdown!(controller.signal).then(()=>{settled=true;});
    await done();
    expect(settled).toBe(false);
    await expect(runtime.submit('too late')).rejects.toMatchObject({submission:'rejected'});
    await expect(runtime.compact()).rejects.toMatchObject({submission:'rejected'});
    sdk.messages=[new Promise(resolve=>{finishQueue=resolve;})];
    finish(success);
    await done();
    expect(settled).toBe(false);
    expect(sdk.queries).toHaveLength(2);
    finishQueue(success);
    await shutdown;
    expect(runtime.runtime().state).toBe('idle');
    expect(sdk.interrupts).toBe(0);
  } finally {
    controller.abort();
    sdkRuntime.releaseClaudeRuntime(session);
  }
});

it('reattaches to the running Claude query and preserves its accepted queue across a Web restart',async()=>{
  const {createTestDatabase} = await import('./helpers/database.js');
  const db = createTestDatabase();
  const {getAgent} = await import('../src/services/agents/index.js');
  const {serveRunner} = await import('../src/services/agents/runner/host.js');
  const {remoteAdapter} = await import('../src/services/agents/runner/client.js');
  const {RunnerTransport} = await import('../src/services/agents/runner/transport.js');
  const sdkRuntime = await import('../src/services/agents/claude/sdk-runtime.js');
  const local = getAgent('claude');
  const stop = await serveRunner(async()=>{});
  const connect = () => new RunnerTransport(async()=>{throw Error('unexpected host launch');});
  const first = connect(), second = connect();
  const before = remoteAdapter(local,first), after = remoteAdapter(local,second);
  const c = {session:{agent_id:'claude'},nativeId:session,projectPath:db.dir};
  const runtime = sdkRuntime.ensureClaudeRuntime(session,db.dir);
  let finish!:(value:unknown)=>void;
  sdk.messages=[new Promise(resolve=>{finish=resolve;})];
  try {
    await runtime.submit('question');
    await runtime.submit('follow-up','queued',[],undefined,true);
    expect((await before.runtime.read(c)).state).toBe('running');
    await first.close();
    expect(local.lifecycle.hasActiveTurns!()).toBe(true);
    expect(await after.input.hasQueuedFollowUp!(c)).toBe(true);
    expect((await after.runtime.read(c)).state).toBe('running');
    expect(sdk.queries).toHaveLength(1);
    sdk.messages=[Promise.resolve(success)];
    finish(success);
    await runtime.waitForIdle();
    expect(sdk.queries).toHaveLength(2);
    expect(local.lifecycle.hasActiveTurns!()).toBe(false);
    expect((await after.runtime.read(c)).state).toBe('idle');
    expect(sdk.interrupts).toBe(0);
  } finally {
    finish(success);
    await first.close();
    await second.close();
    sdkRuntime.releaseClaudeRuntime(session);
    await stop();
    db.cleanup();
  }
},20000);

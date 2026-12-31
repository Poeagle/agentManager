import { api, type Session } from '../src/lib/api';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheServerResources, newestServerResources, SERVER_RESOURCE_QUERY_KEY } from '../src/lib/server-resource-cache';
import { connectStream, setQueryClient, useStreamStore } from '../src/lib/websocket';

const resources = (seconds: number) => ({ server_resources: {
  sampled_at: `2026-10-13T08:00:${String(seconds).padStart(2, '0')}.000Z`,
  hostname: 'shared-server', uptime_seconds: 100,
  cpu: { usage_percent: seconds, core_count: 4, load_average_1m: 1 }, disk: null,
  memory: { total_bytes: 1000, used_bytes: 900, available_bytes: 100, usage_percent: 90 },
} });

class FakeWebSocket {
  static OPEN = 1; static CONNECTING = 0; static CLOSED = 3; static CLOSING = 2;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeWebSocket.instances.push(this); }
  close() { this.readyState = FakeWebSocket.CLOSED; this.onclose?.(); }
}

describe('shared resource stream cache', () => {
  let client: QueryClient;
  let socket: FakeWebSocket;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    client = new QueryClient();
    setQueryClient(client);
    useStreamStore.getState().clearEvents();
    connectStream();
    socket = FakeWebSocket.instances.at(-1)!;
    socket.onopen?.();
  });
  afterEach(() => {
    socket.close(); client.clear(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
  });
  it('keeps explicit tab names for the right user and project through automated title updates',()=>{
    const original={state:{'project:p':{terminalInstances:[{id:'s',label:'Session 1',customLabel:'旧名'}],
      hiddenSessionIds:['other'],terminalLabels:{other:'另一个'}},'project:other':{}}};
    const key=['workspace-state','me'];
    client.setQueryData(key,original);
    client.setQueryData(['workspace-state','another'],original);
    const rename=(name:string,automatic=false)=>socket.onmessage?.({data:JSON.stringify({type:'user.tab_state',
      data:JSON.stringify({projectId:'p',sessionId:'s',targetUserId:'me',action:'rename',name,automatic})})});
    rename('闲聊');
    rename('闲聊');
    rename('自动标题',true);
    expect(client.getQueryData(key)).toEqual({state:{'project:p':{
      terminalInstances:[{id:'s',label:'Session 1',customLabel:'闲聊'}],
      hiddenSessionIds:['other'],terminalLabels:{other:'另一个',s:'闲聊'}},'project:other':{}}});
    expect(client.getQueryData(['workspace-state','another'])).toEqual(original);
  });

  it('reconnects quickly after a restart, backs off and resets on success', () => {
    const start = FakeWebSocket.instances.length;
    for (const delay of [500, 1000, 2000, 3000, 3000, 500]) {
      const count = FakeWebSocket.instances.length;
      socket.close();
      vi.advanceTimersByTime(delay - 1);
      expect(FakeWebSocket.instances).toHaveLength(count);
      vi.advanceTimersByTime(251);
      expect(FakeWebSocket.instances).toHaveLength(count + 1);
      socket = FakeWebSocket.instances.at(-1)!;
      if (delay === 3000 && count === start + 4) socket.onopen?.();
    }
  });
  it('coalesces a workspace burst without dropping newer observations or updating rebound tabs', () => {
    const key = ['sessions'];
    const rows = Array.from({length:120}, (_,i) => ({id:'tab-'+i,native_session_id:'native-'+i}));
    client.setQueryData(key, {sessions:rows}, {updatedAt:11});
    const push = (i:number, second:number) => socket.onmessage?.({data:JSON.stringify({
      type:'session.runtime',session_id:'tab-'+i,data:JSON.stringify({runtime:{
        session_id:'native-'+i,observed_at:'2026-12-01T00:00:0'+second+'Z',state:second===2?'idle':'running',
      }}),
    })});
    const writes = vi.spyOn(client,'setQueryData');
    for (let i=0;i<rows.length;i++) push(i,2);
    push(1,1);
    client.setQueryData<{sessions:Session[]}>(key, current => ({sessions:current!.sessions.map((row,i) =>
      i===2 ? {...row,native_session_id:'replacement',agent_runtime:undefined} : row)}), {updatedAt:12});
    vi.advanceTimersByTime(20);
    const list = client.getQueryData<{sessions:Session[]}>(key)!;
    expect(list.sessions[2].agent_runtime).toBeUndefined();
    expect(list.sessions.filter(s=>s.agent_runtime?.state==='idle')).toHaveLength(119);
    expect(client.getQueryState(key)?.dataUpdatedAt).toBe(12);
    expect(writes.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('updates native status and question counts in both session caches immediately without invalidation or refetch',()=>{
    const base={id:'s',codex_session_id:'native',agent_runtime:{state:'running',observed_at:'2026-11-03T00:00:00Z'}};
    client.setQueryData(['sessions'],{sessions:[base]});client.setQueryData(['project-sessions','p'],{sessions:[base]});
    const historyKey = ['project-sessions', 'p', 'summary'];
    const historyRow = { id: 's', codex_session_id: 'native' };
    client.setQueryData(historyKey, { sessions: [historyRow], view: 'summary' });
    const runtime={session_id:'native',state:'idle',pending_question_count:1,observed_at:'2026-11-03T00:00:01Z',last_activity_at:'2026-11-03T00:00:01Z'};
    const push=(runtime:unknown)=>socket.onmessage?.({data:JSON.stringify({type:'session.runtime',session_id:'s',data:JSON.stringify({runtime})})});
    push(runtime);
    for(const key of [['sessions'],['project-sessions','p']]){expect(client.getQueryData<{sessions:Session[]}>(key)?.sessions[0].agent_runtime).toEqual(runtime);expect(client.getQueryState(key)?.isInvalidated).toBe(false);}
    expect(client.getQueryData(historyKey)).toEqual({ sessions: [historyRow], view: 'summary' });
    push({...runtime,state:'running',observed_at:'2026-11-03T00:00:00Z'});
    expect(client.getQueryData<{sessions:Session[]}>(['sessions'])?.sessions[0].agent_runtime?.state).toBe('idle');
    push({...runtime,session_id:'old-binding',state:'running'});expect(client.getQueryData<{sessions:Session[]}>(['sessions'])?.sessions[0].agent_runtime?.state).toBe('idle');
    expect(useStreamStore.getState().events).toHaveLength(0);
  });

  it('refreshes visible Codex quota and reports on server notices and after reconnect', async () => {
    const watch = (queryKey: readonly unknown[]) => {
      const load = vi.fn(async () => snapshot);
      const observer = new QueryObserver(client, { queryKey, queryFn: load, staleTime: Infinity });
      return { observer, close: observer.subscribe(() => {}) };
    };
    let snapshot = 1;
    const quota = watch(['agent-weekly-quota', 'codex', 'native']);
    const resetCredits = watch(['codex-reset-credits', 'native']);
    const balance = watch(['codex-engine-balance', 'provider']);
    const claudeBalance = watch(['claude-balance', 'team']);
    const report = watch(['codex-insights', 'native', false]);
    const group = watch(['codex-group-insights', 'group', false]);
    const other = watch(['agent-weekly-quota', 'claude', 'global']);
    const queries = [quota, resetCredits, balance, claudeBalance, report, group, other];
    const values = () => queries.map(query => query.observer.getCurrentResult().data);
    const push = (type: string) => socket.onmessage?.({ data: JSON.stringify({ type }) });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(values()).toEqual([1, 1, 1, 1, 1, 1, 1]);
      snapshot = 2;
      push('codex.account-status.updated');
      await vi.advanceTimersByTimeAsync(50);
      expect(values()).toEqual([2, 2, 2, 2, 1, 1, 1]);
      const daily=watch(['daily-user-usage','user']);
      await vi.advanceTimersByTimeAsync(0);
      snapshot = 3;
      push('codex.insights.updated');
      await vi.advanceTimersByTimeAsync(50);
      expect(values()).toEqual([2, 2, 2, 2, 3, 3, 1]);
      expect(daily.observer.getCurrentResult().data).toBe(3);
      daily.close();
      const future=watch(['fixture-insights','anthropic']);
      const native=watch(['claude-insights','anthropic']),otherProvider=watch(['claude-insights','other']);
      await vi.advanceTimersByTimeAsync(0);
      snapshot=7;
      for(let i=0;i<3;i++)socket.onmessage?.({data:JSON.stringify({type:'provider.usage.updated',data:JSON.stringify({agent:'claude',environment:'anthropic'})})});
      await vi.advanceTimersByTimeAsync(1500);
      expect(native.observer.getCurrentResult().data).toBe(7);
      expect(otherProvider.observer.getCurrentResult().data).toBe(3);
      expect(future.observer.getCurrentResult().data).toBe(3);
      socket.onmessage?.({data:JSON.stringify({type:'provider.usage.updated',data:JSON.stringify({agent:'fixture',environment:'anthropic'})})});
      await vi.advanceTimersByTimeAsync(1500);
      expect(future.observer.getCurrentResult().data).toBe(7);
      native.close();otherProvider.close();future.close();
      snapshot = 4;
      socket.onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      expect(values()).toEqual([4, 4, 4, 4, 4, 4, 1]);
    } finally {
      for (const query of queries) query.close();
    }
  });

  it.each(['session.final','conversation_new'])('refreshes one agent for %s and preserves other rows',async type=>{
    const audience={id:'a',project_id:'p',task:'initial'} as Session;
    const sibling={id:'b',project_id:'p',task:'separate'} as Session;
    const updated={...audience,content_summary:'latest reply'};
    const list=vi.spyOn(api.sessions,'list').mockResolvedValue({sessions:[updated]});
    try {
      client.setQueryData(['sessions'],{sessions:[audience,sibling]});
      client.setQueryData(['project-sessions','p'],{sessions:[audience,sibling]});
      client.setQueryData(['project-sessions','other'],{sessions:[]});
      socket.onmessage?.({data:JSON.stringify({type,session_id:'a',project_id:type==='conversation_new'?undefined:'p'})});
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledExactlyOnceWith(undefined,'p',expect.any(AbortSignal),'workspace','a');
      for(const key of [['sessions'],['project-sessions','p']]){
        expect(client.getQueryData(key)).toEqual({sessions:[updated,sibling]});
        expect(client.getQueryState(key)?.isInvalidated).toBe(false);
      }
      expect(client.getQueryState(['project-sessions','other'])?.isInvalidated).toBe(false);
    } finally { list.mockRestore(); }
  });

  it('refreshes history-only rows with lightweight metadata when the title changes', async () => {
    const key = ['project-sessions', 'p', 'summary'];
    const row = { id: 'history', project_id: 'p', task: 'Before' } as Session;
    const updated = { ...row, task: 'After' };
    client.setQueryData(key, { sessions: [row], view: 'summary' });
    const list = vi.spyOn(api.sessions, 'list').mockResolvedValue({ sessions: [updated], view: 'summary' });
    try {
      socket.onmessage?.({ data: JSON.stringify({ type: 'session.title', session_id: row.id, project_id: 'p' }) });
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledExactlyOnceWith(undefined, 'p', expect.any(AbortSignal), 'summary', row.id, true);
      expect(client.getQueryData(key)).toEqual({ sessions: [updated], view: 'summary' });
    } finally { list.mockRestore(); }
  });

  it('refreshes only the changed agent’s controls, and refreshes stale controls after reconnect', () => {
    const first = ['conversation-controls', 'child-a'];
    const second = ['conversation-controls', 'child-b'];
    client.setQueryData(first, { model: 'original' });
    client.setQueryData(second, { model: 'other' });
    socket.onmessage?.({ data: JSON.stringify({ type: 'session.controls', session_id: 'child-a' }) });
    expect(client.getQueryState(first)?.isInvalidated).toBe(true);
    expect(client.getQueryState(second)?.isInvalidated).toBe(false);
    expect(useStreamStore.getState().events).toHaveLength(0);
    socket.onopen?.();
    expect(client.getQueryState(second)?.isInvalidated).toBe(true);
  });

  it('drops inactive workspace reads across access changes and ignores late responses',async()=>{
    const first=['skills','one','u'],peer=['skills','two','u'];
    const memory=['shared-knowledge','one','project','items','memory','','u'];
    const usage=['daily-user-usage','u','Asia/Shanghai',1,'breakdown','engine'];
    const library=['skill-library','u'];
    for(const key of [first,peer,usage,library])client.setQueryData(key,'before');
    let release!:()=>void;
    const reading=client.prefetchQuery({queryKey:memory,queryFn:()=>new Promise<string>(resolve=>{release=()=>resolve('old');})});
    socket.onmessage?.({data:JSON.stringify({type:'project.access.changed',project_id:'one'})});
    release();
    await reading;
    expect(client.getQueryData(memory)).toBeUndefined();
    expect(client.getQueryData(first)).toBeUndefined();
    expect(client.getQueryData(peer)).toBe('before');
    socket.onmessage?.({data:JSON.stringify({type:'rbac.changed'})});
    for(const key of [peer,library,usage])expect(client.getQueryData(key)).toBeUndefined();
  });

  it('finishes a slow daily ranking through repeated notices and refreshes once after it resolves',async()=>{
    const queryKey=['daily-user-usage','u','Asia/Shanghai',1,'ranking'];
    const first=Promise.withResolvers<number>();
    const second=Promise.withResolvers<number>();
    const load=vi.fn(({signal}:{signal:AbortSignal})=>signal.aborted?Promise.reject():first.promise)
      .mockImplementationOnce(({signal})=>signal.aborted?Promise.reject():first.promise)
      .mockImplementationOnce(()=>second.promise);
    const observer=new QueryObserver(client,{queryKey,queryFn:load,staleTime:Infinity});
    const close=observer.subscribe(()=>{});
    try{
      for(const type of ['user.daily-usage','codex.insights.updated','user.daily-usage']){
        socket.onmessage?.({data:JSON.stringify({type,data:JSON.stringify({user_id:'u'})})});
        await vi.advanceTimersByTimeAsync(1600);
      }
      expect(load.mock.calls[0][0].signal.aborted).toBe(false);
      expect(load).toHaveBeenCalledTimes(1);
      first.resolve(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(observer.getCurrentResult().data).toBe(1);
      expect(load).toHaveBeenCalledTimes(2);
      second.resolve(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(observer.getCurrentResult().data).toBe(2);
    }finally{close();}
  });

  it('discards closed reports and stale knowledge when their sources publish changes',async()=>{
    const usage=['daily-user-usage','u','Asia/Shanghai',1,'breakdown','engine'];
    const other=['daily-user-usage','v','Asia/Shanghai',1,'breakdown','engine'];
    const memory=['shared-knowledge','one','project','items','memory','','u'];
    for(const key of [usage,other,memory])client.setQueryData(key,'old');
    socket.onmessage?.({data:JSON.stringify({type:'knowledge.published',data:JSON.stringify({scope:'project',project_id:'one',kind:'memory'})})});
    socket.onmessage?.({data:JSON.stringify({type:'user.daily-usage',data:JSON.stringify({user_id:'u'})})});
    await vi.advanceTimersByTimeAsync(1600);
    expect(client.getQueryData(usage)).toBeUndefined();
    expect(client.getQueryData(other)).toBe('old');
    expect(client.getQueryData(memory)).toBeUndefined();
  });

  it('loads saved knowledge when a change arrives before the agent’s first list response', async () => {
    const key = ['tab-knowledge-changes', 'tab-a', 'native-a'];
    const sibling = ['tab-knowledge-changes', 'tab-b', 'native-b'];
    let finishInitialList!: (value: { changes: unknown[] }) => void;
    const initialList = new Promise<{ changes: unknown[] }>(resolve => { finishInitialList = resolve; });
    const saved = { changes: [{ id: 'writing-rule', revision: 1 }] };
    const load = vi.fn().mockReturnValueOnce(initialList).mockResolvedValue(saved);
    const observer = new QueryObserver(client, { queryKey: key, queryFn: load });
    const unsubscribe = observer.subscribe(() => {});
    try {
      client.setQueryData(sibling, { changes: [] });
      expect(load).toHaveBeenCalledTimes(1);
      socket.onmessage?.({ data: JSON.stringify({ type: 'knowledge.changed', session_id: 'tab-a' }) });
      finishInitialList({ changes: [] });
      await vi.advanceTimersByTimeAsync(25);
      expect(observer.getCurrentResult().data).toEqual(saved);
      expect(client.getQueryState(sibling)?.isInvalidated).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('coalesces source and publication events and refreshes only the affected project', async () => {
    const source = ['tab-knowledge-changes', 'tab-a', 'native-a', 'project-a'];
    const peer = ['tab-knowledge-changes', 'tab-b', 'native-b', 'project-a'];
    const unrelated = ['tab-knowledge-changes', 'tab-c', 'native-c', 'project-b'];
    const skillLibrary = ['skill-library', 'project-a'];
    const loads = [source, peer, unrelated, skillLibrary].map(queryKey => {
      const load = vi.fn().mockResolvedValue({ changes: [] });
      const observer = new QueryObserver(client, { queryKey, queryFn: load });
      return { load, close: observer.subscribe(() => {}) };
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const publication = { type: 'knowledge.published', data: JSON.stringify({ scope: 'project', project_id: 'project-a', kind: 'memory' }) };
      for (const event of [publication, { type: 'knowledge.changed', session_id: 'tab-a' }, publication]) {
        socket.onmessage?.({ data: JSON.stringify(event) });
      }
      await vi.advanceTimersByTimeAsync(25);
      expect(loads.map(({ load }) => load.mock.calls.length)).toEqual([2, 2, 1, 1]);
      socket.onmessage?.({ data: JSON.stringify({ ...publication, data: JSON.stringify({ scope: 'platform', kind: 'memory' }) }) });
      await vi.advanceTimersByTimeAsync(25);
      expect(loads.map(({ load }) => load.mock.calls.length)).toEqual([3, 3, 2, 1]);
    } finally { for (const { close } of loads) close(); }
  });

  it('retries an interrupted workspace read when the platform connection returns', async () => {
    const key = ['workspace-state', 'user-fixture'];
    const available = ['workspace-state', 'another-user'];
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('Service restarting'))
      .mockResolvedValue({ state: { app: {} } });
    const options = { queryKey: key, queryFn: load, retry: false, retryOnMount: false, staleTime: Infinity };
    await expect(client.fetchQuery(options)).rejects.toThrow('Service restarting');
    const observer = new QueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    try {
      client.setQueryData(available, { state: {} });
      expect(load).toHaveBeenCalledTimes(1);
      socket.onopen?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().data).toEqual({ state: { app: {} } });
      expect(client.getQueryState(available)?.isInvalidated).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('updates the resource cache from a pushed sample without adding telemetry to session events', () => {
    const sample = resources(5);
    socket.onmessage?.({ data: JSON.stringify({ type: 'server.resources', data: JSON.stringify(sample) }) });
    expect(client.getQueryData(SERVER_RESOURCE_QUERY_KEY)).toEqual(sample);
    expect(useStreamStore.getState().events).toHaveLength(0);
  });

  it('keeps a newer pushed sample when an older message or delayed REST response arrives', () => {
    const latest = resources(10);
    cacheServerResources(client, latest);
    socket.onmessage?.({ data: JSON.stringify({ type: 'server.resources', data: JSON.stringify(resources(5)) }) });
    expect(client.getQueryData(SERVER_RESOURCE_QUERY_KEY)).toEqual(latest);
    expect(newestServerResources(latest, resources(0))).toBe(latest);
  });

  it('ignores invalid timestamps and malformed resource messages', () => {
    cacheServerResources(client, resources(5));
    socket.onmessage?.({ data: JSON.stringify({ type: 'server.resources', data: 'invalid' }) });
    const invalid = resources(10);
    invalid.server_resources.sampled_at = 'invalid';
    cacheServerResources(client, invalid);
    expect(client.getQueryData(SERVER_RESOURCE_QUERY_KEY)).toEqual(resources(5));
  });

  it('refreshes expanded project sessions on lifecycle events and keeps live state pushes free of session refetches', () => {
    client.setQueryData(['sessions'], { sessions: [] });
    client.setQueryData(['project-sessions', 'p1'], { sessions: [] });
    socket.onmessage?.({ data: JSON.stringify({ type: 'session.state', session_id: 's1', data: JSON.stringify({ processState: 'idle' }) }) });
    expect(client.getQueryState(['sessions'])?.isInvalidated).toBe(false);
    expect(client.getQueryState(['project-sessions', 'p1'])?.isInvalidated).toBe(false);
    socket.onmessage?.({ data: JSON.stringify({ type: 'session_end', session_id: 's1' }) });
    expect(client.getQueryState(['sessions'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['project-sessions', 'p1'])?.isInvalidated).toBe(true);
    expect(useStreamStore.getState().liveStates.s1).toBeUndefined();
  });

  it('drops old PTY state and refreshes the global and project lists after a stream reconnect', () => {
    client.setQueryData(['sessions'], { sessions: [] });
    client.setQueryData(['project-sessions', 'p1'], { sessions: [] });
    socket.onmessage?.({ data: JSON.stringify({ type: 'session.state', session_id: 's1', data: JSON.stringify({ processState: 'idle' }) }) });
    socket.onopen?.();
    expect(client.getQueryState(['sessions'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['project-sessions', 'p1'])?.isInvalidated).toBe(true);
    expect(useStreamStore.getState().liveStates.s1).toBeUndefined();
  });

  it.each(['session.lifecycle','conversation_new'])('cancels the initial read for the affected project on %s', async type => {
    const affected = ['project-sessions', 'p1'];
    const other = ['project-sessions', 'p2'];
    client.setQueryData(other, { sessions: [] });
    let complete!: (value: { sessions: { id: string; status: string }[] }) => void;
    const initial = client.fetchQuery({ queryKey: affected, queryFn: ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ sessions: [] }));
      complete = resolve;
    }) }).catch(() => undefined);
    socket.onmessage?.({ data: JSON.stringify({ type, session_id: 's1', project_id: 'p1' }) });
    complete({ sessions: [{ id: 's1', status: 'running' }] });
    await initial;
    expect(client.getQueryData(affected)).toBeUndefined();
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  });

  it('applies deletion results to their own project and refreshes lists only when that project drains', () => {
    const firstProject = Array.from({ length: 26 }, (_, index) => ({ id: `a-${index}`, record_deletion: 'pending' }));
    const secondProject = Array.from({ length: 33 }, (_, index) => ({ id: `b-${index}` }));
    client.setQueryData(['sessions'], { sessions: [...firstProject, ...secondProject] });
    client.setQueryData(['project-sessions', 'a'], { sessions: firstProject });
    client.setQueryData(['project-sessions', 'b'], { sessions: secondProject });
    client.setQueryData(['project-sessions', 'a', 'summary'], { sessions: firstProject, view: 'summary' });
    client.setQueryData(['project-sessions', 'b', 'summary'], { sessions: secondProject, view: 'summary' });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const complete = (id: string, state: 'deleted' | 'failed', projectPending: boolean) => socket.onmessage?.({
      data: JSON.stringify({ type: 'session.record-deletion', session_id: id, project_id: 'a',
        data: JSON.stringify({ state, project_pending: projectPending }) }),
    });

    complete('a-0', 'failed', true);
    for (const row of firstProject.slice(1, -1)) complete(row.id, 'deleted', true);
    expect(invalidate).not.toHaveBeenCalled();
    expect(client.getQueryData(['project-sessions', 'a'])).toEqual({ sessions: [{ id: 'a-0', record_deletion: 'failed' }, firstProject.at(-1)] });
    expect(client.getQueryData(['project-sessions', 'b'])).toEqual({ sessions: secondProject });
    expect(client.getQueryData(['project-sessions', 'a', 'summary'])).toEqual({
      sessions: [{ id: 'a-0', record_deletion: 'failed' }, firstProject.at(-1)], view: 'summary',
    });
    complete('a-25', 'deleted', false);
    expect(client.getQueryData(['sessions'])).toEqual({ sessions: [{ id: 'a-0', record_deletion: 'failed' }, ...secondProject] });
    expect(client.getQueryData(['project-sessions', 'a', 'summary'])).toEqual({
      sessions: [{ id: 'a-0', record_deletion: 'failed' }], view: 'summary',
    });
    expect(client.getQueryData(['project-sessions', 'b', 'summary'])).toEqual({ sessions: secondProject, view: 'summary' });
    expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual([['project-sessions', 'a'], ['sessions'], ['admin-monitor']]);
  });

  it('cancels an older list response that could put a deleted row back', async () => {
    const key = ['project-sessions', 'project'];
    const oldList = { sessions: [{ id: 'deleted' }] };
    client.setQueryData(key, oldList);
    let finish!: (list: typeof oldList) => void;
    let signal: AbortSignal | undefined;
    const fetching = client.fetchQuery({ queryKey: key, queryFn: (context) => {
      signal = context.signal;
      return new Promise<typeof oldList>(resolve => { finish = resolve; });
    } }).catch(() => undefined);
    socket.onmessage?.({ data: JSON.stringify({ type: 'session.record-deletion', session_id: 'deleted', project_id: 'project',
      data: JSON.stringify({ state: 'deleted', project_pending: true }) }) });
    finish(oldList);
    await fetching;
    expect(signal?.aborted).toBe(true);
    expect(client.getQueryData(key)).toEqual({ sessions: [] });
  });
});

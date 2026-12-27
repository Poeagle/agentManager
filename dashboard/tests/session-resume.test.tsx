import {calibrateServerClock,resetServerClock} from '../src/lib/display-clock';
import { QueryObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { api, type Session } from '../src/lib/api';
import { useSessionResume } from '../src/lib/use-session-resume';
import { SessionResumeFeedback } from '../src/components/SessionResumeFeedback';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return { ...actual, api: { ...actual.api, sessions: { ...actual.api.sessions, resume: vi.fn(), reload:vi.fn(), newConversation:vi.fn() } } };
});

const ended: Session = {
  id: 'session-1', project_id: 'project-1', task: 'Review code', status: 'completed',
  cli_type: 'codex', codex_session_id: 'native-conversation', pid: null, started_at: null,
  completed_at: '2026-10-13T03:00:00Z', exit_code: 0, created_at: '2026-10-12T00:00:00Z',
};
const resumed: Session = { ...ended, status: 'running', completed_at: null, exit_code: null };
const managed: Session = {
  ...ended,
  id: 'managed-1',
  cli_type: 'claude',
  claude_session_id: 'native-claude',
  agent: {
    id: 'claude',
    label: 'Claude',
    sessionHost: 'managed',
    presentation: { icon: 'claude', color: '#D97757' },
    capabilities: { history: true, launch: true, newConversation: true } as unknown as Session['agent']['capabilities'],
  },
};

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions'], { sessions: [ended] });
  client.setQueryData(['project-sessions', ended.project_id], { sessions: [ended] });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(() => useSessionResume('project-1'), { wrapper }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.sessions.resume).mockResolvedValue({ ok: true, session: resumed });
});
afterEach(() => {resetServerClock();vi.useRealTimers();});

describe('manual session resume feedback', () => {
  it('shows starting immediately and prevents duplicate launches while pending', async () => {
    let finish!: (value: { ok: boolean; session: Session }) => void;
    vi.mocked(api.sessions.resume).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { result } = setup();
    let request!: Promise<void>;
    act(() => {
      request = result.current.resume(ended.id);
      void result.current.resume(ended.id);
    });
    expect(result.current.states[ended.id].phase).toBe('starting');
    expect(api.sessions.resume).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ ok: true, session: resumed }); await request; });
    expect(result.current.states[ended.id].phase).toBe('ready');
  });

  it('shows reload progress until the managed session responds',async()=>{
    let finish!:(value:{ok:boolean;session:Session})=>void;
    vi.mocked(api.sessions.reload).mockReturnValue(new Promise(resolve=>finish=resolve));
    const {result}=setup();let request!:Promise<void>;
    act(()=>{request=result.current.reload(ended.id);});
    expect(result.current.states[ended.id]).toMatchObject({action:'reload',phase:'starting'});
    await act(async()=>{finish({ok:true,session:resumed});await request;});
    expect(result.current.states[ended.id].phase).toBe('ready');
  });

  it('updates both session caches so stale history cannot keep the resumed tab ended', async () => {
    const { result, client } = setup();
    await act(() => result.current.resume(ended.id));
    for (const key of [['sessions'], ['project-sessions', 'project-1']]) {
      expect(client.getQueryData(key)).toEqual({ sessions: [resumed] });
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(result.current.states[ended.id].phase).toBe('ready');
  });

  it('marks a managed new conversation ready without waiting for a terminal callback', async () => {
    const next={...managed,task:'新会话',claude_session_id:'native-new'};
    vi.mocked(api.sessions.newConversation).mockResolvedValue({ok:true,session:next});
    const {result}=setup();
    await act(()=>result.current.newConversation(managed.id,{model:'claude-sonnet-5-5',effort:''}));
    expect(result.current.states[managed.id].phase).toBe('ready');
    expect(api.sessions.newConversation).toHaveBeenCalledWith(managed.id,{model:'claude-sonnet-5-5',effort:''});
  });
  it('returns the newly created native identity and forwards the expected source identity',async()=>{
    const next={...managed,task:'新会话',native_session_id:'created-native',claude_session_id:'created-native'};
    vi.mocked(api.sessions.newConversation).mockResolvedValue({ok:true,session:next} as any);
    const {result}=setup();let native:string|undefined;
    await act(async()=>{native=await result.current.newConversation(managed.id,undefined,'source-native');});
    expect(native).toBe('created-native');expect(api.sessions.newConversation).toHaveBeenCalledWith(managed.id,undefined,'source-native');
  });

  it('exposes request errors and allows an explicit retry', async () => {
    vi.mocked(api.sessions.resume).mockRejectedValueOnce(new Error('Project path not found'));
    const { result, client } = setup();
    await act(() => result.current.resume(ended.id));
    expect(result.current.states[ended.id]).toMatchObject({ phase: 'error', error: 'Project path not found' });
    expect(client.getQueryData(['sessions'])).toEqual({ sessions: [ended] });
    await act(() => result.current.resume(ended.id));
    expect(api.sessions.resume).toHaveBeenCalledTimes(2);
    expect(result.current.states[ended.id].phase).toBe('ready');
  });

  it('clears success feedback after three seconds', async () => {
    vi.useFakeTimers();
    const { result } = setup();
    await act(() => result.current.resume(ended.id));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(result.current.states[ended.id]).toBeUndefined();
  });

  it('clears feedback and its timer when the agent is closed', async () => {
    vi.useFakeTimers();
    const { result } = setup();
    await act(() => result.current.resume(ended.id));
    const existingTimers = vi.getTimerCount();
    act(() => result.current.forget(ended.id));
    expect(result.current.states[ended.id]).toBeUndefined();
    expect(vi.getTimerCount()).toBe(existingTimers - 1);
  });

  it('shows elapsed time and a slow-connection message without inventing percentage progress', () => {
    vi.useFakeTimers();
    const startedAt=Date.now()-112000;
    calibrateServerClock(startedAt,0);
    render(<SessionResumeFeedback state={{ phase: 'starting', startedAt }} onDismiss={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('starting session');
    expect(screen.getByText('0s')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(15000); });
    expect(screen.getByText('15s')).toBeInTheDocument();
    expect(screen.getByText(/taking longer than usual/)).toBeInTheDocument();
  });

  it('makes a failed resume visible with the server error', () => {
    render(<SessionResumeFeedback state={{ phase: 'error', startedAt: Date.now(), error: 'Project path not found' }} onDismiss={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Resume failed');
    expect(screen.getByRole('alert')).toHaveTextContent('Project path not found');
  });

  it('lets the user dismiss a failed session action notice', () => {
    const onDismiss = vi.fn();
    render(<SessionResumeFeedback state={{ phase: 'error', startedAt: Date.now(), error: 'New session failed' }} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole('button', { name: '关闭错误提示' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

it.each([ended,managed])('applies the $cli_type switch receipt without refetching both active lists',async session=>{
  const {client,result}=setup();
  const keys=[['sessions'],['project-sessions','project-1']];
  const read=vi.fn(async()=>({sessions:[session]}));
  const unsubscribe=keys.map(queryKey=>new QueryObserver(client,{queryKey,queryFn:read,refetchOnMount:false}).subscribe(()=>{}));
  const next={...session,task:'fresh'};
  try {
    for(const brief of [false,true]){
      vi.mocked(api.sessions.newConversation).mockResolvedValue({ok:true,session:next,previous_conversation_deletion:'pending'});
      await act(()=>result.current.newConversation(session.id,undefined,undefined,undefined,brief));
      for(const key of keys)expect(client.getQueryData<{sessions:Session[]}>(key)?.sessions[0]).toEqual(next);
      expect(read).not.toHaveBeenCalled();
    }
    vi.mocked(api.sessions.newConversation).mockResolvedValue({ok:true,session:next,previous_conversation_deletion:'failed',warning:'cleanup failed'});
    await act(()=>result.current.newConversation(session.id));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {unsubscribe.forEach(stop=>stop());client.clear();}
});

it.each([ended,managed])('does not pull intermediate $cli_type lists during a local switch and still observes other tabs',async session=>{
  const {connectStream,setQueryClient}=await import('../src/lib/websocket');
  let socket!: {onmessage?:(evt:{data:string})=>void};
  vi.stubGlobal('WebSocket',class { readyState=3;close(){} constructor(){socket=this as typeof socket;} });
  const {client,result}=setup();
  let finish!:(value:{ok:true;session:Session;previous_conversation_deletion:'pending'})=>void;
  vi.mocked(api.sessions.newConversation).mockReturnValue(new Promise(resolve=>{finish=resolve;}));
  const target=['project-sessions','project-1'];
  client.setQueryData(target,{sessions:[session]});
  const read=vi.fn(async()=>({sessions:[session]}));
  const stop=new QueryObserver(client,{queryKey:target,queryFn:read,refetchOnMount:false}).subscribe(()=>{});
  const row=vi.spyOn(api.sessions,'list').mockResolvedValue({sessions:[session]});
  const send=(type:string,id=session.id)=>socket.onmessage?.({data:JSON.stringify({type,session_id:id,project_id:'project-1'})});
  let pending!:Promise<unknown>;
  try{
    setQueryClient(client);connectStream();
    act(()=>{pending=result.current.newConversation(session.id);});
    await act(async()=>{send('session.lifecycle');send('session_resume');send('conversation_new');});
    expect(read).not.toHaveBeenCalled();
    expect(row).not.toHaveBeenCalled();
    await act(async()=>{send('session.lifecycle','sibling');});
    expect(read).toHaveBeenCalledTimes(1);
    await act(async()=>{finish({ok:true,session,previous_conversation_deletion:'pending'});await pending;});
    await act(async()=>{send('session.lifecycle');});
    expect(read).toHaveBeenCalledTimes(2);
  }finally{stop();row.mockRestore();client.clear();vi.unstubAllGlobals();}
});

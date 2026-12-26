import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectView } from '../src/components/ProjectView';
import { MoveAgentsDialog } from '../src/components/MoveAgentsDialog';
import { api, ApiError, type Project, type Session } from '../src/lib/api';
import { useStreamStore } from '../src/lib/websocket';
import { sessionAgent } from '../src/lib/agents';

vi.mock('../src/components/Terminal', () => ({ Terminal: ({ sessionId, onConnectionError }: { sessionId: string; onConnectionError?:(id:string,message:string)=>void }) => <div>Live terminal {sessionId}<button onClick={()=>onConnectionError?.(sessionId,'Session not found or not running')}>模拟连接失败</button></div> }));
vi.mock('../src/components/SessionWorkspacePane', () => ({SessionWorkspacePane: ({session,renderTerminal}: {session:Session;renderTerminal:(visible:boolean,suspend:boolean,onReady:()=>void)=>React.ReactNode})=><div data-testid="session-pane" data-native-id={session.codex_session_id||''}>{renderTerminal(true,false,()=>{})}</div>}));
vi.mock('../src/components/HistoryViewer', () => ({ HistoryViewer: ({ sessionId, onResume }: { sessionId: string; onResume?: () => void }) => <div>History {sessionId}{onResume && <button onClick={onResume}>恢复会话</button>}</div> }));
vi.mock('../src/components/FileExplorer', () => ({ FileExplorer: () => null }));
vi.mock('../src/components/GitPanel', () => ({ GitPanel: () => null }));
vi.mock('../src/components/ProjectSkillsPanel', () => ({ ProjectSkillsPanel: () => null }));
vi.mock('../src/components/ScheduledTasksPanel', () => ({ ScheduledTasksPanel: () => null }));
vi.mock('../src/lib/api', async (original) => {
  const actual = await original<typeof import('../src/lib/api')>();
  return { ...actual, api: { ...actual.api, codexEnvironments: { ...actual.api.codexEnvironments, list: vi.fn(async()=>({environments:[{id:"native",name:"默认 Codex",kind:"native",enabled:true,allowed_user_ids:null}]})) },
    projects: { ...actual.api.projects, list: vi.fn() },
    sessions: { ...actual.api.sessions, list: vi.fn(), create: vi.fn(), get: vi.fn(), resume: vi.fn(), discoverable: vi.fn(), nativeChildren: vi.fn(), nativeChildReplies: vi.fn() },
    userState: { ...actual.api.userState, getAll: vi.fn(), set: vi.fn() },
  } };
});

const oldSession: Session = {
  id: 'old-session', project_id: 'p1', task: 'Earlier conversation', status: 'completed', cli_type: 'codex',
  codex_session_id: 'native-history', pid: null, started_at: null, completed_at: '2026-10-01T08:00:00Z',
  exit_code: 0, created_at: '2026-10-01T07:00:00Z',
};
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  vi.mocked(api.projects.list).mockResolvedValue({ projects: [] });
  vi.mocked(api.sessions.discoverable).mockResolvedValue({ sessions: [] });
  vi.mocked(api.sessions.list).mockImplementation(async (_status, projectId) => ({ sessions: projectId ? [oldSession] : [] }));
  vi.mocked(api.userState.set).mockResolvedValue({ ok: true });
  vi.mocked(api.userState.getAll).mockResolvedValue({ state: {} });
});

describe('project workspace navigation', () => {
  it('continues after one blocked move and reports uncertain delivery without retrying',async()=>{
    const moved={...oldSession,project_id:'target'};
    const finish=vi.fn(async()=>{});
    const call=vi.spyOn(api.sessions,'moveProject')
      .mockRejectedValueOnce(new ApiError('任务正在运行',409))
      .mockResolvedValueOnce({session:moved})
      .mockRejectedValueOnce(new TypeError('offline'));
    try {
      render(<QueryClientProvider client={new QueryClient()}><MoveAgentsDialog move={{source:'p1',target:'target',items:['A','B','C'].map(id=>({id,label:id,native:id}))}}
        projects={[{id:'target',name:'目标',path:'/work'} as Project]} onFinish={finish} onClose={()=>{}}/></QueryClientProvider>);
      await userEvent.click(screen.getByText('确认移动'));
      expect(await screen.findByRole('alert')).toHaveTextContent('A · 任务正在运行');
      expect(screen.getByRole('alert')).toHaveTextContent('C · 结果待确认');
      expect(call.mock.calls.map(args=>args[0])).toEqual(['A','B','C']);
      expect(finish).toHaveBeenCalledWith(moved,'target');
    }finally{call.mockRestore();}
  });
  it.each(['expansion', 'search'])('loads native children for preview branches and discovers the rest on %s', async mode => {
    const agent = sessionAgent(oldSession);
    const sessions = Array.from({ length: 30 }, (_, i) => ({
      ...oldSession, id: 'row-' + i, codex_session_id: 'thread-' + i, task: 'Agent ' + i,
      status: 'running' as const, agent: { ...agent, capabilities: { ...agent.capabilities, nativeChildren: true } },
    }));
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions });
    vi.mocked(api.sessions.nativeChildren).mockImplementation(async id => ({ children: id === 'row-20' ? [{
      id: 'hidden-child', parent_id: null, name: 'Ada', role: 'explorer', model: 'model-a', status: 'running', updated_at: null,
    }] : [] }));
    vi.mocked(api.sessions.nativeChildReplies).mockResolvedValue({ replies: ['来自预览范围外的回复'] });
    vi.mocked(api.userState.getAll).mockResolvedValue({ state: { 'project:p1': {
      terminalInstances: sessions.map(row => ({ id: row.id, label: row.task, customLabel: row.task })),
      activeTerminalId: 'row-29',
    } } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const project = (filter: string) => <QueryClientProvider client={client}>
      <ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1"
        sessionNavigationExpanded navigationFilter={filter} />
    </QueryClientProvider>;
    const view = render(project(''));
    try {
      const requested = () => new Set(vi.mocked(api.sessions.nativeChildren).mock.calls.map(([id]) => id));
      const more = await screen.findByRole('button', { name: /展开其余/ });
      await waitFor(() => expect(requested()).toContain('row-29'));
      expect(requested().size).toBe(6);
      if (mode === 'expansion') {
        fireEvent.click(more);
      } else {
        view.rerender(project('ada'));
      }
      await waitFor(() => expect(requested().size).toBe(sessions.length));
      fireEvent.click(await screen.findByRole('button', { name: 'Ada' }));
      expect(await screen.findByText('来自预览范围外的回复')).toBeVisible();
      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it('keeps cancelled records in their project history with a visible delete action', async () => {
    const previous = { ...oldSession, status: 'cancelled' as const };
    const other = { ...previous, id: 'other-session', project_id: 'p2', task: 'Other project record' };
    vi.mocked(api.sessions.list).mockImplementation(async (_status, projectId) => ({
      sessions: projectId === 'p1' ? [previous] : [previous, other],
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const focusHandled = vi.fn();
    const project = (focusSessionId: string | null) => <QueryClientProvider client={client}>
      <ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1" sessionNavigationExpanded
        focusSessionId={focusSessionId} onFocusSessionHandled={focusHandled} />
    </QueryClientProvider>;
    const view = render(project('__workspace_history:p2'));
    const user = userEvent.setup();
    try {
      const sidebar = screen.getByRole('complementary', { name: '会话列表' });
      expect(screen.queryByRole('table', { name: '会话历史' })).not.toBeInTheDocument();
      expect(focusHandled).not.toHaveBeenCalled();
      view.rerender(project('__workspace_history:p1'));
      const records = await screen.findByRole('table', { name: '会话历史' });
      expect(focusHandled).toHaveBeenCalledOnce();
      view.rerender(project(null));
      expect(within(sidebar).queryByRole('button', { name: '会话记录', exact: true })).not.toBeInTheDocument();
      expect(await within(records).findByRole('button', { name: '删除会话 Earlier conversation' })).toBeVisible();
      expect(within(records).queryByText('Other project record')).not.toBeInTheDocument();
      expect(within(sidebar).queryByRole('button', { name: 'Earlier conversation', exact: true })).not.toBeInTheDocument();

      expect(screen.queryByRole('button', { name: '恢复或接管会话' })).not.toBeInTheDocument();
      await user.click(within(records).getByRole('button', { name: 'Earlier conversation', exact: true }));
      expect(screen.queryByRole('table', { name: '会话历史' })).not.toBeInTheDocument();
      expect(within(sidebar).getByRole('button', { name: 'Earlier conversation', exact: true })).toHaveAttribute('aria-current', 'true');
    } finally { view.unmount(); client.clear(); }
  });

  it('clears the restoring indicator as soon as a managed Claude session is ready', async () => {
    const original = { ...oldSession, cli_type: 'claude', native_session_id: 'managed-native' };
    const descriptor = sessionAgent(original);
    const ended: Session = { ...original, agent: { ...descriptor, sessionHost: 'managed', capabilities: { ...descriptor.capabilities, runtime: true } },
      agent_runtime: { source: 'claude', session_id: 'managed-native', state: 'idle', observed_at: '2026-10-01T07:59:00Z', last_activity_at: null, reason: 'fixture' } };
    const running: Session = { ...ended, status: 'running', completed_at: null };
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [ended] });
    vi.mocked(api.sessions.resume).mockImplementation(async () => {
      vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [running] });
      return { ok: true, session: running };
    });
    vi.mocked(api.userState.getAll).mockResolvedValue({ state: { 'project:p1': {
      terminalInstances: [{ id: ended.id, label: ended.task }], activeTerminalId: ended.id,
    } } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1" sessionNavigationExpanded /></QueryClientProvider>);
    try {
      expect(await screen.findByRole('img', { name: '会话已停止 · 可恢复' })).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: '恢复会话' }));
      expect(await screen.findByRole('img', { name: 'Claude 本轮已结束 · 等待输入' })).toBeVisible();
      expect(screen.queryByRole('img', { name: '正在恢复会话' })).not.toBeInTheDocument();
    } finally { view.unmount(); client.clear(); }
  });
  it.each(['codex', 'claude'] as const)('orders %s and terminal agents by activity at one-minute intervals', async cliType => {
    const agent = sessionAgent({ ...oldSession, cli_type: cliType });
    const sessions: Session[] = [
      { ...oldSession, id: 'unknown-a', task: 'Unknown A' },
      { ...oldSession, id: 'terminal', task: 'Terminal', cli_type: 'claude', mode: 'terminal',
        status: 'running', completed_at: null, last_activity_at: '2026-10-01T09:00:00Z' },
      { ...oldSession, id: 'unknown-b', task: 'Unknown B' },
      {
        ...oldSession, id: 'native', task: 'Native session', cli_type: cliType, status: 'running', completed_at: null,
        agent: { ...agent, capabilities: { ...agent.capabilities, runtime: true } },
        agent_runtime: {
          source: cliType === 'codex' ? 'codex_rollout' : 'claude', session_id: 'native-history', state: 'running',
          last_activity_at: '2026-10-01T10:00:00Z', observed_at: '2026-10-01T11:00:00Z', reason: 'fixture',
        },
      },
    ];
    const saved = {
      terminalInstances: [sessions[0], sessions[1], sessions[3], sessions[2]]
        .map(session => ({ id: session.id, label: session.task, customLabel: session.task })),
      activeTerminalId: 'native',
    };
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions });
    vi.mocked(api.userState.getAll).mockResolvedValue({ state: { 'project:p1': saved } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const view = render(<QueryClientProvider client={client}>
      <ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1" sessionNavigationExpanded />
    </QueryClientProvider>);
    const expectOrder = (labels: string[]) => {
      const nav = within(screen.getByRole('navigation', { name: 'agent 列表' }));
      expect(nav.getAllByRole('button', { name: /^(Native session|Terminal|Unknown [AB])$/ })
        .map(button => button.querySelector('.truncate')?.textContent)).toEqual(labels);
    };
    try {
      const initialOrder = ['Native session', 'Terminal', 'Unknown A', 'Unknown B'];
      await waitFor(() => expectOrder(initialOrder));
      const terminalLabel = screen.getByText('Terminal', { exact: true, selector: '.workspace-tab-button span.truncate' });
      const before = terminalLabel.getAttribute('title');
      act(() => useStreamStore.getState().setActivity('terminal', Date.parse('2026-10-01T12:00:00Z')));
      expect(terminalLabel.getAttribute('title')).not.toBe(before);
      expectOrder(initialOrder);
      const nativeLabel = screen.getByText('Native session', { exact: true, selector: '.workspace-tab-button span.truncate' });
      const previousNativeTitle = nativeLabel.getAttribute('title');
      const updated = sessions.map(session => session.agent_runtime ? {
        ...session, agent_runtime: { ...session.agent_runtime, last_activity_at: '2026-10-01T13:00:00Z', observed_at: '2026-10-01T13:00:00Z' },
      } : session);
      vi.mocked(api.sessions.list).mockResolvedValue({ sessions: updated });
      await act(async () => { await client.invalidateQueries({ queryKey: ['project-sessions', 'p1'] }); });
      await waitFor(() => expect(nativeLabel.getAttribute('title')).not.toBe(previousNativeTitle));
      expectOrder(initialOrder);
      act(() => useStreamStore.getState().setActivity('terminal', Date.parse('2026-10-01T14:00:00Z')));
      act(() => vi.advanceTimersByTime(59_999));
      expectOrder(initialOrder);
      act(() => vi.advanceTimersByTime(1));
      const nextOrder = ['Terminal', 'Native session', 'Unknown A', 'Unknown B'];
      expectOrder(nextOrder);
      expect(screen.getByRole('button', { name: 'Native session', exact: true })).toHaveAttribute('aria-current', 'true');

      const terminalRow = terminalLabel.closest('.workspace-tab')!;
      const nativeRow = nativeLabel.closest('.workspace-tab')!;
      const dataTransfer = { setData: vi.fn(), dropEffect: '', effectAllowed: '' };
      fireEvent.dragStart(nativeRow, { dataTransfer });
      fireEvent.dragOver(terminalRow, { dataTransfer });
      fireEvent.drop(terminalRow, { dataTransfer });
      expectOrder(initialOrder);
      await act(async () => {
        await vi.waitFor(() => expect(api.userState.set).toHaveBeenCalledWith('project:p1', expect.objectContaining({
          terminalInstances: ['native', 'terminal', 'unknown-a', 'unknown-b'].map(id => expect.objectContaining({ id })),
        })));
      });
      act(() => vi.advanceTimersByTime(60_000));
      expectOrder(nextOrder);
    } finally {
      view.unmount();
      client.clear();
      useStreamStore.setState({ activityAt: {} });
      vi.useRealTimers();
    }
  });

  it.each([
    ['completed', '已完成'],
    ['failed', '失败'],
    ['interrupted', '已中断'],
    ['unknown', '状态未知'],
  ] as const)('hides %s native children while keeping their running descendants and opened replies', async (status, statusLabel) => {
    const parent = {...oldSession, id: 'parent', task: '开发', status: 'running' as const};
    const descriptor = sessionAgent(parent);
    const root = {...parent, agent: {...descriptor, capabilities: {...descriptor.capabilities, nativeChildren: true}}};
    const platformChild = {...oldSession, id: 'platform-child', task: '设计', parent_session_id: parent.id, status: 'running' as const};
    const child = {id: 'native-worker', parent_id: null, name: 'Ada', role: 'explorer', model: 'model-a', status: 'running' as const, updated_at: null};
    const nested = {...child, id: 'nested-worker', parent_id: child.id, name: 'Rice'};
    const finished = {...child, id: 'finished-worker', name: 'Finished', status: 'completed' as const};
    const failed = {...child, id: 'failed-worker', name: 'Failed', status: 'failed' as const};
    const idle = {...child, id: 'idle-worker', name: 'Bernoulli', status: 'idle' as const};
    vi.mocked(api.sessions.list).mockResolvedValue({sessions: [root, platformChild]});
    vi.mocked(api.sessions.nativeChildren).mockResolvedValue({children: [child, nested, finished, failed, idle]});
    vi.mocked(api.sessions.nativeChildReplies).mockResolvedValue({replies: ['已核对 SQL 统计。']});
    vi.mocked(api.userState.getAll).mockResolvedValue({state: {'project:p1': {
      terminalInstances: [root, platformChild].map(session => ({id: session.id, label: session.task, customLabel: session.task})),
      activeTerminalId: root.id,
    }}});
    const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
    const workspace = () => <QueryClientProvider client={client}><ProjectView currentUserId="u1"
      projectId="p1" projectPath="/workspace/p1" projectName="Workspace" sessionNavigationExpanded /></QueryClientProvider>;
    const user = userEvent.setup();
    let view = render(workspace());
    try {
      const navigation = await screen.findByRole('navigation', {name: 'agent 列表'});
      const ada = await within(navigation).findByRole('button', {name: 'Ada', exact: true});
      expect(ada).toHaveAccessibleDescription('运行中');
      expect(within(ada).getByText('运行中')).toBeVisible();
      const bernoulli = within(navigation).getByRole('button', {name: 'Bernoulli', exact: true});
      expect(bernoulli).toHaveAccessibleDescription('空闲');
      expect(within(bernoulli).getByText('空闲')).toBeVisible();
      expect(within(navigation).queryByRole('button', {name: 'Finished', exact: true})).not.toBeInTheDocument();
      expect(within(navigation).queryByRole('button', {name: 'Failed', exact: true})).not.toBeInTheDocument();
      expect(ada.closest('.workspace-tab')).toHaveAttribute('data-parent-session-id', 'parent');
      expect(within(navigation).getByRole('button', {name: 'Rice', exact: true}).closest('.workspace-tab'))
        .toHaveAttribute('data-parent-session-id', 'native-child:parent:native-worker');
      expect(within(navigation).getByRole('button', {name: '设计', exact: true}).closest('.workspace-tab'))
        .toHaveAttribute('data-parent-session-id', 'parent');
      await user.click(within(navigation).getByRole('button', {name: '收起 开发 的子会话'}));
      expect(within(navigation).queryByRole('button', {name: 'Ada', exact: true})).not.toBeInTheDocument();
      await user.click(within(navigation).getByRole('button', {name: '展开 开发 的子会话'}));
      await user.click(within(navigation).getByRole('button', {name: 'Ada', exact: true}));
      const details = within(screen.getByRole('dialog', {name: 'Ada'}));
      expect(await details.findByText('已核对 SQL 统计。')).toBeVisible();
      expect(api.sessions.nativeChildReplies).toHaveBeenCalledWith(root.id, child.id, expect.any(AbortSignal));
      vi.mocked(api.sessions.nativeChildren).mockResolvedValue({children: [{...child, status}, nested, finished, failed]});
      await act(async () => { await client.invalidateQueries({queryKey: ['native-agent-children', root.id]}); });
      await waitFor(() => expect(within(navigation).queryByRole('button', {name: 'Ada', exact: true})).not.toBeInTheDocument());
      expect(within(navigation).getByRole('button', {name: 'Rice', exact: true}).closest('.workspace-tab'))
        .toHaveAttribute('data-parent-session-id', 'parent');
      expect(details.getByText(new RegExp(statusLabel))).toBeVisible();
      expect(api.sessions.create).not.toHaveBeenCalled();
      view.unmount();
      client.clear();
      view = render(workspace());
      expect(await screen.findByRole('button', {name: 'Rice', exact: true})).toHaveAccessibleDescription('运行中');
      expect(screen.queryByRole('button', {name: 'Ada', exact: true})).not.toBeInTheDocument();
    } finally { view.unmount(); client.clear(); }
  });

  it('uses a newer project snapshot to bind a newly launched session despite a stale global cache',async()=>{
    const pending={...oldSession,id:'fresh',status:'pending' as const,codex_session_id:null};
    vi.mocked(api.sessions.list).mockImplementation(async(_status,projectId)=>({sessions:projectId?[{...pending,status:'running',codex_session_id:'bound-native'}]:[pending]}));
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    client.setQueryData(['sessions'],{sessions:[pending]});
    localStorage.setItem('agentmanager-project-u1-p1',JSON.stringify({terminalInstances:[{id:'fresh',label:'Fresh'}],activeTerminalId:'fresh',explorerInstances:[]}));
    const view=render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1"/></QueryClientProvider>);
    try{
      await waitFor(()=>expect(screen.getByTestId('session-pane')).toHaveAttribute('data-native-id','bound-native'));
      expect(client.getQueryData<{sessions:Session[]}>(['sessions'])?.sessions[0].codex_session_id).toBeNull();
    }finally{view.unmount();client.clear();}
  });
  it('restores a selected agent when the browser reloads before it reached the server', async () => {
    const left = { ...oldSession, id: 'left', task: 'Left' };
    const focused = { ...oldSession, id: 'focused', task: 'Focused' };
    const terminalInstances = [left, focused].map(session => ({ id: session.id, label: session.task }));
    const saved = { activeMode: 'terminal', terminalInstances, activeTerminalId: left.id, explorerInstances: [] };
    localStorage.setItem('agentmanager-project-u1-p1', JSON.stringify({
      ...saved, activeTerminalId: focused.id, pendingSelection: true,
    }));
    vi.mocked(api.userState.getAll).mockResolvedValue({ state: { 'project:p1': saved } });
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [left, focused] });
    const client = new QueryClient();
    const view = render(<QueryClientProvider client={client}>
      <ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1" sessionNavigationExpanded />
    </QueryClientProvider>);
    try {
      expect(await screen.findByText('History focused')).toBeVisible();
      await waitFor(() => expect(api.userState.set).toHaveBeenCalledWith('project:p1',
        expect.objectContaining({ activeTerminalId: focused.id })));
      await waitFor(() => expect(JSON.parse(localStorage.getItem('agentmanager-project-u1-p1')!).pendingSelection).toBe(false));
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it('opens a freshly created native-pending session from workspace navigation', async () => {
    const current = { ...oldSession, id: 'current', status: 'running' as const };
    const created = { ...oldSession, id: 'created', status: 'pending' as const, codex_session_id: null, native_session_id: null };
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [current] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const workspace = (focusSessionId?: string) => <QueryClientProvider client={client}>
      <ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="Workspace" focusSessionId={focusSessionId} />
    </QueryClientProvider>;
    const view = render(workspace());
    try {
      expect(await screen.findByText('Live terminal current')).toBeVisible();
      act(() => client.setQueryData(['sessions'], { sessions: [created, current] }));
      view.rerender(workspace(created.id));
      expect(await screen.findByText('Live terminal created')).toBeVisible();
      expect(screen.queryByText('History created')).not.toBeInTheDocument();
      expect(api.sessions.create).not.toHaveBeenCalled();
    } finally { view.unmount(); client.clear(); }
  });
  it.each(['detached','launching'] as const)('keeps an old %s tab omitted from the global window through delayed hydration and refresh',async status=>{
    const jira={...oldSession,id:'jira',status};let hydrate!:(value:{state:Record<string,unknown>})=>void;
    const saved={terminalInstances:[{id:'jira',label:'Jira',customLabel:'Jira'}],activeTerminalId:'jira',hiddenSessionIds:[],explorerInstances:[]};localStorage.setItem('agentmanager-project-u1-p1',JSON.stringify(saved));
    vi.mocked(api.userState.getAll).mockReturnValue(new Promise(resolve=>hydrate=resolve));vi.mocked(api.sessions.list).mockImplementation(async(_status,projectId)=>({sessions:projectId?[jira]:[]}));
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1"/></QueryClientProvider>);
    try{await waitFor(()=>expect(api.sessions.list).toHaveBeenCalledWith(undefined,'p1',expect.any(AbortSignal),'summary'));expect(api.userState.set).not.toHaveBeenCalled();await act(async()=>hydrate({state:{'project:p1':saved}}));expect(await screen.findByRole('button',{name:'Jira',exact:true})).toBeVisible();expect(await screen.findByText('Live terminal jira')).toBeVisible();await act(async()=>{await client.invalidateQueries({queryKey:['sessions']});await client.invalidateQueries({queryKey:['project-sessions','p1']});});expect(screen.getByRole('button',{name:'Jira',exact:true})).toBeVisible();expect(JSON.parse(localStorage.getItem('agentmanager-project-u1-p1')!).terminalInstances.map((t:{id:string})=>t.id)).toContain('jira');}finally{view.unmount();client.clear();}
  });
  it('ignores legacy webpage selection and restores the existing terminal without creating a session', async () => {
    const session = { ...oldSession, id: 'current', status: 'running' as const };
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [session] });
    const saved = {
      activeMode: 'terminal', explorerInstances: [], terminalInstances: [{ id: 'current', label: 'Session 1', customLabel: 'Investigation' }],
      activeTerminalId: null, webPageInstances: [{ id: 'u1-p1-webpage-1', label: 'Old preview', url: 'https://example.com' }], activeWebPageId: 'u1-p1-webpage-1',
    };
    localStorage.setItem('agentmanager-project-u1-p1', JSON.stringify(saved));
    vi.mocked(api.userState.getAll).mockResolvedValue({ state: { 'project:p1': saved } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="Workspace" /></QueryClientProvider>);
    try {
      expect(await screen.findByText('Live terminal current')).toBeVisible();
      expect(screen.queryByText('Old preview')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '打开网页' })).not.toBeInTheDocument();
      expect(view.container.querySelector('iframe')).toBeNull();
      expect(api.sessions.create).not.toHaveBeenCalled();
      await waitFor(() => {
        const cached = JSON.parse(localStorage.getItem('agentmanager-project-u1-p1')!);
        expect(cached.activeTerminalId).toBe('current');
        expect(cached.terminalInstances[0].customLabel).toBe('Investigation');
        expect(cached).not.toHaveProperty('webPageInstances');
        expect(cached).not.toHaveProperty('activeWebPageId');
      });
    } finally { view.unmount(); client.clear(); }
  });
  it('ignores the saved Home selection and opens an existing session directly', async () => {
    const current: Session = { ...oldSession, id: 'current', status: 'running' };
    vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [current] });
    localStorage.setItem('agentmanager-project-u1-p1', JSON.stringify({ activeMode: 'terminal', explorerInstances: [], terminalInstances: [{ id: 'current', label: 'Session 1' }], activeTerminalId: 'current', showLauncher: true }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="Workspace" /></QueryClientProvider>);
    try {
      expect(await screen.findByText('Live terminal current')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Home', exact: true })).not.toBeInTheDocument();
      expect(screen.queryByRole('table', { name: '工作区入口' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '打开网页' })).not.toBeInTheDocument();
      expect(api.sessions.create).not.toHaveBeenCalled();
    } finally { view.unmount(); client.clear(); }
  });
  it('opens an older record after saved tabs finish loading and keeps it open through session refreshes', async () => {
    let restore!: (value: { state: Record<string, unknown> }) => void;
    vi.mocked(api.userState.getAll).mockReturnValue(new Promise((resolve) => { restore = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const handled = vi.fn();
    const view = render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="p1"
      focusSessionId="old-session" onFocusSessionHandled={handled} /></QueryClientProvider>);
    try {
      await waitFor(() => expect(api.sessions.list).toHaveBeenCalledWith(undefined, 'p1', expect.any(AbortSignal), 'summary'));
      expect(screen.queryByText('History old-session')).not.toBeInTheDocument();
      expect(handled).not.toHaveBeenCalled();
      await act(async () => restore({ state: { 'project:p1': { terminalInstances: [], hiddenSessionIds: ['old-session'] } } }));
      expect(await screen.findByText('History old-session')).toBeVisible();
      await waitFor(() => expect(handled).toHaveBeenCalled());
      await act(async () => { await client.invalidateQueries({ queryKey: ['sessions'] }); });
      expect(screen.getByText('History old-session')).toBeVisible();
      expect(client.getQueryData(['sessions'])).toEqual({ sessions: [] });
    } finally { view.unmount(); client.clear(); }
  });
});

it('restores a session directly when list enrichment fails, without sending or creating anything',async()=>{
 vi.mocked(api.sessions.list).mockRejectedValue(new Error('History unavailable'));
 vi.mocked(api.sessions.get).mockResolvedValue({session:{...oldSession,status:'running',task:''}});
 const saved={terminalInstances:[{id:oldSession.id,label:'Session 1'}],activeTerminalId:oldSession.id};
 localStorage.setItem('agentmanager-project-u1-p1',JSON.stringify(saved));
 vi.mocked(api.userState.getAll).mockResolvedValue({state:{'project:p1':saved}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1"/></QueryClientProvider>);
 try{expect(await screen.findByText('Live terminal old-session')).toBeVisible();expect(api.sessions.get).toHaveBeenCalledWith(oldSession.id);expect(api.sessions.create).not.toHaveBeenCalled();}finally{view.unmount();client.clear();}
});

it('refreshes ended session state after a terminal attach failure',async()=>{
 let session:Session={...oldSession,status:'running'};
 vi.mocked(api.sessions.list).mockImplementation(async()=>({sessions:[session]}));
 const saved={terminalInstances:[{id:session.id,label:'Session 1'}],activeTerminalId:session.id};
 localStorage.setItem('agentmanager-project-u1-p1',JSON.stringify(saved));
 vi.mocked(api.userState.getAll).mockResolvedValue({state:{'project:p1':saved}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><ProjectView currentUserId="u1" projectId="p1" projectPath="/workspace/p1" projectName="P1"/></QueryClientProvider>);
 try{await screen.findByText('Live terminal old-session');session={...session,status:'failed'};await userEvent.click(screen.getByText('模拟连接失败'));expect(await screen.findByText('History old-session')).toBeVisible();expect(api.sessions.create).not.toHaveBeenCalled();}finally{view.unmount();client.clear();}
});

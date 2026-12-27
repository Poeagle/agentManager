import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/lib/api';
import { builtinAgentDescriptors } from '../src/lib/agents';
import { PhoneProjectCounts, PhoneAgentDot, LiveSessionSignalDot } from '../src/lib/session-signal';
import { useStreamStore } from '../src/lib/websocket';

afterEach(() =>
  act(() => {
    useStreamStore.setState({ liveStates: {} });
  }),
);

describe.each(builtinAgentDescriptors())('phone status for $label', (agent) => {
  const session = {
    id: 'work',
    agent,
    status: 'running',
    mode: 'session',
    native_session_id: 'opaque',
  } as Session;
  it('counts each agent once and updates the small dot and project together',()=>{
    const items=['running','idle','ready','failed','waiting_for_input'].map((state,i)=>({
      ...session,id:String(i),agent_runtime:{state,session_id:'opaque',source:'test',observed_at:'',last_activity_at:null,reason:''},
    } as Session));
    render(<><PhoneProjectCounts sessions={[...items,session]}/><PhoneAgentDot session={session}/></>);
    const group=screen.getByRole('group');
    expect(group).toHaveTextContent('(:1:1:2:1:1)');
    expect(within(group).getByRole('img',{name:'已完成或就绪 2'})).toHaveStyle({background:'#22c55e'});
    act(()=>useStreamStore.getState().setLiveState(session.id,{processState:'waiting_for_input',promptType:null,isPermission:true,at:Date.now()}));
    expect(screen.getByRole('img',{name:'等待授权'})).toHaveStyle({background:'#eab308'});
    expect(within(group).getByRole('img',{name:'待回答或授权 2'})).toBeVisible();
    expect(within(group).queryByRole('img',{name:/其他/})).toBeNull();
    act(()=>useStreamStore.getState().setLiveState(session.id,{processState:'busy',promptType:null,isPermission:false,at:Date.now()}));
    expect(within(group).getByRole('img',{name:'运行中 2'})).toHaveStyle({background:'#3b82f6'});
  });
  it('updates on process events without reopening the chat', () => {
    const { rerender } = render(<LiveSessionSignalDot session={session} phone />);
    const dot = () => screen.getByRole('img');
    expect(dot()).toHaveStyle({ background: '#6b7280' });
    for (const [state, color] of [
      ['busy', '#3b82f6'],
      ['waiting_for_input', '#eab308'],
      ['idle', '#22c55e'],
    ] as const) {
      act(() =>
        useStreamStore.getState().setLiveState(session.id, {
          processState: state,
          promptType: null,
          isPermission: false,
          at: Date.now(),
        }),
      );
      expect(dot()).toHaveStyle({ background: color });
    }
    expect(dot()).toHaveAccessibleName('空闲');
    rerender(<LiveSessionSignalDot session={{ ...session, status: 'failed' }} phone />);
    expect(dot()).toHaveStyle({ background: '#ef4444' });
    rerender(<LiveSessionSignalDot session={{ ...session, status: 'completed' }} phone />);
    expect(dot()).toHaveStyle({ background: '#22c55e' });
  });
  it.each(['ready', 'idle'] as const)('shows %s as available on both screens', state => {
    const observed = {
      ...session,
      agent: { ...agent, capabilities: { ...agent.capabilities, runtime: true } },
      agent_runtime: {
        state, source: 'test', session_id: 'opaque', last_activity_at: null, observed_at: '', reason: '',
      },
    };
    const { rerender } = render(<LiveSessionSignalDot session={observed} />);
    const detail = state === 'ready' ? '新会话已就绪' : '本轮已结束';
    expect(screen.getByRole('img', { name: `${agent.label} ${detail} · 等待输入` }))
      .toHaveStyle({ background: '#22c55e' });

    rerender(<LiveSessionSignalDot session={observed} phone />);
    expect(screen.getByRole('img')).toHaveStyle({ background: '#22c55e' });
    expect(screen.getByText('空闲')).toBeVisible();
    expect(screen.getByRole('img')).toHaveAccessibleName('空闲');
  });
  it('renders observed states and outstanding questions', () => {
    const { rerender } = render(<LiveSessionSignalDot session={session} phone />);
    for (const [state, pending_question_count, color] of [
      ['running', 0, '#3b82f6'],
      ['idle', 1, '#eab308'],
      ['idle', 0, '#22c55e'],
      ['failed', 0, '#ef4444'],
    ] as const) {
      const runtime = {
        state,
        pending_question_count,
        session_id: 'opaque',
        last_activity_at: null,
        last_turn_ended_at: null,
        source: 'test',
        observed_at: new Date().toISOString(),
      };
      rerender(<LiveSessionSignalDot session={{ ...session, agent_runtime: runtime }} phone />);
      expect(screen.getByRole('img')).toHaveStyle({ background: color });
    }
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PhoneHome } from '../src/components/PhoneHome';
import type { Project } from '../src/lib/api';

it('ranks projects by their busiest agent, using names for concurrent runs and times for idle projects', () => {
  const projects = ['Empty', 'Stopped', 'Hidden', 'Zero', 'Delta', 'Charlie', 'Beta', 'Alpha'].map(
    (name) => ({ name, id: name }) as Project,
  );
  const session = (project_id: string, minute: number, running = false) =>
    ({
      id: project_id + minute,
      project_id,
      status: 'running',
      mode: 'terminal',
      cli_type: 'codex',
      last_activity_at: '2026-12-25T12:' + minute + ':00Z',
      agent_runtime: { state: running ? 'running' : 'idle' },
    }) as Session;
  const idle = [
    { ...session('Stopped', 45), status: 'completed' as const },
    { ...session('Hidden', 44), tab_closed: true },
    session('Charlie', 12),
    session('Delta', 10),
    session('Delta', 30),
    session('Zero', 12),
  ];
  const client = new QueryClient();
  const view = (sessions: Session[]) => (
    <QueryClientProvider client={client}>
      <PhoneHome
        userId="fixture"
        navigate={() => {}}
        openNotification={() => {}}
        openSession={() => {}}
        openChannel={() => {}}
        search={() => {}}
        visible
        page="agents"
        state={{ 'project:Stopped': { terminalInstances: [{ id: 'Stopped45', label: '已停止' }] } }}
        projects={projects}
        sessions={sessions}
        loading={false}
        error={false}
        channelLoading={false}
        channelError={false}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view([...idle, session('Beta', 28, true), session('Alpha', 11, true)]));
  const names = () =>
    [...screen.getByRole('list', { name: '我的项目' }).querySelectorAll('strong')].map((n) => n.textContent);
  const empty = ['Empty', 'Hidden', 'Stopped'];
  expect(names()).toEqual(['Alpha', 'Beta', 'Delta', 'Charlie', 'Zero', ...empty]);
  rerender(view([...idle, session('Beta', 28), session('Alpha', 11)]));
  expect(names()).toEqual(['Delta', 'Beta', 'Charlie', 'Zero', 'Alpha', ...empty]);
  rerender(view(idle));
  for (const name of ['Alpha', 'Beta', ...empty]) {
    expect(screen.getByRole('button', { name })).toHaveTextContent(name + '0');
  }
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Alpha' } });
  expect(names()).toEqual(['Alpha']);
  expect(screen.getByText('暂无 agent')).toBeVisible();
  client.clear();
});

import type { Notification, NotificationPage } from '../src/lib/notifications';

it('groups unread phone alerts by other visible agents and jumps without marking the list read', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const client = new QueryClient();
  const openNotification = vi.fn(), openSession = vi.fn(), openChannel = vi.fn();
  const sessions = ['here','build','checks','other','closed','old','muted','more'].map(id => ({
    id, project_id:id === 'other' ? 'foreign' : 'p', tab_name:id, status:'running', tab_closed:id==='closed',
  }) as Session);
  const note = (id:number, session_id:string, kind:Notification['kind'], extra:Partial<Notification>={}) => ({
    id, session_id, project_id:'p', kind, read_at:null, current_binding:true, body:'内容 '+id,
    state:kind==='result'?'info':'pending', ...extra,
  }) as Notification;
  const question = note(9,'build','question');
  const channel = note(4,'chat','approval',{project_id:null});
  const notices = {
    notifications:[question,note(8,'build','result'),note(7,'checks','error'),note(6,'here','result'),
      note(5,'other','result',{project_id:'foreign'}),channel,note(3,'closed','result'),
      note(2,'old','result',{current_binding:false}),note(1,'muted','error',{muted:true})],
    unread_by_session:{here:1,build:2,checks:1,chat:1,other:1,closed:1},
  } as unknown as NotificationPage;
  const view = (data:NotificationPage, active:string, enabled=true) => <QueryClientProvider client={client}>
    <PhoneHome userId="u" visible={false} page="agents" navigate={vi.fn()} search={vi.fn()}
      projects={[{id:'p',name:'项目'} as Project]} sessions={sessions} loading={false} error={false}
      channels={[{id:'channel',name:'助手',conversations:[{id:'c',session_id:'chat',title:'审核'}]}] as import('../src/lib/platform-ai').ChannelTab[]}
      channelLoading={false} channelError={false} notices={data} activeSessionId={active}
      noticeHost={enabled?host:null} openNotification={openNotification} openSession={openSession} openChannel={openChannel}/>
  </QueryClientProvider>;
  const ui=render(view(notices,'here'));
  try {
    const bell = within(host).getByRole('button',{name:/消息通知/});
    expect(bell).toHaveTextContent('2');
    fireEvent.click(bell);
    const dialog = screen.getByRole('dialog',{name:'消息通知'});
    expect(dialog).not.toHaveTextContent(/here|other|closed|old|muted/);
    expect(dialog).toHaveTextContent('报错');
    expect(dialog).not.toHaveTextContent(/审核|等待授权/);
    expect(openNotification).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button',{name:/build.*待回答/}));
    expect(openNotification).toHaveBeenCalledWith(question);
    expect(dialog).not.toBeInTheDocument();
    ui.rerender(view(notices,'build'));
    fireEvent.click(bell);
    expect(screen.queryByRole('button',{name:/审核/})).toBeNull();
    expect(openChannel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:/here.*已完成/}));
    ui.rerender(view({...notices,notifications:[],unread_by_session:{more:1},has_more:true},'build'));
    fireEvent.click(bell);
    fireEvent.click(screen.getByRole('button',{name:/more.*新消息/}));
    expect(openSession).toHaveBeenCalledWith(sessions.at(-1));
    ui.rerender(view({...notices,notifications:[channel],unread_by_session:{chat:1}},'here'));
    expect(bell).toHaveTextContent(/^$/);
    fireEvent.click(bell);
    expect(screen.getByRole('dialog')).toHaveTextContent('暂无未读消息');
    ui.rerender(view(notices,'here',false));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(host).toBeEmptyDOMElement();
  } finally { ui.unmount(); host.remove(); client.clear(); }
});

it('orders active agents once by execution then recency and ages out across Beijing midnight',()=>{
  vi.useFakeTimers();
  const now=Date.parse('2026-12-26T15:59:00Z');
  vi.setSystemTime(now);
  const client=new QueryClient();
  const openSession=vi.fn(),openChannel=vi.fn();
  const row=(id:string,age:number,state='idle')=>({
    id,tab_name:id,project_id:'p',mode:'session',status:'running',updated_at:new Date(now).toISOString(),
    agent_runtime:{state,last_activity_at:new Date(now-age*60000).toISOString()},
  }) as Session;
  const sessions=[row('旧会话',1500),row('运行任务',1550,'running'),row('今早',800),row('刚刚',1),
    row('稍早',4),row('问答',10,'waiting_for_input'),{...row('隐藏',2),tab_closed:true}];
  const ui=render(<QueryClientProvider client={client}>
    <PhoneHome userId="u" visible page="active" navigate={vi.fn()} search={vi.fn()}
      projects={[{id:'p',name:'项目'} as Project]} sessions={sessions} loading={false} error={false}
      channels={[{id:'channel',name:'助手',conversations:[
        {id:'c',session_id:'chat',title:'渠道消息',updated_at:new Date(now-120000).toISOString()},
        {id:'duplicate',session_id:'刚刚',title:'重复',updated_at:new Date(now).toISOString()},
      ]}] as import('../src/lib/platform-ai').ChannelTab[]}
      channelLoading={false} channelError={false} openNotification={vi.fn()} openSession={openSession} openChannel={openChannel}/>
  </QueryClientProvider>);
  try {
    const names=()=>[...screen.getByRole('list',{name:'活跃 agent'}).querySelectorAll('strong')].map(el=>el.textContent);
    expect(names()).toEqual(['运行任务','刚刚','渠道消息','稍早','问答','今早']);
    fireEvent.click(screen.getByRole('button',{name:/项目 · 刚刚/}));
    expect(openSession).toHaveBeenCalledWith(sessions[3]);
    fireEvent.click(screen.getByRole('button',{name:/渠道消息/}));
    expect(openChannel).toHaveBeenCalledWith('channel','c');
    act(()=>vi.advanceTimersByTime(61000));
    expect(names()).toEqual(['运行任务','刚刚','渠道消息']);
    act(()=>vi.advanceTimersByTime(180000));
    expect(names()).toEqual(['运行任务']);
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'未匹配'}});
    expect(screen.getByText('没有匹配的活跃 agent')).toBeVisible();
  }finally{ui.unmount();client.clear();vi.useRealTimers();}
});

it.each(builtinAgentDescriptors())('keeps the same name in the directory and active list for $label',agent=>{
  const client=new QueryClient();
  const session={id:'chat',project_id:'p',agent,mode:'session',status:'running',
    last_activity_at:new Date().toISOString(),task:'',tab_name:'闲聊'} as Session;
  const view=(page:'active'|'agents',custom?:string)=>(
    <QueryClientProvider client={client}>
      <PhoneHome userId="u" visible page={page} navigate={vi.fn()} search={vi.fn()}
        projects={[{id:'p',name:'项目'} as Project]} sessions={[session]} loading={false} error={false}
        state={{'project:p':{terminalInstances:[{id:'chat',label:'Session 1'}],terminalLabels:{chat:custom}}}}
        channelLoading={false} channelError={false} openSession={vi.fn()} openChannel={vi.fn()} openNotification={vi.fn()} />
    </QueryClientProvider>
  );
  const ui=render(view('agents'));
  fireEvent.click(screen.getByRole('button',{name:'项目'}));
  expect(screen.getByRole('button',{name:'项目 · 闲聊'})).toBeVisible();
  ui.rerender(view('active'));
  expect(screen.getByRole('button',{name:'项目 · 闲聊'})).toBeVisible();
  for(const stale of ['工作会话','筛选','鹈鹕汽车']){
    session.tab_name=stale;
    for(const page of ['agents','active'] as const){
      ui.rerender(view(page,'闲聊'));
      expect(screen.getByRole('button',{name:'项目 · 闲聊'})).toBeVisible();
    }
  }
  ui.unmount();
  client.clear();
});

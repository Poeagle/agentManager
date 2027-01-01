import {act,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {NotificationCenter} from '../src/components/NotificationCenter';
import {notificationApi,tabDeletionNoticeSource,type Notification,type NotificationPage} from '../src/lib/notifications';
import {api} from '../src/lib/api';
import {useStreamStore} from '../src/lib/websocket';

vi.mock('../src/components/SessionConversation',()=>({SessionConversation:({session,onFocusTargetVisible}:{session:{id:string};onFocusTargetVisible:()=>void})=><div data-testid="notification-conversation">目标会话 {session.id}<textarea aria-label="通知回复草稿"/><button onClick={onFocusTargetVisible}>内容进入视口</button></div>}));
const row=(id:number,overrides:Partial<Notification>={}):Notification=>({id,session_id:`session-${id}`,native_id:`native-${id}`,source_id:'question:q',message_id:null,turn_id:'t',kind:'question',state:'pending',title:'Agent 需要你的回答',body:`问题 ${id}`,read_at:null,created_at:new Date().toISOString(),updated_at:new Date().toISOString(),project_id:'p',project_name:'项目 A',display_name:`标签 ${id}`,muted:false,current_binding:true,...overrides});
let client:QueryClient,page:NotificationPage;
const jump=vi.fn(),detail=vi.fn();
beforeEach(()=>{
  vi.clearAllMocks();client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  page={notifications:[row(1)],has_more:false,pending:1,unread:1,through_id:1,unread_by_project:{p:1},unread_by_session:{'session-1':1},preferences:{muted_project_ids:[]}};
  vi.spyOn(notificationApi,'list').mockImplementation(async ()=>page);
  vi.spyOn(notificationApi,'read').mockResolvedValue({ok:true});
  vi.spyOn(api.rbac,'me').mockResolvedValue({roles:[],catalog:[],permissions:{agent_api:'write'}});
  vi.spyOn(api.sessions,'get').mockImplementation(async id=>({session:{id,project_id:'p',task:'任务',status:'running',mode:'session',cli_type:'codex',native_session_id:`native-${id.slice(-1)}`,created_at:new Date().toISOString()}}));
  useStreamStore.setState({connected:true});
});
afterEach(()=>{client.clear();vi.restoreAllMocks();});
function mount(){return render(<QueryClientProvider client={client}><NotificationCenter userId="u" onOpen={jump} onDetailChange={detail}/></QueryClientProvider>);}

it('shows the right-side reminder without a bell and opens the source without preemptively marking it read',async()=>{
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'项目 A｜标签 1'}));
  expect(jump).toHaveBeenCalledWith(page.notifications[0]);
  expect(screen.queryByRole('button',{name:/^消息通知/})).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog',{name:'消息通知'})).not.toBeInTheDocument();
  expect(notificationApi.read).not.toHaveBeenCalled();
});

it('opens a projectless reminder and waits until its message is visible in a foreground browser to mark it read',async()=>{
  page.notifications=[row(1,{project_id:null,project_name:''})];
  const focused=vi.spyOn(document,'hasFocus').mockReturnValue(false);
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'工作会话｜标签 1'}));
  const dialog=await screen.findByRole('dialog',{name:'标签 1'});
  expect(detail).toHaveBeenCalledWith(true);
  expect(await within(dialog).findByTestId('notification-conversation')).toHaveTextContent('目标会话 session-1');
  fireEvent.change(within(dialog).getByRole('textbox',{name:'通知回复草稿'}),{target:{value:'保留草稿'}});
  fireEvent.click(within(dialog).getByRole('button',{name:'内容进入视口'}));
  expect(notificationApi.read).not.toHaveBeenCalled();
  focused.mockReturnValue(true);fireEvent.focus(window);
  await waitFor(()=>expect(notificationApi.read).toHaveBeenCalledWith({ids:[1]}));
  page={...page,notifications:[],pending:0,unread:0};
  await act(()=>client.invalidateQueries({queryKey:['notifications','u']}));
  expect(within(dialog).getByRole('textbox',{name:'通知回复草稿'})).toHaveValue('保留草稿');
  fireEvent.click(within(dialog).getByRole('button',{name:'关闭标签 1'}));
  expect(dialog).not.toBeInTheDocument();
});

it('removes an instant reminder when the notice is handled elsewhere',async()=>{
  mount();await screen.findByRole('button',{name:'项目 A｜标签 1'});
  page={...page,notifications:[row(2),row(1)],pending:2,unread:2,through_id:2};
  await act(()=>client.invalidateQueries({queryKey:['notifications','u']}));
  await waitFor(()=>expect(screen.getByRole('complementary',{name:'新消息通知'})).toHaveTextContent('标签 2'));
  page={...page,notifications:[row(1)],pending:1,unread:1};
  await act(()=>client.invalidateQueries({queryKey:['notifications','u']}));
  await waitFor(()=>expect(within(screen.getByRole('complementary',{name:'新消息通知'})).getAllByRole('button').map(button=>button.textContent)).toEqual(['项目 A｜标签 1']));
});

it('filters muted, read, completed and child notices from floating reminders',async()=>{
  page.notifications=[row(1),row(2,{parent_session_id:'closed-parent'}),row(3,{kind:'result',state:'info'}),row(4,{muted:true}),row(5,{read_at:'read'})];
  mount();
  const toast=await screen.findByRole('complementary',{name:'新消息通知'});
  expect(within(toast).getAllByRole('button').map(button=>button.textContent)).toEqual(['项目 A｜标签 1']);
});

it('keeps reminders behind the Agent API read permission',async()=>{
  vi.mocked(api.rbac.me).mockResolvedValue({permissions:{},roles:[],catalog:[]});
  mount();
  await waitFor(()=>expect(api.rbac.me).toHaveBeenCalled());
  expect(notificationApi.list).not.toHaveBeenCalled();
  expect(screen.queryByRole('complementary',{name:'新消息通知'})).not.toBeInTheDocument();
});

it('keeps one actionable popup per tab and advances to another pending item after handling',async()=>{
  const first=row(1), later=row(2,{kind:'approval',session_id:first.session_id,native_id:first.native_id,display_name:first.display_name});
  const error=row(3,{kind:'error'});
  page={...page,notifications:[error,later,first],pending:3,unread:3,through_id:3};
  mount();
  const toast=await screen.findByRole('complementary',{name:'新消息通知'});
  const cards=()=>within(toast).getAllByRole('button');
  expect(cards().map(button=>button.textContent)).toEqual(['项目 A｜标签 1','项目 A｜标签 3']);
  expect(cards()[0]).toHaveAccessibleDescription('等待输入');
  expect(cards()[1]).toHaveAccessibleDescription('报错');
  fireEvent.click(cards()[0]);
  expect(jump).toHaveBeenCalledWith(first);

  page={...page,notifications:[error,later],pending:2,unread:2};
  await act(()=>client.invalidateQueries({queryKey:['notifications','u']}));
  await waitFor(()=>expect(within(toast).getByRole('button',{name:'项目 A｜标签 1'})).toHaveAccessibleDescription('等待授权'));
});

it('retries a permanent deletion from its notice without opening the former agent', async () => {
  page.notifications = [row(1, {
    source_id: tabDeletionNoticeSource, kind:'error', title:'agent 清理失败', body:'后台清理未完成。',
  })];
  const retry = vi.spyOn(api.sessions, 'queueRecordDeletion').mockRejectedValueOnce(new Error('请求繁忙'))
    .mockImplementationOnce(async () => {
      page = { ...page, notifications:[], pending:0, unread:0 };
      return { ok:true, accepted:true };
    });
  mount();
  fireEvent.click(await screen.findByRole('button', {name:'agent 清理失败'}));
  const dialog = screen.getByRole('dialog', {name:'agent 清理失败'});
  const button = within(dialog).getByRole('button', {name:'重试清理'});
  fireEvent.click(button);
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('请求繁忙');
  fireEvent.click(button);
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(retry).toHaveBeenLastCalledWith('session-1');
  expect(jump).not.toHaveBeenCalled();
  expect(api.sessions.get).not.toHaveBeenCalled();
});

it('acknowledges only the visible system notice in the foreground and retries a failed read', async () => {
  const {ConversationSystemNotice} = await import('../src/components/ConversationSystemNotice');
  const note = row(1,{kind:'error',state:'info',source_id:'compaction:one',title:'压缩接续失败',body:'请检查当前会话'});
  const notes = [
    {...note,id:2,session_id:'another'},
    {...note,id:3,native_id:'old'},
    {...note,id:4,message_id:'transcript-error'},
    {...note,id:5,source_id:'program:run'},
    {...note,id:6,source_id:tabDeletionNoticeSource},
    {...note,id:7,muted:true},
    {...note,id:8,read_at:'already read'},
    {...note,id:9,current_binding:false},
    {...note,id:10,state:'recovering' as const},
    note,
  ];
  client.setQueryData(['notifications','u'],{...page,notifications:notes});
  const focus = vi.spyOn(document,'hasFocus').mockReturnValue(false);
  let observe!: IntersectionObserverCallback;
  const disconnect = vi.fn();
  vi.stubGlobal('IntersectionObserver',class {
    constructor(cb: IntersectionObserverCallback){observe=cb;}
    observe(){}
    disconnect=disconnect;
  });
  vi.mocked(notificationApi.read).mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(async () => {
    client.setQueryData(['notifications','u'],{...page,notifications:notes.slice(0,-1)});
    return {ok:true};
  });
  const ui=render(<QueryClientProvider client={client}>
    <ConversationSystemNotice userId="u" sessionId="session-1" nativeId="native-1"/>
  </QueryClientProvider>);
  try {
    const warning=await screen.findByRole('alert');
    expect(warning).toHaveTextContent('压缩接续失败 · 请检查当前会话');
    const show=(ratio:number)=>act(()=>observe([{target:warning,isIntersecting:ratio>0,intersectionRatio:ratio} as IntersectionObserverEntry],{} as IntersectionObserver));
    show(1);
    expect(notificationApi.read).not.toHaveBeenCalled();
    show(0);
    focus.mockReturnValue(true);
    fireEvent.focus(window);
    expect(notificationApi.read).not.toHaveBeenCalled();
    show(1);
    fireEvent.click(await screen.findByRole('button',{name:'重试标记已读'}));
    await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull());
    expect(vi.mocked(notificationApi.read).mock.calls).toEqual([[{ids:[1]}],[{ids:[1]}]]);
    expect(notificationApi.list).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalled();
});

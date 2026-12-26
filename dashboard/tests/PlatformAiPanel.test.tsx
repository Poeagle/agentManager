import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelConnections, ChannelUserBinding } from '../src/components/ChannelConnections';
import { CHANNEL_DIRECTORIES } from '../src/lib/channel-directories';
import {AuxiliaryModel} from '../src/components/AuxiliaryModel';
import {ChannelRecords} from '../src/components/ChannelRecords';
import { platformAiApi } from '../src/lib/platform-ai';
import { api} from '../src/lib/api';

vi.mock('../src/lib/platform-ai', () => ({channelTabsKey: ['platform-ai-channel-tabs'], platformAiApi: {
  config: vi.fn(), saveConfig: vi.fn(), conversations: vi.fn(), conversation: vi.fn(),
  tasks: vi.fn(), deliveries: vi.fn(), channels: vi.fn(), saveChannel: vi.fn(), saveBinding: vi.fn(), deleteBinding: vi.fn(),
  discoverModels: vi.fn(), testConnection: vi.fn(),
  testChannel: vi.fn(), revealBotSecret: vi.fn(), reconnectChannel: vi.fn(), saveNotificationTarget: vi.fn(), deleteNotificationTarget: vi.fn(), deleteChannel: vi.fn(),
  projectNotifications: vi.fn(),
}}));
vi.mock('../src/lib/api', () => ({fetchJSON:vi.fn().mockResolvedValue({clients:[]}),api: {users: {list: vi.fn()}}}));
let client: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  vi.mocked(platformAiApi.conversations).mockResolvedValue({conversations:[]});
  vi.mocked(platformAiApi.conversation).mockResolvedValue({conversation:{id:'chat-1',title:'项目查询',channel_id:null},messages:[{id:'m1',role:'assistant',content:'有一个项目可供访问。',status:'done',error:null,created_at:'2026-10-19'}]});
  vi.mocked(platformAiApi.config).mockResolvedValue({config:{enabled:true,endpoint:'https://model.example/v1',model:'test-model',api_key_configured:true,timeout_ms:45000}});
  vi.mocked(platformAiApi.tasks).mockResolvedValue({tasks:[]});
  vi.mocked(platformAiApi.deliveries).mockResolvedValue({deliveries:[]});
  vi.mocked(platformAiApi.channels).mockResolvedValue({channels:[],bindings:[]});
  vi.mocked(api.users.list).mockResolvedValue({users:[{id:'u1',username:'member',display_name:'成员',role:'member'}]});
});
afterEach(() => { client.clear(); vi.unstubAllGlobals(); });
function mount() {
  render(<QueryClientProvider client={client}><AuxiliaryModel /></QueryClientProvider>);
}
function records(label:string) {
  render(<QueryClientProvider client={client}><ChannelRecords /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button',{name:'通知记录'}));
  fireEvent.click(screen.getByRole('button',{name:label}));
  expect(screen.queryByRole('textbox')).toBeNull();
}

function ConnectionsFixture({initialId, initialSection, canBindOtherUsers}: {
  initialId?: string;
  initialSection: 'connection' | 'access';
  canBindOtherUsers: boolean;
}) {
  const [channelId, setChannelId] = useState(initialId);
  const [section, setSection] = useState(initialSection);
  const [busy, setBusy] = useState(false);
  return <>
    {channelId && (section === 'connection'
      ? <button type="button" onClick={() => setSection('access')}>打开用户绑定</button>
      : <button type="button" onClick={() => setSection('connection')}>打开机器人设置</button>)}
    {channelId && section === 'access'
      ? <ChannelUserBinding channelId={channelId} userId="u1" canBindOtherUsers={canBindOtherUsers} busy={busy} onBusyChange={setBusy} onSaved={() => {}} />
      : <ChannelConnections channelId={channelId} kinds={CHANNEL_DIRECTORIES[0].kinds}
        userId="u1" onCreated={setChannelId} />}
  </>;
}
function mountConnections(channelId?: string, section: 'connection' | 'access' = 'connection', canBindOtherUsers = true) {
  render(<QueryClientProvider client={client}><ConnectionsFixture initialId={channelId} initialSection={section}
    canBindOtherUsers={canBindOtherUsers} /></QueryClientProvider>);
}

describe('auxiliary model and channel records', () => {
  it('shows received images, pending downloads and failed media while keeping image URLs authenticated', async () => {
    vi.mocked(platformAiApi.conversations).mockResolvedValue({conversations: [{id: 'chat-1', title: '截图需求', channel_id: 'bot-1'}]});
    vi.mocked(platformAiApi.conversation).mockResolvedValue({conversation: {id: 'chat-1', title: '截图需求', channel_id: 'bot-1'}, messages: [{
      id: 'image-message', role: 'user', content: '请根据截图修复', status: 'done', error: null, created_at: '', attachments: [
        {id: 'image-1', status: 'ready', mime: 'image/png', bytes: 100, error: null},
        {id: 'image-2', status: 'pending', mime: '', bytes: 0, error: null},
        {id: 'image-3', status: 'failed', mime: '', bytes: 0, error: '图片下载失败，请重新发送'},
      ],
    }]});
    records('历史对话');
    const image = await screen.findByRole('img', {name: '用户发送的图片 1'});
    expect(image).toHaveAttribute('src', '/api/platform-ai/attachments/image-1');
    expect(screen.getByRole('link', {name: '查看原图 1'})).toHaveAttribute('href', '/api/platform-ai/attachments/image-1');
    expect(screen.getByText('图片 2：正在接收…')).toBeVisible();
    expect(screen.getByText('图片 3：图片下载失败，请重新发送')).toBeVisible();
    fireEvent.error(image);
    expect(screen.getByText('图片加载失败，点击重试查看原图')).toBeVisible();
  });
  it('renders AI Markdown tables, emphasis and code while preserving literal user messages', async () => {
    const content = '当前账户下可见的项目有 **1 个**：\n\n| 项目 | 路径 | 可用客户端 |\n| --- | --- | --- |\n| xeleQuote | `/home/xlli/ymchen/xeleQuote` | **Codex** |\n\n- 只读分析\n\n```sh\ncodex --version\n```';
    vi.mocked(platformAiApi.conversations).mockResolvedValue({conversations:[{id:'chat-1',title:'项目列表',channel_id:null}]});
    vi.mocked(platformAiApi.conversation).mockResolvedValue({conversation:{id:'chat-1',title:'项目列表',channel_id:null},messages:[
      {id:'u1',role:'user',content:'保留原文 **项目**',status:'done',error:null,created_at:'2026-10-19'},
      {id:'a1',role:'assistant',content,status:'done',error:null,created_at:'2026-10-19'},
    ]});
    records('历史对话');
    expect(await screen.findByRole('table')).toBeVisible();
    expect(screen.getByRole('columnheader',{name:'项目'})).toBeVisible();
    expect(screen.getByRole('cell',{name:'xeleQuote'})).toBeVisible();
    expect(screen.getByText('1 个').tagName).toBe('STRONG');
    expect(screen.getByText('Codex',{exact:true}).tagName).toBe('STRONG');
    expect(screen.getByText('codex --version').closest('pre')).not.toBeNull();
    expect(screen.getByRole('region',{name:'横向滚动表格'})).toContainElement(screen.getByRole('table'));
    expect(screen.getByRole('button',{name:'复制代码'})).toBeVisible();
    expect(screen.getByText('保留原文 **项目**')).toBeVisible();
  });
  it('saves model changes without resubmitting or exposing a saved API key', async () => {
    vi.mocked(platformAiApi.saveConfig).mockResolvedValue({config:{enabled:true,endpoint:'https://model.example/v1',model:'changed-model',api_key_configured:true,timeout_ms:45000}});
    mount();
    const model=await screen.findByLabelText('模型名称');
    fireEvent.change(model,{target:{value:'changed-model'}});
    expect(screen.getByLabelText('API Key')).toHaveValue('');
    fireEvent.click(screen.getByRole('button',{name:'保存模型配置'}));
    await screen.findByRole('status');
    expect(platformAiApi.saveConfig).toHaveBeenCalledWith(expect.objectContaining({model:'changed-model'}));
    expect(vi.mocked(platformAiApi.saveConfig).mock.calls[0][0]).not.toHaveProperty('api_key');
    expect(vi.mocked(platformAiApi.saveConfig).mock.calls[0][0]).not.toHaveProperty('api_key_configured');
  });
  it('discovers models from the current draft and selects one without saving first', async () => {
    vi.mocked(platformAiApi.discoverModels).mockResolvedValue({models:['alpha-model','tools-model']});
    mount();
    fireEvent.change(await screen.findByLabelText('模型 API 地址'),{target:{value:'https://new.example/v1'}});
    fireEvent.change(screen.getByLabelText('API Key'),{target:{value:'unsaved-key'}});
    fireEvent.click(screen.getByRole('button',{name:'获取模型列表'}));
    const select = await screen.findByLabelText('选择探测到的模型');
    fireEvent.change(select,{target:{value:'tools-model'}});
    expect(screen.getByLabelText('模型名称')).toHaveValue('tools-model');
    expect(platformAiApi.discoverModels).toHaveBeenCalledWith(expect.objectContaining({endpoint:'https://new.example/v1',api_key:'unsaved-key'}));
    expect(platformAiApi.saveConfig).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('模型 API 地址'),{target:{value:'https://other.example/v1'}});
    expect(screen.queryByLabelText('选择探测到的模型')).not.toBeInTheDocument();
  });
  it('keeps manual model input available if the provider has no model listing endpoint', async () => {
    vi.mocked(platformAiApi.discoverModels).mockRejectedValue(new Error('模型请求失败 (HTTP 404)'));
    mount();
    fireEvent.click(await screen.findByRole('button',{name:'获取模型列表'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('可手动填写模型名称');
    fireEvent.change(screen.getByLabelText('模型名称'),{target:{value:'manual-model'}});
    expect(screen.getByRole('button',{name:'测试连通性'})).toBeEnabled();
  });
  it('tests with a stored key, displays each check and clears stale results when the model changes', async () => {
    vi.mocked(platformAiApi.testConnection).mockResolvedValue({ok:true,model:'test-model',elapsed_ms:250,checks:{connection:{status:'passed',message:'接口可达'},response:{status:'passed',message:'回复有效'}}});
    mount();
    fireEvent.click(await screen.findByRole('button',{name:'测试连通性'}));
    expect(await screen.findByRole('status')).toHaveTextContent('测试通过');
    expect(screen.getByText('接口连接：通过')).toBeVisible();
    expect(screen.getByText('模型响应：通过')).toBeVisible();
    expect(platformAiApi.testConnection).toHaveBeenCalledWith({endpoint:'https://model.example/v1',model:'test-model',timeout_ms:45000});
    expect(platformAiApi.saveConfig).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('模型名称'),{target:{value:'other-model'}});
    expect(screen.queryByRole('region',{name:'模型连通性测试结果'})).not.toBeInTheDocument();
  });
  it('prevents duplicate requests and configuration changes while a test is running', async () => {
    let finish!: () => void;
    vi.mocked(platformAiApi.discoverModels).mockImplementation(() => new Promise(resolve => {finish = () => resolve({models:[]});}));
    mount();
    fireEvent.click(await screen.findByRole('button',{name:'获取模型列表'}));
    expect(screen.getByRole('button',{name:'正在获取模型…'})).toBeDisabled();
    expect(screen.getByLabelText('模型 API 地址')).toBeDisabled();
    expect(screen.getByRole('button',{name:'测试连通性'})).toBeDisabled();
    expect(screen.getByRole('button',{name:'保存模型配置'})).toBeDisabled();
    finish();
    await screen.findByText('接口返回的模型列表为空，可手动填写模型名称。');
    expect(screen.getByLabelText('模型 API 地址')).toBeEnabled();
  });
  it('shows the sole QQ channel type as text and explains setup before saving', async () => {
    const directory = CHANNEL_DIRECTORIES.find(item => item.id === 'qq')!;
    const channel = {id:'qq-1', name:'测试 QQ', kind:'qq' as const, enabled:1, config:{app_id:'fixture-app'},
      secret_fields_configured:['app_secret'], callback_path:null};
    const onCreated = vi.fn();
    vi.mocked(platformAiApi.saveChannel).mockResolvedValueOnce({channel});
    render(<QueryClientProvider client={client}>
      <ChannelConnections kinds={directory.kinds} userId="u1" onCreated={onCreated} />
    </QueryClientProvider>);
    expect(screen.getByText('QQ 官方机器人', {exact:true})).toBeVisible();
    expect(screen.queryByRole('combobox', {name:'渠道类型'})).not.toBeInTheDocument();
    expect(screen.getByRole('link', {name:'QQ 机器人管理后台'})).toHaveAttribute('href', 'https://q.qq.com/qqbot/');
    expect(screen.getByRole('combobox', {name:'接入方式'})).toHaveValue('websocket');
    expect(screen.getByText(/Agents 会主动连接 QQ/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('渠道名称'), {target:{value:channel.name}});
    fireEvent.change(screen.getByLabelText('App ID'), {target:{value:'fixture-app'}});
    fireEvent.change(screen.getByLabelText('App Secret'), {target:{value:'fixture-secret'}});
    fireEvent.click(screen.getByLabelText('启用此渠道'));
    fireEvent.click(screen.getByRole('button', {name:'保存渠道'}));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(channel.id));
    expect(platformAiApi.saveChannel).toHaveBeenCalledWith({name:channel.name, kind:'qq', enabled:true,
      config:{app_id:'fixture-app',transport:'websocket'}, secrets:{app_secret:'fixture-secret'}}, undefined);
  });
  it('saves a channel user binding without requesting a new chat', async () => {
    const channel={id:'channel-1',name:'团队企业微信',kind:'wecom' as const,enabled:0,config:{},secret_fields_configured:[],callback_path:'/api/platform-ai/callbacks/channel-1'};
    vi.mocked(platformAiApi.saveChannel).mockImplementation(async () => {
      vi.mocked(platformAiApi.channels).mockResolvedValue({channels:[channel],bindings:[]});return {channel};
    });
    vi.mocked(platformAiApi.saveBinding).mockResolvedValue({ok:true});
    vi.mocked(api.users.list).mockResolvedValue({users:[
      {id:'u1',username:'administrator',display_name:'管理员',role:'admin'},
      {id:'u2',username:'member',display_name:'成员',role:'member'},
    ]});
    mountConnections();
    fireEvent.change(await screen.findByLabelText('渠道名称'),{target:{value:'团队企业微信'}});
    fireEvent.change(screen.getByLabelText('渠道类型'),{target:{value:'wecom'}});
    fireEvent.click(screen.getByRole('button',{name:'保存渠道'}));
    expect(screen.queryByLabelText('外部用户 ID')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button',{name:'打开用户绑定'}));
    fireEvent.change(await screen.findByLabelText('外部用户 ID'),{target:{value:'wecom-member'}});
    fireEvent.change(await screen.findByLabelText('绑定平台用户'),{target:{value:'u2'}});
    fireEvent.click(screen.getByRole('button',{name:'保存用户绑定'}));
    await waitFor(() => expect(platformAiApi.saveBinding).toHaveBeenCalledWith({channel_id:'channel-1',external_user_id:'wecom-member',user_id:'u2'}));
  });
  it('keeps the selected group chat when saving its detected sender', async () => {
    const channel = {id:'channel-1',name:'企微群机器人',kind:'wecom_bot' as const,enabled:0,
      config:{},secret_fields_configured:[],callback_path:null};
    vi.mocked(platformAiApi.channels).mockResolvedValue({channels:[channel],bindings:[],senders:[
      {channel_id:channel.id,external_user_id:'wecom-sender',last_chat_id:'wecom-group',last_seen_at:''},
    ]});
    vi.mocked(platformAiApi.saveBinding).mockResolvedValue({ok:true,conversation_id:'group-conversation'});
    mountConnections(channel.id,'access',false);
    const source = await screen.findByRole('combobox',{name:'最近消息来源'});
    expect(screen.getByRole('option',{name:'wecom-sender · 群聊'})).toBeVisible();
    fireEvent.change(source,{target:{value:'wecom-sender'}});
    expect(screen.getByLabelText('外部用户 ID')).toHaveValue('wecom-sender');
    fireEvent.click(screen.getByRole('button',{name:'保存用户绑定'}));
    await waitFor(() => expect(platformAiApi.saveBinding).toHaveBeenCalledWith({
      channel_id:channel.id,external_user_id:'wecom-sender',user_id:'u1',chat_id:'wecom-group',
    }));
  });

  it('binds a member’s own connection to the signed-in account', async () => {
    const channel = {id:'channel-1', name:'我的企微', kind:'wecom' as const, enabled:0,
      config:{}, secret_fields_configured:[], callback_path:null};
    vi.mocked(platformAiApi.channels).mockResolvedValue({channels:[channel], bindings:[]});
    vi.mocked(platformAiApi.saveBinding).mockResolvedValue({ok:true});
    mountConnections(channel.id, 'access', false);
    await screen.findByText('绑定到当前平台账号');
    expect(screen.queryByRole('combobox', {name:'绑定平台用户'})).not.toBeInTheDocument();
    expect(api.users.list).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('外部用户 ID'), {target:{value:'wecom-self'}});
    fireEvent.click(screen.getByRole('button', {name:'保存用户绑定'}));
    await waitFor(() => expect(platformAiApi.saveBinding).toHaveBeenCalledWith({
      channel_id:channel.id, external_user_id:'wecom-self', user_id:'u1',
    }));
  });
  it('configures a long-connection bot, shows its state and tests the existing connection', async () => {
    const channel = {id: 'bot-1', name: '开发机器人', kind: 'wecom_bot' as const, enabled: 1, config: {bot_id: 'wx-bot'}, secret_fields_configured: ['bot_secret'], callback_path: null, connection: {state: 'connected', message: '已连接并通过认证', updated_at: ''}};
    vi.mocked(platformAiApi.channels).mockResolvedValue({channels: [channel], bindings: [], senders: [{channel_id: 'bot-1', external_user_id: 'encrypted-member', last_chat_id: 'chat', last_seen_at: ''}]});
    vi.mocked(platformAiApi.testChannel).mockResolvedValue({ok: true, message: '长连接认证通过'});
    vi.mocked(platformAiApi.reconnectChannel).mockResolvedValue({ok: true});
    mountConnections(channel.id);
    expect(await screen.findByText('连接状态：已连接并通过认证')).toBeVisible();
    fireEvent.click(screen.getByRole('button', {name: '测试连接'}));
    expect(await screen.findByRole('status')).toHaveTextContent('长连接认证通过');
    expect(platformAiApi.testChannel).toHaveBeenCalledWith('bot-1');
    fireEvent.click(screen.getByRole('button', {name: '重新连接'}));
    await waitFor(() => expect(platformAiApi.reconnectChannel).toHaveBeenCalledWith('bot-1'));
    expect(screen.queryByLabelText('渠道连接')).not.toBeInTheDocument();
    expect(screen.getByText('企业微信智能机器人（长连接）', {exact:true})).toBeVisible();
    expect(screen.queryByRole('combobox', {name:'渠道类型'})).not.toBeInTheDocument();
    expect(screen.getByLabelText('Bot ID')).toHaveValue('wx-bot');
    expect(screen.getByLabelText('Bot Secret')).toHaveAttribute('type', 'password');
    expect(platformAiApi.revealBotSecret).not.toHaveBeenCalled();
    vi.mocked(platformAiApi.revealBotSecret).mockResolvedValue({bot_secret:'fake-secret-for-test'});
    fireEvent.click(screen.getByRole('button', {name: '显示 Bot Secret'}));
    await waitFor(() => expect(screen.getByLabelText('Bot Secret')).toHaveValue('fake-secret-for-test'));
    expect(platformAiApi.revealBotSecret).toHaveBeenCalledWith('bot-1');
    fireEvent.click(screen.getByRole('button', {name: '隐藏 Bot Secret'}));
    expect(screen.getByLabelText('Bot Secret')).toHaveValue('');
    expect(screen.queryByLabelText('外部用户 ID')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: '打开用户绑定'}));
    fireEvent.change(await screen.findByLabelText('最近消息来源'), {target:{value:'encrypted-member'}});
    expect(screen.getByLabelText('外部用户 ID')).toHaveValue('encrypted-member');
  });
  it('subscribes group notifications separately from inbound identity bindings', async () => {
    const channel = {id: 'group-1', name: '开发通知群', kind: 'wecom_webhook' as const, enabled: 1, config: {}, secret_fields_configured: ['webhook_url'], callback_path: null};
    vi.mocked(platformAiApi.channels).mockResolvedValue({channels: [channel], bindings: [], notification_targets: [{id: 'target-1', channel_id: 'group-1', user_id: 'u1', username: 'member', display_name: '成员'}]});
    vi.mocked(platformAiApi.saveNotificationTarget).mockResolvedValue({ok: true});
    vi.mocked(platformAiApi.deleteNotificationTarget).mockResolvedValue({ok: true});
    vi.mocked(platformAiApi.testChannel).mockResolvedValue({ok: true, message: '测试通知已获确认'});
    mountConnections(channel.id, 'access');
    await screen.findByRole('button', {name: '添加通知订阅'});
    expect(screen.queryByLabelText('外部用户 ID')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText('订阅用户'), {target: {value: 'u1'}});
    fireEvent.click(screen.getByRole('button', {name: '添加通知订阅'}));
    await waitFor(() => expect(platformAiApi.saveNotificationTarget).toHaveBeenCalledWith({channel_id: 'group-1', user_id: 'u1'}));
    fireEvent.click(screen.getByRole('button', {name: '取消订阅'}));
    await waitFor(() => expect(platformAiApi.deleteNotificationTarget).toHaveBeenCalledWith('target-1'));
    fireEvent.click(screen.getByRole('button', {name: '打开机器人设置'}));
    fireEvent.click(await screen.findByRole('button', {name: '发送测试通知'}));
    expect(await screen.findByRole('status')).toHaveTextContent('测试通知已获确认');
  });
  it('shows historical evidence without changing task status', async () => {
    vi.mocked(platformAiApi.tasks).mockResolvedValue({tasks:[{id:'task-1',conversation_id:'chat-1',session_id:'session-1',project_id:'p1',requirement:'实现导出',status:'reported_complete',summary:'实现完成，测试未执行。',evidence:'已完成导出功能',updated_at:'2026-10-19'}]});
    records('历史任务');
    await screen.findByText('实现完成，测试未执行。');
    expect(screen.queryByRole('button',{name:'停止跟踪'})).toBeNull();
    fireEvent.click(screen.getByText('结果依据'));
    expect(screen.getByText('已完成导出功能')).toBeVisible();
  });
});

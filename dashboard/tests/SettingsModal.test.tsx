import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentManagementPanel } from '../src/components/AgentManagementPanel';
import { SettingsModal } from '../src/components/SettingsModal';
import {fontCatalog} from '../src/lib/font-catalog';
import { api } from '../src/lib/api';
import {appFontStack,applyAppFont,clientFont,saveClientFont,validAppFont} from '../src/lib/app-font';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return { ...actual, api: { ...actual.api,
    agentManagement: { ...actual.api.agentManagement, list: async () => ({ agents: [], upstreams: [] }) },
    settings: { ...actual.api.settings, get: vi.fn(), update: vi.fn() },
    promptEnhancer: { ...actual.api.promptEnhancer, config: vi.fn() },
  } };
});

describe('settings', () => {
  let client: QueryClient;

  beforeEach(() => {
    localStorage.clear();sessionStorage.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    vi.mocked(api.settings.get).mockResolvedValue({ settings: {
      memory_cleanup_enabled: 'true', memory_cleanup_threshold_percent: '90', memory_cleanup_idle_minutes: '20',
    } });
    vi.mocked(api.settings.update).mockImplementation(async (settings) => ({ ok: true, settings }));
    vi.mocked(api.promptEnhancer.config).mockResolvedValue({ config: {
      enabled: false, endpoint: '', model: '', mode: 'standard', context_rounds: 3, timeout_ms: 30000, has_api_key: false,
    } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ clients: [], programs: [], jobs: [], addresses: [], port: 42010 })));
  });

  afterEach(() => { client.clear(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

  async function mount(readOnly = false) {
    const view = render(<QueryClientProvider client={client}><SettingsModal userId="alice" onClose={vi.fn()} readOnly={readOnly} /></QueryClientProvider>);
    await screen.findByLabelText('平台字体');
    return view;
  }
  const openPrograms = () => fireEvent.click(screen.getByRole('tab',{name:'Agent 程序'}));
  it('starts platform settings on appearance and loads programs only from Agent configuration', async () => {
    await mount();
    expect(screen.getByRole('button',{name:'外观'})).toHaveAttribute('aria-current','page');
    expect(screen.queryByText('Agent 程序')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url])=>String(url).includes('/agent-programs'))).toBe(false);
  });
  it('edits only the selected command from the programs tab and keeps failed drafts', async () => {
    const settings = {session_codex_command: 'codex --yolo', session_pi_command: ''};
    vi.mocked(api.settings.get).mockResolvedValue({ settings });
    vi.mocked(api.settings.update).mockRejectedValueOnce(Error('路径无效')).mockImplementation(async patch => ({ok:true, settings:{...settings,...patch}}));
    const programs = [
      {agent:{id:'codex',label:'Codex',presentation:{icon:'codex'}},status:'installed',scope:'managed',inUse:true,canUpdate:true},
      {agent:{id:'pi',label:'Pi',presentation:{icon:'pi'}},status:'missing',executable:{defaultCommand:'pi',hint:'程序名或绝对路径'}},
    ];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({programs,jobs:[],clients:[]})));
    const view = (administrator: boolean, readOnly = false) => <QueryClientProvider client={client}>
      <AgentManagementPanel userId="alice" administrator={administrator} readOnly={readOnly} />
    </QueryClientProvider>;
    const {rerender} = render(view(false, true));
    openPrograms();
    expect(screen.queryByRole('button',{name:'普通会话'})).toBeNull();
    fireEvent.click(await screen.findByRole('button',{name:'查看 Codex'}));
    expect(screen.getByLabelText('普通会话启动命令')).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button',{name:'关闭'}));
    rerender(view(false));
    expect(screen.queryByRole('button',{name:'更新 Codex'})).toBeNull();
    expect(screen.getByRole('button',{name:'查看 Pi'})).toBeEnabled();
    fireEvent.click(screen.getByRole('button',{name:'编辑 Codex'}));
    const command = screen.getByLabelText('普通会话启动命令');
    expect(command).toHaveValue('codex --yolo');
    fireEvent.change(command,{target:{value:'draft'}});
    fireEvent.click(screen.getByRole('button',{name:'取消'}));
    expect(api.settings.update).not.toHaveBeenCalled();
    rerender(view(true));
    expect(screen.getByRole('button',{name:'更新 Codex'})).toBeEnabled();
    expect(screen.getByRole('button',{name:'卸载 Codex'})).toBeDisabled();
    const edit = screen.getByRole('button',{name:'编辑 Pi'});
    fireEvent.click(edit);
    const input = screen.getByLabelText('普通会话启动命令');
    expect(input).toHaveAttribute('placeholder','pi');
    fireEvent.change(input,{target:{value:'/opt/cli/pi'}});
    fireEvent.click(screen.getByRole('button',{name:'保存'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('路径无效');
    expect(input).toHaveValue('/opt/cli/pi');
    fireEvent.click(screen.getByRole('button',{name:'保存'}));
    await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.settings.update).toHaveBeenLastCalledWith({session_pi_command:'/opt/cli/pi'});
    fireEvent.click(edit);
    expect(screen.getByLabelText('普通会话启动命令')).toHaveValue('/opt/cli/pi');
  });
  it('renders a registered command without fixed engine fields',async()=>{
    vi.mocked(api.settings.get).mockResolvedValue({settings:{session_fixture_agent_command:'fixture-runner'}});
    const agent = {id:'fixture_agent',label:'Fixture',presentation:{icon:'agent'}};
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({programs:[{agent,status:'unsupported'}],jobs:[],clients:[]})));
    render(<QueryClientProvider client={client}><AgentManagementPanel userId="alice" /></QueryClientProvider>);
    openPrograms();
    fireEvent.click(await screen.findByRole('button',{name:'编辑 Fixture'}));
    expect(screen.getByLabelText('普通会话启动命令')).toHaveValue('fixture-runner');
    expect(screen.getAllByRole('button',{name:/^编辑 /})).toHaveLength(1);
  });
  it('shows program versions read-only and allows an administrator to retry an installation failure', async () => {
    const row = {
      agent: { id: 'pi', label: 'Pi', presentation: { icon: 'pi', color: '#666' } },
      status: 'missing', version: null, latestVersion: '1.12.0', publishedAt: '2026-12-25T18:49:48.034Z',
    };
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/settings/agent-programs/pi/install') {
        attempts++;
        if (attempts === 1) return Response.json({ error: '安装失败' }, { status: 502 });
        Object.assign(row, { status: 'installed', version: '1.12.0', scope: 'managed' });
        return Response.json({ status: 'installed', version: '1.12.0' });
      }
      return Response.json(url === '/api/settings/agent-programs' ? { programs: [row] } : { clients: [] });
    }));
    const view = (admin: boolean) => <QueryClientProvider client={client}>
      <AgentManagementPanel userId="alice" administrator={admin} readOnly={!admin} />
    </QueryClientProvider>;
    const { rerender } = render(view(false));
    openPrograms();
    await screen.findByText('2026-12-26 02:49');
    expect(screen.queryByRole('button', { name: '安装 Pi' })).toBeNull();
    expect(screen.getByText('未安装')).toBeVisible();
    rerender(view(true));
    const button = screen.getByRole('button', { name: '安装 Pi' });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Pi 安装失败');
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await screen.findByText('已安装');
    expect(screen.getAllByText('1.12.0')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(attempts).toBe(2);
  });

  it('keeps actions visible with all programs installed and checks availability before offering uninstall', async () => {
    const programs = [
      { id: 'pi', label: 'Pi', inUse: false, canUpdate: false },
      { id: 'codex', label: 'Codex', inUse: true, canUpdate: true },
    ].map(({ id, label, inUse, canUpdate }) => ({
      agent: { id, label, presentation: { icon: id, color: '#666' } },
      status: 'installed', version: '1.9.0', latestVersion: canUpdate ? '1.10.0' : '1.9.0', scope: 'managed', inUse, canUpdate,
    }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url === '/api/settings/agent-programs' ? { programs } : { clients: [] })));
    render(<QueryClientProvider client={client}><AgentManagementPanel administrator userId="alice" /></QueryClientProvider>);
    openPrograms();
    expect(screen.queryByRole('heading',{name:/Agent 程序/})).toBeNull();
    await screen.findByText('已安装 2 / 2');
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '更新 Pi' })).toBeNull();
    expect(screen.getByRole('button', { name: '更新 Codex' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '卸载 Codex' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '卸载 Pi' })).toBeEnabled();
  });

  it('tracks concurrent changes per program, restores stages and isolates failed updates', async () => {
    const programs = ['Pi', 'Codex'].map(label => ({
      agent: { id: label.toLowerCase(), label, presentation: { icon: label.toLowerCase(), color: '#666' } },
      status: 'installed', version: '1.0.0', latestVersion: '2.0.0', scope: 'managed', inUse: false, canUpdate: true,
    }));
    const jobs: Record<string, unknown>[] = [];
    let accept!: () => void;
    const waiting = new Promise<void>(resolve => { accept = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/agent-programs')) return Response.json({ programs });
      if (url.endsWith('/progress')) return Response.json({ jobs });
      if (url.endsWith('/update')) {
        const agentId = url.split('/').at(-2);
        const job = { id: agentId, agentId, action: 'update', state: 'running', stage: 'applying', elapsedMs: 12000 };
        jobs.push(job);
        if (agentId === 'pi') await waiting;
        expect(new Headers(init?.headers).get('Prefer')).toBe('respond-async');
        return Response.json({ job }, { status: 202 });
      }
      return Response.json({ clients: [] });
    }));
    render(<QueryClientProvider client={client}><AgentManagementPanel administrator userId="alice" /></QueryClientProvider>);
    openPrograms();
    fireEvent.click(await screen.findByRole('button', { name: '更新 Pi' }));
    await waitFor(() => expect(jobs).toHaveLength(1));
    const other = screen.getByRole('button', { name: '更新 Codex' });
    expect(other).toBeEnabled();
    fireEvent.click(other);
    accept();
    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(2));
    expect(screen.getAllByText(/12s/)).toHaveLength(2);
    fireEvent.click(screen.getByRole('tab', { name: 'API 上游' }));
    Object.assign(jobs[0], { state: 'failed', error: '更新或验证失败' });
    Object.assign(jobs[1], { stage: 'verifying' });
    openPrograms();
    expect(await screen.findByRole('alert')).toHaveTextContent('Pi 更新或验证失败');
    expect(screen.getByRole('button', { name: '更新 Pi' })).toBeEnabled();
    expect(screen.getByRole('progressbar', { name: 'Codex 更新进度' })).toHaveAttribute('aria-valuenow', '3');
    expect(jobs).toHaveLength(2);
  });

  it('pairs only through an administrator action, shows the complete invitation by default and revokes after confirmation',async()=>{
    let paired=false;
    const calls:string[]=[];
    const data={agents:[{project:'Work',id:'local',name:'Review'}],links:[{link_id:'fixture',tab_id:'local',status:'pairing',label:'Mac',direction:'inbound'}]};
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
      if(url!=='/api/remote-instances'&&url!=='/api/remote-instances/fixture')return Response.json({clients:[]});
      if(init?.method==='POST'){
        calls.push(String(init.body));paired=true;
        return Response.json({link_id:'fixture',code:'fixture-secret'});
      }
      if(init?.method==='DELETE'){paired=false;return Response.json({ok:true});}
      return Response.json({...data,links:paired?data.links:[]});
    }));
    render(<QueryClientProvider client={client}><SettingsModal administrator userId="alice" onClose={vi.fn()}/></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button',{name:'远程实例'}));
    await screen.findByText(/暂无远程连接/);
    fireEvent.click(screen.getByRole('button', {name: '添加连接'}));
    await screen.findByRole('option',{name:/Review/});
    fireEvent.change(screen.getByRole('combobox',{name:/本机 agent/}),{target:{value:'local'}});
    fireEvent.change(screen.getByLabelText('对方设备备注'),{target:{value:'Mac'}});
    fireEvent.click(screen.getByRole('button',{name:'生成配对码'}));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox',{name:/我信任/}));
    fireEvent.click(screen.getByRole('button',{name:'生成配对码'}));
    const invitation=await screen.findByLabelText('一次性配对码') as HTMLTextAreaElement;
    expect(invitation.tagName).toBe('TEXTAREA');
    expect(invitation.value).toBe('fixture-secret');
    fireEvent.click(screen.getByRole('button',{name:'隐藏配对码'}));
    expect(screen.getByLabelText('一次性配对码').getAttribute('type')).toBe('password');
    fireEvent.click(screen.getByRole('button',{name:'显示配对码'}));
    expect((screen.getByLabelText('一次性配对码') as HTMLTextAreaElement).value).toBe('fixture-secret');
    expect(JSON.parse(calls[0])).toEqual({label:'Mac',tab_id:'local',trust:true});
    expect(JSON.stringify(client.getQueryData(['remote-instances','alice']))).not.toContain('fixture-secret');
    expect(screen.queryByRole('combobox', {name: '本机 agent'})).toBeNull();
    expect(screen.getByText(/另一台设备.*已有配对码/)).toBeTruthy();
    expect(screen.getByRole('dialog', {name: '连接详情'})).toBeVisible();
    fireEvent.click(screen.getByRole('button', {name: '关闭连接详情'}));
    expect(screen.queryByLabelText('一次性配对码')).toBeNull();
    fireEvent.click(screen.getByText('详情'));
    expect(screen.getByLabelText('一次性配对码')).toHaveValue('fixture-secret');
    const confirm=vi.spyOn(window,'confirm').mockReturnValue(true);
    await waitFor(()=>expect((screen.getByRole('button',{name:'撤销配对'}) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button',{name:'撤销配对'}));
    await waitFor(()=>expect(screen.queryByText('等待配对')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', {name: '添加连接'})).toBeEnabled());
    fireEvent.click(screen.getByRole('button', {name: '添加连接'}));
    confirm.mockRestore();
    fireEvent.click(screen.getByRole('button',{name:'已有配对码'}));
    expect(screen.getByLabelText('对方服务地址')).toBeTruthy();
    expect(screen.getByLabelText('配对码').tagName).toBe('TEXTAREA');
  });
  it('checks the entire invitation locally, clears stale errors and preserves the agent when switching sides', async () => {
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url:string,init?:RequestInit)=>{
      if(url!=='/api/remote-instances')return Response.json({clients:[]});
      if(init?.method==='POST'){
        posts.push(String(init.body));
        return Response.json({error:'此配对已存在，请刷新状态。',code:'duplicate_link'},{status:409});
      }
      return Response.json({agents:[{project:'Work',id:'local',name:'Review'}],links:[]});
    }));
    render(<QueryClientProvider client={client}><SettingsModal administrator userId="alice" onClose={vi.fn()}/></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button',{name:'远程实例'}));
    await screen.findByText(/暂无远程连接/);
    fireEvent.click(screen.getByRole('button', {name: '添加连接'}));
    await screen.findByRole('option',{name:/Review/});
    const set=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}});
    set('本机 agent','local');
    set('对方设备备注','Mac');
    fireEvent.click(screen.getByRole('button',{name:'已有配对码'}));
    set('对方服务地址','http://192.168.0.104:42011');
    set('配对码','x'.repeat(15));
    fireEvent.click(screen.getByRole('checkbox',{name:/我信任/}));
    const connect=screen.getByRole('button',{name:'连接设备'});
    fireEvent.click(connect);
    expect(await screen.findByText(/15 个字符.*80/)).toBeTruthy();
    expect(posts).toHaveLength(0);
    set('配对码','x'.repeat(80));
    expect(screen.getByText(/配对码格式/)).toBeTruthy();
    const code='00000000-0000-4000-8000-000000000001.'+'x'.repeat(43);
    set('配对码',' '+code+' ');
    expect(screen.queryByText(/配对码格式/)).toBeNull();
    fireEvent.click(connect);
    await screen.findByText(/此配对已存在/);
    expect(JSON.parse(posts[0])).toMatchObject({tab_id:'local',label:'Mac',join:{code}});
    fireEvent.click(screen.getByRole('button',{name:'还没有配对码'}));
    expect(screen.queryByText(/此配对已存在/)).toBeNull();
    expect((screen.getByLabelText('对方设备备注') as HTMLInputElement).value).toBe('Mac');
  });
  it('keeps the connection list separate from setup and clears consent on changing sides', async () => {
    const agents = [{project: 'Work', id: 'local', name: 'Review'}];
    const links = [{link_id: 'fixture', tab_id: 'local', label: 'Mac', status: 'online', remote_name: 'Design',
      remote_tab_id: 'remote-id', remote_engine: 'freehand'}];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({agents, links})));
    render(<QueryClientProvider client={client}><SettingsModal administrator userId="alice" onClose={vi.fn()}/></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', {name: '远程实例'}));
    await screen.findByText('在线');
    expect(screen.queryByRole('combobox', {name: '本机 agent'})).toBeNull();
    expect(screen.getByText('Review')).toBeVisible();
    expect(screen.getByText('Design')).toBeVisible();
    const table = screen.getByRole('table', {name: '远程连接'});
    expect(table.querySelectorAll('tbody tr')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', {name: '添加连接'}));
    expect(screen.getByRole('dialog', {name: '添加连接'})).toBeVisible();
    expect(table).toBeVisible();
    expect(screen.getByRole('combobox', {name: '本机 agent'})).toHaveValue('local');
    fireEvent.click(screen.getByRole('checkbox', {name: /我信任/}));
    fireEvent.click(screen.getByRole('button', {name: '已有配对码'}));
    expect(screen.getByRole('checkbox', {name: /我信任/})).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: 'https://host.test\nshort' } });
    expect(screen.getByLabelText('对方服务地址')).toHaveValue('https://host.test');
    expect(screen.getByText(/5 个字符.*80/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', {name: '取消'}));
    expect(screen.queryByRole('combobox', {name: '本机 agent'})).toBeNull();
    expect(screen.getByText('Design')).toBeVisible();
  });
  it('keeps an issued code available if the list refresh and clipboard both fail', async () => {
    let issued = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== '/api/remote-instances') return Response.json({ clients: [] });
      if (init?.method === 'POST') {
        issued = true;
        return Response.json({ link_id: 'fixture', code: 'sample-only' });
      }
      if (issued) return Response.json({ error: '刷新失败' }, { status: 503 });
      return Response.json({ agents: [{ project: 'Work', id: 'local', name: 'Review' }], links: [] });
    }));
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    render(<QueryClientProvider client={client}><SettingsModal administrator userId="alice" onClose={vi.fn()}/></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: '远程实例' }));
    await screen.findByText(/暂无远程连接/);
    fireEvent.click(screen.getByRole('button', {name: '添加连接'}));
    fireEvent.change(await screen.findByLabelText('对方设备备注'), { target: { value: 'Mac' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /我信任/ }));
    fireEvent.click(screen.getByRole('button', { name: '生成配对码' }));
    await screen.findByText('刷新失败');
    fireEvent.click(screen.getByRole('button', { name: '复制地址和配对码' }));
    await screen.findByText(/无法自动复制/);
    expect(screen.getByLabelText('一次性配对码')).toHaveValue('sample-only');
    expect(JSON.stringify(client.getQueryData(['remote-instances', 'alice']))).not.toContain('sample-only');
  });
  it('does not expose remote pairing to ordinary users',async()=>{
    await mount();
    expect(screen.queryByRole('button',{name:'远程实例'})).toBeNull();
  });
  it('omits retired terminal cleanup settings for all users', async()=>{
    await mount();
    expect(screen.queryByLabelText('内存使用率阈值（%）')).toBeNull();
    expect(screen.queryByRole('button',{name:'服务器'})).toBeNull();
  });
  it('keeps per-account choices independent and falls back for invalid storage', () => {
    const saved = {family:'LXGW WenKai Screen', size:'17'};
    saveClientFont('alice', saved);
    sessionStorage.clear();
    expect(clientFont('bob')).toEqual({family:'',size:'16'});
    expect(clientFont('alice')).toEqual(saved);
    sessionStorage.setItem('agents:font:alice', '{');
    localStorage.setItem('agents:font:alice', JSON.stringify({...saved,size:'500'}));
    expect(clientFont('alice')).toEqual({family:'',size:'16'});
  });
  it('uses the reading default for inherited fonts but preserves the same font when explicitly saved', () => {
    const legacy = {family:'Noto Sans SC', size:'15'};
    sessionStorage.setItem('agents:font:alice', JSON.stringify(legacy));
    expect(clientFont('alice')).toEqual({family:'', size:'16'});
    saveClientFont('alice', legacy);
    expect(clientFont('alice')).toEqual(legacy);
  });
  it('accepts family names with parentheses and rejects CSS fragments', () => {
    for (const family of ['朱雀仿宋 (预览测试版)', '朱雀仿宋（试用版）']) {
      expect(validAppFont(family)).toBe(true);
      expect(appFontStack(family)).toContain('"' + family + '"');
      saveClientFont('alice',{family,size:'16'});
      sessionStorage.clear();
      expect(clientFont('alice').family).toBe(family);
    }
    for (const name of ['Bad", serif', 'a; color:red', 'x'.repeat(101), 'A\nB', 'A\\B']) {
      expect(validAppFont(name)).toBe(false);
    }
  });
  function chooseFont(name: RegExp) {
    fireEvent.click(screen.getByLabelText('平台字体'));
    fireEvent.change(screen.getByRole('searchbox',{name:'搜索字体'}),{target:{value:name.source}});
    fireEvent.click(screen.getByRole('button',{name}));
  }
  it('merges styles and bilingual aliases, and ranks installed families above unverified names', () => {
    const catalog = fontCatalog([
      {family: 'Zhuque Fangsong (Preview)', fullName: 'Zhuque Fangsong Regular'},
      {family: 'Zhuque FangSong (Preview)', postscriptName: 'ZhuqueFangsong-Bold'},
      {family: 'Noto Sans SC'}, {family: 'LXGW WenKai'}, {family: 'Example Serif'},
      {family: 'Invalid;name'}, {family: ' '},
    ]);
    const installed = catalog.filter(font => font.installed);
    expect(installed.map(font => font.style)).toEqual(['黑体','楷体','仿宋','宋体']);
    const fang = installed.find(font => font.style === '仿宋')!;
    expect(fang.search).toContain('朱雀仿宋');
    expect(fang.search).toContain('zhuquefangsongbold');
    expect(catalog.indexOf(fang)).toBeLessThan(catalog.findIndex(font => font.source === '待确认'));
  });
  it('keeps manual and built-in choices available without font enumeration', async () => {
    vi.stubGlobal('queryLocalFonts', undefined);
    await mount();
    fireEvent.click(screen.getByRole('button',{name:'外观'}));
    fireEvent.click(screen.getByLabelText('平台字体'));
    expect(screen.getByText(/仍可手动输入字体名/)).toBeVisible();
    expect(screen.getByRole('button',{name:/阅读默认/})).toBeEnabled();
    fireEvent.click(screen.getByRole('button',{name:'关闭选择平台字体'}));
    fireEvent.click(screen.getByText('自定义字体'));
    fireEvent.change(screen.getByLabelText('自定义字体名称'),{target:{value:'朱雀仿宋（预览版）'}});
    expect(screen.getByRole('button',{name:'保存设置'})).toBeEnabled();
  });
  it('restores the humanist reading preset after a temporary change without updating platform settings', async () => {
    const view = await mount(true);
    fireEvent.click(screen.getByRole('button',{name:'外观'}));
    chooseFont(/人文阅读/);
    expect(screen.getByLabelText('字体预览').querySelector('strong')).toHaveTextContent('任务进展');
    expect(screen.getByText('下一步 · What’s next')).toBeVisible();
    fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    await screen.findByText('已保存');
    chooseFont(/内置黑体/);
    expect(screen.queryByText('下一步 · What’s next')).toBeNull();
    view.unmount();
    sessionStorage.clear();
    await mount(true);
    fireEvent.click(screen.getByRole('button',{name:'外观'}));
    await waitFor(() => expect(screen.getByLabelText('平台字体')).toHaveTextContent('人文阅读'));
    expect(screen.getByText('下一步 · What’s next')).toBeVisible();
    expect(api.settings.update).not.toHaveBeenCalled();
  });
  it('can save local fonts with read-only platform access', async () => {
    await mount(true);
    fireEvent.click(screen.getByRole('button',{name:'外观'}));
    expect(screen.getByLabelText('界面主题')).toBeDisabled();
    const options = screen.getByLabelText('平台字体');
    expect(options).toBeEnabled();
    chooseFont(/霞鹜文楷 · 屏幕版/);
    fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    await screen.findByText('已保存');
    expect(api.settings.update).not.toHaveBeenCalled();
    expect(clientFont('alice').family).toBe('LXGW WenKai Screen');
  });
  it('only submits shared fields when changing a font and theme together', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button',{name:'外观'}));
    fireEvent.change(screen.getByLabelText('界面主题'),{target:{value:'light'}});
    chooseFont(/站酷小薇体/);
    fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    await screen.findByText('已保存');
    expect(api.settings.update).toHaveBeenCalledWith({app_theme:'light'});
    expect(clientFont('alice').family).toBe('ZCOOL XiaoWei');
  });
  it('previews a custom font, saves it and restores the saved font after a later unsaved preview',async()=>{
    const view=render(<QueryClientProvider client={client}><SettingsModal userId="alice" onClose={vi.fn()}/></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button',{name:'外观'}));
    await screen.findByLabelText('平台字体');
    fireEvent.click(screen.getByText('自定义字体'));fireEvent.change(screen.getByLabelText('自定义字体名称'),{target:{value:'测试字体'}});
    expect(document.documentElement.style.getPropertyValue('--app-font-family')).toBe(appFontStack('测试字体'));fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    await screen.findByText('已保存');
    expect(api.settings.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'外观'}));chooseFont(/Arial/);view.unmount();expect(document.documentElement.style.getPropertyValue('--app-font-family')).toBe(appFontStack('测试字体'));
  });

  it('restores the persisted font if saving a preview fails',async()=>{
    saveClientFont('alice',{family:'Arial',size:'15'});applyAppFont('Arial');
    const view=render(<QueryClientProvider client={client}><SettingsModal userId="alice" onClose={vi.fn()}/></QueryClientProvider>);await waitFor(()=>expect(screen.getByLabelText('平台字体')).toHaveTextContent('Arial'));
    fireEvent.click(screen.getByRole('button',{name:'外观'}));chooseFont(/微软雅黑/);
    fireEvent.change(screen.getByLabelText('应用字体大小'),{target:{value:'13'}});
    expect(document.documentElement.style.getPropertyValue('--app-font-size')).toBe('13px');
    const write=vi.spyOn(Storage.prototype,'setItem').mockImplementationOnce(()=>{throw new Error('blocked');});
    fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('无法保存字体');
    write.mockRestore();
    view.unmount();
    expect(document.documentElement.style.getPropertyValue('--app-font-family')).toBe(appFontStack('Arial'));
    expect(document.documentElement.style.getPropertyValue('--app-font-size')).toBe('15px');
  });
});

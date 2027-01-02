import {reading} from './metric-reading';
import {builtinAgentDescriptors} from '../src/lib/agents';
import {launchCatalog} from '../src/components/launch-queries';
import {providerEditors} from '../src/components/provider-editors';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {AgentProviderStatuses} from '../src/components/AgentProviderStatuses';
import {ActiveSessionAccountStatus} from '../src/components/SessionAccountStatus';
import {api, fetchJSON, type CodexEnvironment, type Session} from '../src/lib/api';

vi.mock('../src/lib/api', async original => {
  const actual = await original<typeof import('../src/lib/api')>();
  return {
    ...actual,
    fetchJSON: vi.fn(async (path: string) => path.includes('/upstreams/insights?') ? {summary:{requests:0}, keys:[],options:{},timezone:'Asia/Shanghai'} : path.endsWith('/reset-credits')
      ? {account: {email: 'fixture@example.invalid', plan: 'pro'}, resets: null}
      : {usage: {rows: [], timezone: 'UTC'}}),
    api: {...actual.api, codexEnvironments: {list: vi.fn(), quota: vi.fn(), grokAllowance: vi.fn()},
      claudeEnvironments:{list:vi.fn()},agentQuota: {read: vi.fn()}, agentManagement: {get: vi.fn()}},
  };
});

const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
beforeEach(() => {
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[]});
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic', environments:[]});
});
afterEach(() => {client.clear(); vi.clearAllMocks();});

function provider(id: string, fields: Partial<CodexEnvironment> = {}): CodexEnvironment {
  return {id, name: id, kind: 'account', auth_mode: 'account', enabled: true, allowed_user_ids: null, ...fields};
}

function quota(remainingPercent: number) {
  return {quota: {usedPercent: 100 - remainingPercent, remainingPercent, windowDurationMins: 10080,
    resetsAt: null, planType: null, checkedAt: '2026-11-09T00:00:00Z'}};
}

const mount = (isAdmin = true, settingsOnly = false) => render(
  <QueryClientProvider client={client}>
    <AgentProviderStatuses isAdmin={isAdmin} canReadAgents={!settingsOnly} canReadSettings={settingsOnly} />
  </QueryClientProvider>,
);
async function openUsage() {
  fireEvent.click(await screen.findByRole('button', {name: 'Usage', exact: true}));
  fireEvent.click(await screen.findByRole('button', {name: '账号管理'}));
}

it.each([false, true])('hides empty or inaccessible Provider entries and follows list changes (phone=%s)', async phone => {
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(75));
  const unavailable = [provider('disabled', {enabled:false, can_control:true}), provider('private', {can_control:false})];
  const claude = (environments: CodexEnvironment[]) => ({current:'anthropic', environments});
  const codex = {environments:[provider('disabled', {enabled:false})]};
  vi.mocked(api.agentManagement.get).mockResolvedValueOnce({state:{providers:[]}} as Awaited<ReturnType<typeof api.agentManagement.get>>);
  client.setQueryData(['codex-environments'], codex);
  client.setQueryData(['claude-environments'], claude(unavailable));
  render(<QueryClientProvider client={client}>
    <AgentProviderStatuses isAdmin phone={phone} canReadAgents canReadSettings />
  </QueryClientProvider>);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(api.agentManagement.get).not.toHaveBeenCalled();
  act(() => {
    client.setQueryData(['claude-environments'], claude([provider('team', {can_control:true})]));
    client.setQueryData(['codex-environments'], {environments:[provider('account')]});
  });
  const entry = await screen.findByRole('button', {name:'Usage'});
  expect(screen.getAllByRole('button')).toEqual([entry]);
  expect(entry).toHaveTextContent('Usage');
  expect(fetchJSON).not.toHaveBeenCalled();
  expect(api.codexEnvironments.quota).not.toHaveBeenCalled();
  fireEvent.click(entry);
  fireEvent.click(await screen.findByRole('button', {name: '账号管理'}));
  expect(await screen.findByRole('tab', {name:'team'})).toBeVisible();
  act(() => {
    client.setQueryData(['claude-environments'], claude([]));
    client.setQueryData(['codex-environments'], {environments:[]});
  });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryAllByRole('button')).toHaveLength(0);
});

it('lists a shared Key once and keeps unrelated same-name accounts selectable in Usage', async () => {
  client.setQueryData(['codex-environments'], {environments:[
    provider('one', {name:'Team',kind:'provider',auth_mode:'api',api_key_id:'shared'}),
  ]});
  client.setQueryData(['claude-environments'], {current:'anthropic',environments:[
    provider('shadow', {name:'Copy',can_control:true,api_key_id:'shared'}),
    provider('one', {name:'Team',can_control:true,api_key_id:'different'}),
  ]});
  mount();
  await openUsage();
  const dialog = within(await screen.findByRole('dialog', {name:'Usage'}));
  const tabs = dialog.getAllByRole('tab');
  expect(tabs).toHaveLength(2);
  expect(tabs[0]).toHaveAccessibleName(/Team.*Codex/);
  expect(tabs[1]).toHaveAccessibleName(/Team.*Claude/);
  fireEvent.keyDown(tabs[0], {key:'ArrowRight'});
  expect(tabs[1]).toHaveAttribute('aria-selected','true');
  expect(vi.mocked(fetchJSON).mock.calls.some(([path])=>path.includes('/shadow/'))).toBe(false);
});

it('compares account quotas in one table and refreshes only the selected Provider', async () => {
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments: [provider('a'), provider('b')]});
  vi.mocked(api.codexEnvironments.quota).mockImplementation(async id => quota(id === 'a' ? 80 : 40));
  mount();

  const entry = await screen.findByRole('button', {name: 'Usage', exact: true});
  expect(screen.getAllByRole('button')).toEqual([entry]);
  expect(api.codexEnvironments.list).toHaveBeenCalledTimes(1);
  expect(api.codexEnvironments.quota).not.toHaveBeenCalled();
  entry.focus();
  fireEvent.click(entry);
  fireEvent.click(await screen.findByRole('button', {name: '账号管理'}));

  const dialog = screen.getByRole('dialog', {name: 'Usage'});
  expect(within(dialog).queryByRole('heading',{name:'Usage'})).toBeNull();
  expect(within(dialog).queryByRole('combobox',{name:'账号或 Key'})).toBeNull();
  const table = within(await within(dialog).findByRole('table',{name:'Codex 账号总览'}));
  expect(await table.findByText(reading('80%'))).toBeVisible();
  const second=table.getByRole('button',{name:'b'});
  expect(await table.findByText(reading('40%'))).toBeVisible();
  expect(vi.mocked(api.codexEnvironments.quota).mock.calls.flat().sort()).toEqual(['a', 'b']);
  const reports=()=>vi.mocked(fetchJSON).mock.calls.map(([path])=>path).filter(path=>path.includes('/insights'));
  expect(reports()).toEqual([expect.stringContaining('/upstreams/insights?scope=mine'),expect.stringContaining('/a/insights?view=periods&limit=1')]);
  fireEvent.click(second);
  expect(second).toHaveAttribute('aria-pressed','true');
  await waitFor(()=>expect(reports().at(-1)).toContain('/b/insights?view=periods&limit=1'));
  const panel = within(dialog).getByRole('tabpanel', {name: 'codex'});
  expect(await within(panel).findByRole('region', {name: '账号额度与用量'})).toBeVisible();
  await waitFor(() => expect(within(panel).getByRole('button', {name: '刷新缓存'})).toBeEnabled());

  vi.mocked(api.codexEnvironments.quota).mockClear();
  fireEvent.click(within(panel).getByRole('button', {name: '刷新缓存'}));
  await waitFor(() => expect(api.codexEnvironments.quota).toHaveBeenCalledExactlyOnceWith('b'));
  fireEvent.keyDown(second, {key: 'Escape'});
  const original = screen.getByRole('dialog',{name:'我的用量分析'});
  fireEvent.keyDown(original,{key:'Escape'});
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(entry).toHaveFocus();
});

it.each([false,true])('hides Usage and skips requests for members even with permissions and cached accounts (phone=%s)', async phone => {
  client.setQueryData(['codex-environments'], {environments:[provider('member-account')]});
  const view = (admin:boolean) => <QueryClientProvider client={client}>
    <AgentProviderStatuses isAdmin={admin} phone={phone} canReadAgents canReadSettings />
  </QueryClientProvider>;
  vi.mocked(api.agentManagement.get).mockResolvedValueOnce({state:{providers:[]}} as Awaited<ReturnType<typeof api.agentManagement.get>>);
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(50));
  const rendered = render(view(false));
  expect(screen.queryByRole('button',{name:'Usage'})).toBeNull();
  expect(api.codexEnvironments.list).not.toHaveBeenCalled();
  expect(api.claudeEnvironments.list).not.toHaveBeenCalled();
  expect(fetchJSON).not.toHaveBeenCalled();
  rendered.rerender(view(true));
  await openUsage();
  expect(screen.getByRole('dialog',{name:'Usage'})).toBeVisible();
  expect(vi.mocked(fetchJSON).mock.calls.some(([path])=>path.includes('/upstreams/insights?scope=platform'))).toBe(true);
  rendered.rerender(view(false));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button',{name:'Usage'})).toBeNull();
});

it('keeps enabled native, configured and pending Providers and omits disabled ones', async () => {
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments: [
    provider('本机账号', {kind: 'native'}), provider('其他账号'),
    provider('待认证', {auth_mode: null}), provider('已停用', {enabled: false}),
  ]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue({quota: null, reason: 'not_applicable'});
  mount();
  await openUsage();

  expect(await screen.findAllByText('当前认证方式不提供订阅额度')).toHaveLength(2);
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['codex', '待认证']);
  expect(within(screen.getByRole('table',{name:'Codex 账号总览'})).getAllByRole('button').map(item=>item.textContent)).toEqual(['本机账号','其他账号']);
  fireEvent.click(screen.getByRole('tab', {name: '待认证'}));
  expect(screen.getByRole('tabpanel', {name: '待认证'})).toHaveTextContent('等待确认认证方式');
});

it('offers a retry on refresh failure and removes the entry when the last Provider is disabled', async () => {
  vi.mocked(api.codexEnvironments.list).mockResolvedValueOnce({environments:[provider('pending', {auth_mode:null})]})
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({environments: [provider('disabled', {enabled: false})]});
  mount();
  await openUsage();
  await act(() => client.invalidateQueries({queryKey:['codex-environments']}));
  fireEvent.click(await screen.findByRole('button', {name: '重试'}));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('button', {name:'Usage'})).toBeNull();
  expect(api.agentQuota.read).not.toHaveBeenCalled();
});

it('keeps the native account visible after a quota error and allows retry', async () => {
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments: [provider('本机账号', {kind: 'native'})]});
  vi.mocked(api.codexEnvironments.quota).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(quota(70));
  mount();
  await openUsage();
  expect(await screen.findByText('周额度暂不可用')).toBeVisible();
  const refresh = await screen.findByRole('button', {name: '刷新缓存'});
  await waitFor(() => expect(refresh).toBeEnabled());
  fireEvent.click(refresh);
  expect(await screen.findByText(reading('70%'))).toBeVisible();
});

it('keeps the selected Provider after a rename and falls back when it is disabled', async () => {
  const first = provider('first');
  vi.mocked(api.codexEnvironments.list)
    .mockResolvedValueOnce({environments: [first, provider('b', {name: '旧名称'})]})
    .mockResolvedValueOnce({environments: [first, provider('b', {name: '新名称'})]})
    .mockResolvedValueOnce({environments: [first, provider('b', {name: '新名称', enabled: false})]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(75));
  mount();
  await openUsage();
  fireEvent.click(await screen.findByRole('button',{name:'旧名称'}));
  await act(() => client.invalidateQueries({queryKey: ['codex-environments']}));
  expect(await screen.findByRole('button', {name:'新名称',pressed:true})).toBeInTheDocument();
  await act(() => client.invalidateQueries({queryKey: ['codex-environments']}));
  expect(await screen.findByRole('button', {name:'first',pressed:true})).toBeVisible();
  expect(screen.queryByRole('button', {name: '新名称'})).not.toBeInTheDocument();
});

it('hides the unconfigured native Claude placeholder with settings-only access', async () => {
  vi.mocked(api.agentManagement.get).mockResolvedValueOnce({state:{providers:[
    {id:'anthropic', enabled:true, status:'warning'}, {id:'other', enabled:false, status:'ready'},
  ]}} as Awaited<ReturnType<typeof api.agentManagement.get>>);
  mount(true, true);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(api.claudeEnvironments.list).not.toHaveBeenCalled();
});

it('shows the Claude OAuth status in Usage for users with settings access', async () => {
  const claudeAuth = (method: string) => ({
    state: {authentication: {status: 'authenticated', method},installation:{status:'ready',version:'2.1.1'},
      providers:[{id:'team',name:'Team',enabled:true,status:'ready',defaultModel:'team-model'}]},
  }) as Awaited<ReturnType<typeof api.agentManagement.get>>;
  vi.mocked(api.agentManagement.get).mockResolvedValueOnce(claudeAuth('oauth_token'))
    .mockResolvedValueOnce(claudeAuth('api_key'));
  mount(true, true);
  await openUsage();
  expect(await screen.findByText(/Claude Code 原生账号已登录/)).toBeVisible();
  expect(api.agentManagement.get).toHaveBeenCalledExactlyOnceWith('claude');
  expect(api.agentQuota.read).not.toHaveBeenCalled();
  await act(() => client.invalidateQueries({queryKey: ['agent-management', 'claude']}));
  await waitFor(() => expect(screen.getByRole('dialog',{name:'Usage'})).toHaveTextContent('team-model'));
  expect(screen.getByRole('dialog',{name:'Usage'})).toHaveTextContent('2.1.1');
  expect(screen.getByRole('dialog',{name:'Usage'})).not.toHaveTextContent('周额度');
});

it('opens the shared Provider dialog for Claude and loads only the selected usage report',async()=>{
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic', environments:[
    provider('anthropic',{kind:'native',can_control:true}),provider('claude-provider:team',{kind:'provider',can_control:true})]});
  render(<QueryClientProvider client={client}><AgentProviderStatuses isAdmin canReadAgents/></QueryClientProvider>);
  await openUsage();
  const dialog=within(screen.getByRole('dialog',{name:'Usage'}));
  const first=await dialog.findByRole('tab',{name:'anthropic'});
  expect(first).toHaveAttribute('aria-selected','true');
  expect(dialog.queryByLabelText('统计维度')).toBeNull();
  fireEvent.keyDown(first,{key:'ArrowRight'});
  expect(dialog.getByRole('tabpanel',{name:'claude-provider:team'})).toBeVisible();
  fireEvent.click(dialog.getByRole('button',{name:'分析'}));
  await waitFor(()=>expect(vi.mocked(fetchJSON).mock.calls.some(([path])=>path.includes('/upstreams/insights?scope=mine') && new URL(path,'http://fixture').searchParams.get('account')==='claude-provider:team')).toBe(true));
  expect(vi.mocked(fetchJSON).mock.calls.filter(([path])=>path.includes('/claude/') && path.includes('/insights')).every(([path])=>path.endsWith('dimension=day&limit=1'))).toBe(true);
});

it('shows only authorized Claude environments without reading native account settings',async()=>{
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic',environments:[
    provider('Team',{kind:'provider',can_control:true}),provider('Private',{kind:'provider',can_control:false})]});
  render(<QueryClientProvider client={client}><AgentProviderStatuses isAdmin canReadAgents/></QueryClientProvider>);
  await openUsage();
  expect(await screen.findByRole('tab',{name:'Team'})).toBeVisible();
  expect(screen.queryByText('Private')).toBeNull();
  expect(api.agentManagement.get).not.toHaveBeenCalled();
  expect(vi.mocked(fetchJSON).mock.calls.every(([path])=>path.startsWith('/claude/environments/Team/'))).toBe(true);
});

it('ignores cached lists and skips requests without agent or settings access', () => {
  client.setQueryData(['codex-environments'], {environments:[provider('cached')]});
  client.setQueryData(['claude-environments'], {environments:[provider('cached', {can_control:true})]});
  render(<QueryClientProvider client={client}><AgentProviderStatuses isAdmin /></QueryClientProvider>);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(api.codexEnvironments.list).not.toHaveBeenCalled();
  expect(api.claudeEnvironments.list).not.toHaveBeenCalled();
  expect(api.agentManagement.get).not.toHaveBeenCalled();
});

function claudeHeader(name: string, phone=false) {
  const session = {cli_type: 'claude', agent_account_label: name, agent_environment_id: 'claude-provider:' + name} as Session;
  return <QueryClientProvider client={client}><ActiveSessionAccountStatus session={session} phone={phone} /></QueryClientProvider>;
}

it('shows only the bound Claude wallet and drops the previous amount on switching or failed refresh', async () => {
  client.setQueryData(['auth-status'], {user:{role:'admin'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic', environments:
    ['team', 'other'].map(name => provider('claude-provider:' + name, {name, kind:'provider', auth_mode:'api', can_control:true}))});
  const checkedAt = '2026-11-09T00:00:00Z';
  vi.mocked(fetchJSON).mockResolvedValueOnce({status:'available', amount:8.1067, todayActualCost:1.25, checkedAt})
    .mockResolvedValueOnce({status:'available', amount:0, stale:true, checkedAt})
    .mockRejectedValueOnce(new Error('Forbidden'));
  const view = render(claudeHeader('team'));
  expect(await screen.findByText(reading('(余额 8.11)'))).toBeVisible();
  expect(view.container.querySelector('time')).toHaveAttribute('datetime', checkedAt);
  expect(view.container.querySelector('time')).toHaveTextContent(/^11-09 08:00:00$/);
  expect(vi.mocked(fetchJSON).mock.calls.map(([url]) => url)).toEqual(['/claude/environments/claude-provider%3Ateam/balance']);
  view.rerender(claudeHeader('other'));
  expect(screen.queryByText(/8.11/)).toBeNull();
  expect(await screen.findByText(reading('(余额 0.00 · 过期)'))).toBeVisible();
  await act(() => client.invalidateQueries({queryKey:['claude-balance']}));
  expect(await screen.findByText('(余额 暂不可用)')).toBeVisible();
  expect(screen.queryByText(/0.00/)).toBeNull();
});

it.each([['member', 'read'], ['admin', undefined]])('keeps cached Claude amounts private for %s with agent_api=%s', (role, level) => {
  client.setQueryData(['auth-status'], {user:{role}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:level}});
  client.setQueryData(['claude-balance','claude-provider:team'], {status:'available', amount:23});
  client.setQueryData(['claude-environments'], {environments:[provider('claude-provider:team',{kind:'provider',can_control:true})]});
  render(claudeHeader('team'));
  expect(screen.getByText('team')).toBeVisible();
  expect(screen.queryByText(/余额/)).toBeNull();
  expect(fetchJSON).not.toHaveBeenCalled();
});

it('refreshes the session wallet from the Claude dialog and hides it on permission loss', async () => {
  client.setQueryData(['auth-status'], {user:{role:'admin'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  const team = provider('claude-provider:team', {name:'Team',kind:'provider',auth_mode:'api',can_control:true});
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic', environments:[team]});
  vi.mocked(fetchJSON).mockResolvedValueOnce({status:'available', amount:15});
  const header = render(claudeHeader('team'));
  expect(await screen.findByText(reading('(余额 15.00)'))).toBeVisible();
  render(<QueryClientProvider client={client}><AgentProviderStatuses isAdmin canReadAgents /></QueryClientProvider>);
  await openUsage();
  const refresh = await screen.findByRole('button',{name:'刷新 Claude 状态'});
  await waitFor(() => expect(refresh).toBeEnabled());
  vi.mocked(fetchJSON).mockResolvedValueOnce({status:'available',amount:12});
  fireEvent.click(refresh);
  expect(await within(header.container).findByText(reading('(余额 12.00)'))).toBeVisible();
  expect(vi.mocked(fetchJSON).mock.calls.map(([url]) => url).filter(url => url.includes('/balance'))).toEqual([
    '/claude/environments/claude-provider%3Ateam/balance', '/claude/environments/claude-provider%3Ateam/balance?refresh=1',
  ]);
  act(() => { client.setQueryData(['rbac-me'], {permissions:{}}); });
  await waitFor(() => expect(header.container).toHaveTextContent(/^team$/));
});

it('labels a stale native API balance on desktop and phone until a fresh reading arrives',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('native',{kind:'native',auth_mode:'api'})]});
  vi.mocked(fetchJSON).mockResolvedValue({auth_mode:'api',status:'stale',amount:91.10,error:'unauthorized'});
  const session={cli_type:'codex',agent_environment_id:'native',agent_account_label:'API'} as Session;
  const header=(phone=false)=><QueryClientProvider client={client}><ActiveSessionAccountStatus session={session} phone={phone}/></QueryClientProvider>;
  const view=render(header());
  expect(await screen.findByText(reading('(余额 91.10 · 过期)'))).toBeVisible();
  view.rerender(header(true));
  expect(await screen.findByRole('button')).toHaveAccessibleName(/91.10 · 过期/);
  vi.mocked(fetchJSON).mockResolvedValue({auth_mode:'api',status:'available',amount:81.25});
  await act(()=>client.invalidateQueries());
  expect(await screen.findByRole('button')).toHaveAccessibleName(/81.25/);
  expect(screen.queryByText(/过期/)).toBeNull();
});

it('shows the remaining Grok allowance in the provider dialog and session header', async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments: [
    provider('provider:grok-2', {name:'Grok 2', kind:'provider', auth_mode:'grok', balance_group:'shared'}),
  ]});
  vi.mocked(api.codexEnvironments.grokAllowance).mockResolvedValue({allowance:{
    usedPercent:37, remainingPercent:63, resetsAt, checkedAt:'2026-12-24T00:00:00.000Z',
  }});
  client.setQueryData(['auth-status'], {user:{role:'admin'}});
  mount();
  await openUsage();
  expect(await screen.findByRole('tab', {name:'Grok'})).toBeVisible();
  expect(await screen.findByRole('columnheader', {name:'周额度剩余'})).toBeVisible();
  expect(screen.getAllByText(reading('63%')).length).toBeGreaterThan(0);
  expect(screen.queryByText('暂不可用')).toBeNull();

  const session = {cli_type:'codex', agent_account_label:'Grok 2', agent_environment_id:'provider:grok-2'} as Session;
  const header = render(<QueryClientProvider client={client}><ActiveSessionAccountStatus session={session} /></QueryClientProvider>);
  expect(await within(header.container).findByText(reading('(63%)'))).toBeVisible();
  expect(header.container.querySelector('time')).toHaveTextContent(/^12-24 08:00:00$/);
  expect(header.container.textContent).not.toContain('余额');
});

it.each([false,true])('distinguishes incomplete account data from zero usage for Freehand Grok (phone=%s)',async phone=>{
  const id='provider:grok-2';
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  client.setQueryData(['projects'],{agents:[{id:'freehand',launch_providers:[{id,api_key_id:'grok-2'}]}]});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    provider(id,{name:'Grok 2',kind:'provider',auth_mode:'grok',api_key_id:'grok-2',can_control:true}),
  ]});
  const reset=Date.now()+3600000;
  vi.mocked(api.codexEnvironments.grokAllowance).mockResolvedValue({allowance:{
    usedPercent:37,remainingPercent:63,resetsAt:reset/1000,checkedAt:new Date().toISOString(),
  }});
  vi.mocked(fetchJSON).mockResolvedValue({usage:{dimension:'project',initialized:true,partial:true,rows:[]}});
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={phone}
    session={{agent_id:'freehand',cli_type:'freehand',agent_environment_id:id,agent_account_label:'Grok 2'} as Session}/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:/63%.*查看本轮和今日项目排名和用户排名/}));
  const dialog=within(await screen.findByRole('dialog'));
  expect(await dialog.findByText(/本轮重置时间或用量尚未确认/)).toBeVisible();
  fireEvent.click(dialog.getByRole('button',{name:'今日'}));
  expect(await dialog.findByText('项目用量暂不可用')).toBeVisible();
  expect(dialog.queryByText('今天暂无项目用量')).toBeNull();
  const cycle={used_percent:37,remaining_percent:63,reset_at:new Date(reset).toISOString()};
  vi.mocked(fetchJSON).mockImplementation(async path=>({usage:{initialized:true,dimension:'project',cycle,
    rows:[{name:'Project',requests:25,tokens:{total_tokens:742278},actual_quota:path.includes('view=cycle')?37:1,
      usd_coverage:{total:25,covered:25},estimated_usd:path.includes('view=cycle')?74:0.559864}]}}));
  await act(()=>client.invalidateQueries({queryKey:['codex-insights']}));
  expect(await dialog.findByRole('row',{name:/Project/})).toHaveTextContent('742.28K');
  expect(await screen.findByRole('button',{name:/本轮每点额度预估 2.00/})).toBeVisible();
  expect(vi.mocked(fetchJSON).mock.calls.some(([url])=>url.includes('reset-credits'))).toBe(false);
  expect(dialog.queryByText('上游实扣')).toBeNull();
  expect(dialog.queryAllByText(/上游地址|倍率/)).toHaveLength(0);
});

it.each(['pi','deepseek','opencode','freehand'])('follows the actual subscription across %s launches and permission changes',async agent_id=>{
  client.setQueryData(['auth-status'], {user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  const id='opaque-launch';
  const agents=[{id:agent_id,launch_providers:[{id,api_key_id:'shared'}]}];
  client.setQueryData(['projects'],{agents});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    provider('unrelated',{name:'same',api_key_id:'different'}),
    provider('account:actual',{name:'same',api_key_id:'shared',subscription_plan:'pro'}),
  ]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(92));
  vi.mocked(fetchJSON).mockResolvedValue({usageCredits:{balance:'19724.88'}});
  const header=(binding:string,phone=false)=><QueryClientProvider client={client}>
    <ActiveSessionAccountStatus phone={phone} session={{agent_id,agent_environment_id:binding,agent_account_label:'same'} as Session}/>
  </QueryClientProvider>;
  const view=render(header(id));
  expect(await screen.findByText(reading('(92%)'))).toBeVisible();
  expect(await screen.findByText(reading('19724.88 Credits'))).toBeVisible();
  expect(screen.getByText('Pro')).toBeVisible();
  expect(view.container.querySelector('time')).toHaveAttribute('datetime',quota(92).quota.checkedAt);
  expect(api.codexEnvironments.quota).toHaveBeenCalledWith('account:actual');
  expect(api.codexEnvironments.quota).toHaveBeenCalledTimes(1);
  await act(async()=>{client.setQueryData(['agent-weekly-quota','codex','account:actual'],quota(90));});
  expect(await screen.findByText(reading('(90%)'))).toBeVisible();
  view.rerender(header(id,true));
  expect(await screen.findByRole('button')).toHaveAccessibleName(/90%/);
  view.rerender(header('other'));
  expect(view.container.textContent).toBe('same');
  view.rerender(header(id));
  await act(async()=>{client.setQueryData(['rbac-me'],{permissions:{}});});
  await waitFor(()=>expect(view.container.textContent).toBe('same'));
});

function codexHeader(id: string, phone=false) {
  const session = {cli_type:'codex', agent_environment_id:id, agent_account_label:id} as Session;
  return <QueryClientProvider client={client}><ActiveSessionAccountStatus session={session} phone={phone} /></QueryClientProvider>;
}

it('shows the cycle USD per point beside the phone quota only while authorized and current', async () => {
  client.setQueryData(['auth-status'], {user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  const resetsAt = Math.floor(Date.now()/1000)+86400;
  const weekly = {...quota(96).quota, resetsAt};
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue({quota:weekly});
  const cycle = {reset_at:new Date(resetsAt*1000).toISOString(),used_percent:4};
  vi.mocked(fetchJSON).mockResolvedValue({usage:{cycle,rows:[{estimated_usd:90.24,actual_quota:4}]}});
  render(codexHeader('a',true));
  const button = await screen.findByRole('button', {name:/96%.*本轮每点额度预估 22\.56/});
  expect(button.textContent).toBe('96% (22.56)');
  expect(vi.mocked(fetchJSON).mock.calls.map(([url])=>url)).toEqual(['/codex/environments/a/insights?view=cycle&limit=1']);
  const key = ['agent-weekly-quota','codex','a'];
  await act(async()=>{client.setQueryData(key,{quota:{...weekly,stale:true}});});
  await waitFor(()=>expect(button.textContent).toBe('96%'));
  await act(async()=>{client.setQueryData(key,{quota:weekly});});
  expect(await screen.findByText('22.56')).toBeVisible();
  expect(button).toHaveTextContent('96% (22.56)');
  await act(async()=>{client.setQueryData(['auth-status'],{user:{id:'member',role:'member'}});});
  expect(await screen.findByText(reading('96%'))).toBeVisible();
  expect(screen.getByRole('button')).not.toHaveAccessibleName(/本轮每点额度/);
  expect(fetchJSON).toHaveBeenCalledTimes(1);
  vi.mocked(fetchJSON).mockReset();
});

it('shows USD per point from the matching Codex cycle only and clears it on reset, switch or permission loss', async () => {
  client.setQueryData(['auth-status'], {user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('account:a'),provider('b')]});
  const resetsAt = Math.floor(Date.now()/1000)+86400;
  const weekly = {...quota(96).quota, resetsAt, planType:'pro'};
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue({quota:weekly});
  const cycle = {reset_at:new Date(resetsAt*1000).toISOString(),used_percent:4,remaining_percent:96};
  // The first project accounts for half of the cycle's USD 90.24 and four points.
  const report = {cycle,rows:[{estimated_usd:45.12,actual_quota:2}],total_rows:2,next_offset:1};
  const path = '/codex/environments/account%3Aa/insights?view=cycle&limit=1';
  vi.mocked(fetchJSON).mockImplementation(async url => url===path ? {usage:report} : {});
  const view = render(codexHeader('account:a'));
  expect((await screen.findByText('22.56')).parentElement?.parentElement).toHaveTextContent('(96% | 22.56)');
  expect(screen.getByTitle(/本轮每点额度.*22.56/)).toHaveTextContent('22.56');
  expect(vi.mocked(fetchJSON).mock.calls.filter(([url])=>url.includes('insights'))).toHaveLength(1);
  const refresh = () => act(async () => {await client.invalidateQueries({queryKey:['codex-insights']});});
  for (const invalid of [
    {...report,cycle:{...cycle,stale:true}}, {...report,cycle:{...cycle,used_percent:0}},
    {...report,rows:[{estimated_usd:45.12,actual_quota:0}]},
    {...report,cycle:{...cycle,reset_at:new Date((resetsAt-604800)*1000).toISOString()}},
    {...report,rows:[{estimated_usd:null,actual_quota:null}]}, {...report,rows:[]},
  ]) {
    vi.mocked(fetchJSON).mockResolvedValueOnce({usage:invalid});
    await refresh();
    expect(await screen.findByText(reading('(96%)'))).toBeVisible();
  }
  await refresh();
  expect((await screen.findByText('22.56')).parentElement?.parentElement).toHaveTextContent('(96% | 22.56)');
  await act(async () => {client.setQueryData(['agent-weekly-quota','codex','account:a'],
    {quota:{...weekly,resetsAt:resetsAt+604800}});});
  expect(await screen.findByText(reading('(96%)'))).toBeVisible();
  await act(async () => {client.setQueryData(['agent-weekly-quota','codex','account:a'],{quota:weekly});});
  expect((await screen.findByText('22.56')).parentElement?.parentElement).toHaveTextContent('(96% | 22.56)');
  view.rerender(codexHeader('b'));
  expect(screen.queryByText(/22.56/)).toBeNull();
  view.rerender(codexHeader('account:a'));
  expect((await screen.findByText('22.56')).parentElement?.parentElement).toHaveTextContent('(96% | 22.56)');
  await act(async () => {client.setQueryData(['rbac-me'],{permissions:{}});});
  expect(await screen.findByText(reading('(96%)'))).toBeVisible();
  await act(async () => {
    client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
    client.setQueryData(['codex-environments'],{environments:[provider('account:a',{kind:'provider',auth_mode:'gemini'})]});
  });
  expect(await screen.findByText('(订阅)')).toBeVisible();
  expect(screen.queryByTitle(/本轮每点额度/)).toBeNull();
  vi.mocked(fetchJSON).mockReset();
});

it('shows only positive Credits for the bound subscription and clears them on switch or permission loss', async () => {
  client.setQueryData(['auth-status'], {user:{role:'admin'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('account:a'),provider('b')]});
  const checkedAt = '2026-12-26T10:31:07.123Z';
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue({quota:{...quota(0).quota, checkedAt}});
  vi.mocked(fetchJSON).mockResolvedValueOnce({usageCredits:{balance:'58599.943133'}})
    .mockResolvedValueOnce({usageCredits:{balance:'0'}});
  const view = render(codexHeader('account:a'));
  const credits=await screen.findByText(reading('58599.94 Credits'));
  expect(credits.style.color).toBe('');
  expect(within(credits).getByText('58599.94').style.color).toContain('--usage-low');
  const time = screen.getByText('12-26 18:31:07');
  expect(time).toHaveAttribute('datetime', checkedAt);
  expect(time).toHaveAttribute('title', '额度采集完成时间 · 2026-12-26 18:31:07');
  expect(screen.getByText(reading('(0%)'))).toBeVisible();
  expect(vi.mocked(fetchJSON).mock.calls.map(([url]) => url)).toEqual(['/codex/environments/account%3Aa/reset-credits']);
  view.rerender(codexHeader('b'));
  expect(screen.queryByText(/Credits/)).toBeNull();
  const key = ['codex-reset-credits','b'];
  await waitFor(() => expect(client.getQueryData(key)).toEqual({usageCredits:{balance:'0'}}));
  for (const usageCredits of [{balance:'0.00'},null,{balance:null},{balance:'bad'},{balance:null,unlimited:true}]) {
    await act(async () => { client.setQueryData(key, {usageCredits}); });
    expect(screen.queryByText(/Credits/)).toBeNull();
  }
  act(() => { client.setQueryData(key, {usageCredits:{balance:'0.001'}}); });
  expect(await screen.findByText(reading('<0.01 Credits'))).toBeVisible();
  act(() => { client.setQueryData(key, {usageCredits:{balance:'23'}, stale:true}); });
  await waitFor(() => expect(screen.queryByText(/Credits/)).toBeNull());
  act(() => { client.setQueryData(key, {usageCredits:{balance:'23'}}); });
  expect(await screen.findByText(reading('23.00 Credits'))).toBeVisible();
  vi.mocked(fetchJSON).mockRejectedValueOnce(new Error('Forbidden'));
  await act(() => client.invalidateQueries({queryKey:key}));
  await waitFor(() => expect(screen.queryByText(/Credits/)).toBeNull());
  act(() => { client.setQueryData(key, {usageCredits:{balance:'15'}}); });
  expect(await screen.findByText(reading('15.00 Credits'))).toBeVisible();
  act(() => { client.setQueryData(['rbac-me'], {permissions:{}}); });
  await waitFor(() => expect(screen.queryByText(/Credits/)).toBeNull());
  expect(screen.getByText(reading('(0%)'))).toBeVisible();
});

it('keeps subscription Credits private even with cached account details for members', async () => {
  client.setQueryData(['auth-status'], {user:{role:'member'}});
  client.setQueryData(['rbac-me'], {permissions:{agent_api:'read'}});
  client.setQueryData(['codex-reset-credits','a'], {usageCredits:{balance:'123'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(92));
  render(codexHeader('a'));
  expect(await screen.findByText(reading('(92%)'))).toBeVisible();
  expect(screen.queryByText(reading(/123|Credits/))).toBeNull();
  expect(fetchJSON).not.toHaveBeenCalled();
});

it('opens the phone project ranking from a zero balance and removes it on permission loss',async()=>{
  client.setQueryData(['auth-status'],{user:{role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic',environments:[
    provider('claude-provider:team',{name:'team',kind:'provider',auth_mode:'api',can_control:true}),
  ]});
  vi.mocked(fetchJSON).mockResolvedValueOnce({status:'available',amount:0});
  const ui=(name:string)=>claudeHeader(name,true);
  const view=render(ui('team'));
  const host=view.container;
  await waitFor(()=>expect(host).toHaveTextContent('0.00'));
  expect(host).toHaveTextContent('team');
  expect(within(host).getByRole('button', {name:/team.*0\.00/})).toBeVisible();
  expect(host.querySelector('select,time')).toBeNull();
  vi.mocked(fetchJSON).mockResolvedValueOnce({usage:{groups:[{
    label:'文档',metrics:{tokens:{total_tokens:230},api_cost:{amount:1.25,coverage:{covered:1,total:1}}},
  }]}});
  fireEvent.click(within(host).getByRole('button',{name:/查看今日项目排名/}));
  expect(await screen.findByText('文档')).toBeVisible();
  expect(screen.getByRole('row',{name:/文档/})).toHaveTextContent('1.25');
  vi.mocked(fetchJSON).mockImplementationOnce(async path=>{
    const date=new URL(path,'http://localhost').searchParams.get('from');
    const metrics={tokens:{total_tokens:230},api_cost:{amount:1.25,coverage:{covered:8,total:8}}};
    return {usage:{rows:[{date,hour:date+'T07:00:00+08:00',cwd:'/old',project_name:'早间',
      ...metrics,models:[{model:'demo',...metrics}]},{date,hour:date+'T08:00:00+08:00',cwd:'/docs',project_name:'文档',
      ...metrics,models:[{model:'demo',...metrics}]}],api_pricing:{currency:'CNY'},timezone:'Asia/Shanghai'}};
  });
  fireEvent.click(screen.getByRole('button',{name:'每小时'}));
  expect(await screen.findByRole('button',{name:/调用次数/})).toHaveTextContent('8');
  expect(screen.getAllByRole('cell',{name:'8'})).toHaveLength(1);
  expect(screen.queryByText('早间')).toBeNull();
  const plot=screen.getByRole('slider');
  fireEvent.keyDown(plot,{key:'ArrowLeft'});
  expect(screen.getByText('早间')).toBeVisible();
  expect(screen.queryByText('文档')).toBeNull();
  fireEvent.keyDown(plot,{key:'Enter'});
  expect(screen.getByText('选区项目明细')).toBeVisible();
  act(()=>{client.setQueryData(['rbac-me'],{permissions:{}})});
  await waitFor(()=>expect(host).not.toHaveTextContent('0.00'));
  expect(screen.queryByRole('dialog')).toBeNull();
  view.rerender(ui('other'));
  expect(host).toBeEmptyDOMElement();
  view.unmount();
  expect(host).toBeEmptyDOMElement();
});

it('opens the full cycle on the desktop, keeps today separate and drops the report after switching accounts',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a'),provider('b')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(54));
  const at=(days:number)=>new Date(Date.now()+days*86400000).toISOString();
  const cycle={start_at:at(-2),reset_at:at(5),checked_at:at(0),quota_checked_at:at(0),used_percent:46,remaining_percent:54};
  vi.mocked(fetchJSON).mockImplementation(async path=>{
    if(path.endsWith('/reset-credits'))return {};
    if(path.includes('view=periods'))return {usage:{view:'periods',rows:[]}};
    if(path.includes('view=cycle'))return {usage:{dimension:'project',cycle,rows:[{name:'上个自然日',requests:23,
      actual_quota:1.23,estimated_usd:0.99,usd_breakdown:{input:0.4,cache:0.1,output:0.49,reasoning:null},usd_coverage:{covered:23,total:23},
      tokens:{input_tokens:12345,cached_input_tokens:100,output_tokens:22,total_tokens:12367}}]}};
    return {usage:{dimension:'project',rows:[]}};
  });
  const view=render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/查看本轮和今日/}));
  expect(await screen.findByText('上个自然日')).toBeVisible();
  expect(screen.getByTitle('12,345 Token')).toHaveTextContent('12.35K');
  const row=screen.getByText('上个自然日').closest('tr')!;
  expect(row).toHaveTextContent('0.81%');
  expect(row).toHaveTextContent('12.35K (0.50)');
  expect(row).not.toHaveTextContent('100 (0.10)');
  expect(row).toHaveTextContent('22 (0.49)');
  expect(row).toHaveTextContent('12.37K (0.99)');
  expect(screen.getByText('已用')).toHaveTextContent('已用 46%');
  expect(screen.getByText('46').style.color).toContain('color-mix');
  expect(within(screen.getByText('剩余')).getByText('54').style.color).toContain('--usage-low');
  expect(screen.getByText('Token',{selector:'span[title]'}).querySelector<HTMLElement>('b [data-metric-value]')?.style.color).toContain('--usage-low');
  expect(screen.getByText('分摊差额')).toHaveTextContent('分摊差额 44.77%');
  fireEvent.click(screen.getByRole('button',{name:'今日'}));
  expect(await screen.findByText('今天暂无项目用量')).toBeVisible();
  expect(screen.queryByRole('group',{name:'今日时段'})).toBeNull();
  expect(screen.getByText(/等待今日采集/)).toBeVisible();
  expect(screen.queryByText('上个自然日')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'每小时'}));
  expect(await screen.findByText('今日暂无每小时用量')).toBeVisible();
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'本轮'}));
  expect(await screen.findByText('上个自然日')).toBeVisible();
  view.rerender(codexHeader('b'));
  expect(screen.queryByRole('dialog')).toBeNull();
  vi.mocked(fetchJSON).mockReset();
});

it('shows the scan cutoff on today, hides matching quota totals and ignores vertical, cancelled and multi-touch gestures',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(52));
  const at=(days:number)=>new Date(Date.now()+days*86400000).toISOString();
  const cycle={start_at:at(-2),reset_at:at(5),checked_at:at(0),quota_checked_at:at(0),used_percent:48,remaining_percent:52};
  const row={name:'项目',requests:23,actual_quota:48.00000000001,estimated_usd:0.99,
    usd_coverage:{covered:23,total:23},tokens:{input_tokens:33976550000,cached_input_tokens:20000000000,output_tokens:23450000,total_tokens:34000000000}};
  vi.mocked(fetchJSON).mockImplementation(async path=>{
    if(path.endsWith('/reset-credits'))return {};
    if(path.includes('dimension=user')){
      const weekly=path.includes('view=cycle');
      return {usage:{dimension:'user',cycle:weekly?cycle:null,observed:weekly?undefined:0.43,
        quota_segments:weekly?undefined:[{start:'00:00',end:'00:02',quota:null},{start:'00:02',end:'00:03',quota:0.43}],
        rows:[{...row,name:weekly?'本轮用户':'今日用户',actual_quota:weekly?48:0.43}]}};
    }
    if(path.includes('view=cycle'))return {usage:{cycle,dimension:'project',partial:true,rows:[{...row,children:[
      {...row,name:'成员甲',directory_requests:3}]}]}};
    const date=new URL(path,'https://example.test').searchParams.get('from');
    return {usage:{dimension:'project',checked_at:date+'T00:03:45+08:00',timezone:'Asia/Taipei',
      quota_segments:[{start:'00:00',end:'00:02',quota:0.2},{start:'00:02',end:'00:03',quota:0.23}],
      rows:[{...row,actual_quota:0.43,name:'今日项目'}]}};
  });
  render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/查看本轮和今日/}));
  const dialog=await screen.findByRole('dialog',{name:'账号项目排名（1）'});
  const quotaHeader=within(dialog).getByRole('columnheader',{name:'耗用额度'});
  expect(quotaHeader).toHaveAttribute('aria-sort','descending');
  expect(quotaHeader.querySelector('svg')).toBeVisible();
  const header=within(dialog).getByRole('heading',{name:'a'}).closest('header')!;
  const total=within(dialog).getByText('Token',{selector:'span[title]'});
  expect(total).toHaveAttribute('title','34,000,000,000');
  expect(total).toHaveTextContent('34B Token');
  expect(total.querySelector<HTMLElement>('b [data-metric-value]')?.style.color).toContain('--usage-high');
  expect(within(dialog).getByText('次请求').querySelector('b')).toHaveTextContent('23');
  expect(within(header).getByText('48').style.color).toContain('color-mix');
  expect(within(header).getByText('52').style.color).toContain('--usage-low');
  const first=within(dialog).getByRole('rowheader',{name:'项目'}).closest('tr')!;
  expect(within(first).getByTitle('34,000,000,000 Token')).toHaveTextContent('34B (0.99)');
  expect(within(first).getByTitle('23,450,000 Token')).toHaveTextContent('23.45M');
  expect(within(header).getByRole('group',{name:'统计范围'})).toBeVisible();
  expect(within(header).getByRole('group',{name:'排名维度'})).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button',{name:'展开 项目'}));
  expect(within(dialog).queryByRole('button',{name:'展开 成员甲'})).toBeNull();
  expect(within(dialog).queryByRole('columnheader',{name:'排名'})).toBeNull();
  expect(within(dialog).getByRole('rowheader',{name:'项目'})).toHaveTextContent('1 用户');
  expect(within(dialog).getByRole('rowheader',{name:'成员甲'})).toHaveTextContent(/^成员甲$/);
  expect(within(dialog).getByTitle(/3 笔按工作目录归属/)).toHaveTextContent('成员甲');
  fireEvent.click(within(dialog).getByRole('button',{name:'收起 项目'}));
  expect(header).toHaveTextContent('已用 48%');
  expect(header).toHaveTextContent('剩余 52%');
  expect(header).toHaveTextContent(/重置 .*至/);
  expect(dialog).not.toHaveTextContent('账号项目排名');
  expect(dialog).not.toHaveTextContent(/已分摊|分摊差额|耗用额度按/);
  expect(dialog).not.toHaveTextContent('部分待确认');
  fireEvent.click(within(dialog).getByRole('button',{name:/统计说明/}));
  expect(dialog).toHaveTextContent('按耗用额度从高到低排名。');
  expect(dialog).toHaveTextContent('本轮账号耗用 × 项目预估金额 ÷ 同期账号预估总额');
  const point=(clientX:number,clientY=120)=>({identifier:1,clientX,clientY});
  const start=()=>fireEvent.touchStart(dialog,{touches:[point(170)]});
  const end=(x:number,y?:number)=>fireEvent.touchEnd(dialog,{touches:[],changedTouches:[point(x,y)]});
  start();end(100,200);
  start();end(152);
  start();fireEvent.touchCancel(dialog);end(65);
  start();fireEvent.touchStart(dialog,{touches:[point(170),point(200)]});end(60);
  start();fireEvent.touchMove(dialog,{touches:[point(168,160)]});end(50);
  expect(within(dialog).getByRole('button',{name:'本轮'})).toHaveAttribute('aria-pressed','true');
  start();end(55);
  expect(await screen.findByText('今日项目')).toBeVisible();
  expect(dialog).toHaveTextContent(/\d{2}-\d{2} 00:00 至 00:03/);
  expect(header).toHaveTextContent('重置前 00:00–00:02 0.20%');
  expect(header).toHaveTextContent('重置后 00:02–00:03 0.23%');
  for(const share of ['0.20%','0.23%','0.43%']){
    expect(within(header).getByText(share.slice(0,-1)).style.color).toContain('color-mix');
  }
  expect(dialog).toHaveTextContent('23 次请求');
  expect(dialog).toHaveTextContent('今日耗用 0.43%');
  expect(dialog).not.toHaveTextContent(/分摊差额|部分待确认/);
  start();end(270);
  expect(await screen.findByRole('rowheader',{name:'项目'})).toBeVisible();
  expect(header).not.toHaveTextContent('重置前');
  expect(within(dialog).getByRole('button',{name:'本轮'})).toHaveAttribute('aria-pressed','true');
  // Both reports are cached now. Switch without a loading state between them.
  for(const period of ['今日','本轮','今日','本轮','今日']){
    fireEvent.click(within(dialog).getByRole('button',{name:period}));
    expect(within(dialog).getAllByRole('button',{name:'统计说明'})).toHaveLength(1);
    expect(within(dialog).getByRole('button',{name:'统计说明'})).toHaveAttribute('aria-expanded','false');
    expect(within(dialog).getAllByRole('table')).toHaveLength(1);
    expect(within(dialog).getByRole('rowheader')).toHaveTextContent(period==='今日'?'今日项目':'项目');
    expect(within(dialog).queryAllByText(/今日耗用/)).toHaveLength(period==='今日'?1:0);
  }
  fireEvent.click(within(dialog).getByRole('button',{name:'用户'}));
  expect(await screen.findByRole('rowheader',{name:'今日用户'})).toBeVisible();
  expect(dialog).toHaveAccessibleName('账号用户排名（1）');
  expect(header).toHaveTextContent('重置前 00:00–00:02 —');
  expect(within(header).getByText('—').style.color).toBe('');
  expect(header).not.toHaveTextContent('待确认');
  expect(dialog).toHaveTextContent('今日耗用 0.43%');
  fireEvent.click(within(dialog).getByRole('button',{name:'统计说明'}));
  expect(dialog).toHaveTextContent('今日账号耗用 × 用户预估金额 ÷ 同期账号预估总额');
  start();end(270);
  expect(await screen.findByRole('rowheader',{name:'本轮用户'})).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button',{name:'项目'}));
  expect(within(dialog).getByRole('rowheader')).toHaveTextContent('项目');
  expect(within(dialog).getAllByRole('button',{name:'统计说明'})).toHaveLength(1);
  expect(within(dialog).queryByRole('button',{name:'模型'})).toBeNull();
  vi.mocked(fetchJSON).mockReset();
});

it('colors account ranking numbers by magnitude, including costs, zero and expanded rows',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(90));
  const row=(name:string,n:number)=>({name,requests:n*100,actual_quota:n*6,estimated_usd:n*10,
    usd_coverage:{covered:n*100,total:n*100},usd_breakdown:{input:n,cache:5*n,output:4*n,reasoning:null},
    tokens:{input_tokens:n*10_000_000,cached_input_tokens:n*n*1_000_000,output_tokens:n*50_000,total_tokens:n*10_050_000}});
  const small=row('小',1);
  const cycle={start_at:new Date().toISOString(),reset_at:new Date(Date.now()+86400000).toISOString(),
    checked_at:new Date().toISOString(),used_percent:10,remaining_percent:90};
  vi.mocked(fetchJSON).mockImplementation(async path=>path.includes('view=cycle')?{usage:{cycle,dimension:'project',
    rows:[{...row('大',10),children:[{...small,name:'子项'}]},row('中',3),small,
      {...row('零',0),estimated_usd:null,actual_quota:null}]}}:{});
  render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/查看本轮和今日/}));
  const dialog=await screen.findByRole('dialog',{name:'账号项目排名（4）'});
  const entry=(name:string)=>within(dialog).getByRole('rowheader',{name}).closest('tr')!;
  const colors=(name:string)=>Array.from(entry(name).querySelectorAll<HTMLElement>(
    'td [data-metric-value]'),el=>el.style.color);
  const low=colors('小'),middle=colors('中'),high=colors('大');
  expect(low).toHaveLength(10);
  for(const [i,color] of low.entries()){
    expect(color).toContain('color-mix');
    expect(high[i]).toContain('color-mix');
    expect(new Set([color,middle[i],high[i]]).size).toBe(3);
  }
  expect(entry('零').querySelector<HTMLElement>('td:nth-child(3) [data-metric-value]')?.style.color).toContain('--usage-low');
  expect(entry('零').querySelector<HTMLElement>('td:last-child')?.style.color).toBe('');
  expect(within(entry('零')).getByText('(—)').style.color).toBe('');
  fireEvent.click(within(dialog).getByRole('button',{name:'展开 大'}));
  expect(colors('子项')).toEqual(low);
  vi.mocked(fetchJSON).mockReset();
});

it('switches between reset periods and the daily total without stacking rows or losing the dimension',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(52));
  const row=(name:string,requests:number,actual_quota:number|null)=>({name,requests,actual_quota,estimated_usd:requests,
    usd_coverage:{covered:requests,total:requests},tokens:{total_tokens:100*requests}});
  vi.mocked(fetchJSON).mockImplementation(async path=>{
    if(path.endsWith('/reset-credits'))return {};
    if(path.includes('view=cycle'))return {usage:{dimension:'project',cycle:null,rows:[]}};
    const dimension=path.includes('dimension=user')?'user':'project';
    const name=dimension==='user'?'甲':'共享项目';
    return {usage:{dimension,rows:[{...row(name,11,19),accelerated_requests:2}],observed:19,quota_segments:[
      {start:'00:00',end:'08:11',quota:19,rows:[{...row(name,9,19),last_active_ms:Date.parse('2026-12-28T08:09:25+08:00'),children:[row('前段明细',9,19)]}]},
      {start:'08:11',end:'08:23',quota:0,rows:[{...row(name,2,0),accelerated_requests:2,last_active_ms:Date.parse('2026-12-28T08:22:01+08:00'),
        children:[{...row('后段明细',2,0),accelerated_requests:2,last_active_ms:Date.parse('2026-12-28T08:21:00+08:00')}]}]}
    ]}};
  });
  render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/查看本轮和今日/}));
  fireEvent.click(await screen.findByRole('button',{name:'今日'}));
  const dialog=screen.getByRole('dialog');
  const periods=await within(dialog).findByRole('group',{name:'今日时段'});
  expect(within(periods).getAllByRole('button').map(b=>b.textContent)).toEqual(['重置前','重置后','总计']);
  const pick=(name:string)=>fireEvent.click(within(dialog).getByRole('button',{name}));
  const check=(name:string,count:number,quota:string)=>{
    expect(within(dialog).getByRole('button',{name,pressed:true})).toBeVisible();
    expect(within(dialog).getByRole('table')).toHaveTextContent(quota);
    expect(within(dialog).getAllByRole('rowheader')).toHaveLength(1);
    expect(dialog).toHaveTextContent(count+' 次请求');
    expect(within(dialog).getByRole('columnheader',{name:'调用次数'})).toBeVisible();
    expect(within(dialog).getByRole('cell',{name:String(count)})).toBeVisible();
    expect(within(dialog).getByText('Token',{selector:'span[title]'})).toHaveAttribute('title',(count*100).toLocaleString('en-US'));
    expect(dialog).toHaveTextContent('预估 '+count+'.00');
  };
  check('总计',11,'19.00%');
  expect(within(dialog).getByText(reading('加速 18.2%'))).toHaveAttribute('title','加速请求 2 / 11');
  expect(dialog.querySelector('td.ranking-activity')).toHaveTextContent('—');
  const calls=vi.mocked(fetchJSON).mock.calls.length;
  pick('重置前');
  check('重置前',9,'19.00%');
  expect(within(dialog).queryByText(/加速/)).toBeNull();
  expect(within(dialog).getByRole('columnheader',{name:'活跃时间'})).toBeVisible();
  expect(within(dialog).getByRole('cell',{name:'08:09'})).toBeVisible();
  expect(dialog).toHaveTextContent('00:00 至 08:11');
  pick('展开 共享项目');
  expect(within(dialog).getByText('前段明细')).toBeVisible();
  pick('重置后');
  check('重置后',2,'0.00%');
  expect(dialog).toHaveTextContent('08:11 至 08:23');
  expect(within(dialog).getByRole('cell',{name:'08:22'})).toBeVisible();
  expect(dialog).toHaveTextContent('本段耗用 0.00%');
  pick('展开 共享项目');
  expect(within(dialog).getByText('后段明细')).toBeVisible();
  expect(within(dialog).getByText('加速')).toHaveAttribute('title','加速请求 2 / 2');
  expect(within(dialog).queryByText('前段明细')).toBeNull();
  expect(vi.mocked(fetchJSON).mock.calls).toHaveLength(calls);
  pick('用户');
  expect(await within(dialog).findByRole('rowheader',{name:'甲'})).toBeVisible();
  check('重置后',2,'0.00%');
  expect(within(dialog).getByRole('cell',{name:'08:22'})).toBeVisible();
  expect(within(dialog).queryByText('加速')).toBeNull();
  pick('展开 甲');
  expect(within(dialog).getByText('加速')).toBeVisible();
  expect(within(dialog).getByRole('cell',{name:'08:21'})).toBeVisible();
  pick('总计');
  check('总计',11,'19.00%');
  pick('本轮');
  expect(within(dialog).queryByRole('group',{name:'今日时段'})).toBeNull();
  vi.mocked(fetchJSON).mockReset();
});

it('does not present an unavailable cycle as zero and retries without switching to today',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(80));
  vi.mocked(fetchJSON).mockResolvedValueOnce({}).mockResolvedValueOnce({usage:{dimension:'project',cycle:null,rows:[]}})
    .mockRejectedValueOnce(new Error('offline'));
  render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/查看本轮和今日/}));
  expect(await screen.findByText(/本轮重置时间或用量尚未确认/)).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'重试'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('无法读取项目用量');
  expect(fetchJSON).toHaveBeenLastCalledWith('/codex/environments/a/insights?view=cycle&dimension=project',expect.anything());
});

it('loads only today’s hourly snapshot on demand and keeps zero, missing and unpriced hours distinct',async()=>{
  client.setQueryData(['auth-status'],{user:{id:'admin',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(90));
  const hourly:URLSearchParams[]=[],details:URLSearchParams[]=[];
  vi.mocked(fetchJSON).mockImplementation(async path=>{
    const params=new URL(path,'https://example.test').searchParams;
    if(params.get('view')!=='periods'){
      const dimension=params.get('dimension');
      if(hourly.length<2)return {usage:{dimension,rows:[]}};
      details.push(params);
      const picked=params.has('start_ms');
      const values={requests:picked?2:106,estimated_usd:picked?0:104,actual_quota:picked?0:0.4,
        tokens:{total_tokens:picked?2000:106000,input_tokens:100,cached_input_tokens:picked?0:80},usd_coverage:{covered:2,total:2}};
      const [name,child]=dimension==='user'?['测试用户','示例项目']:['示例项目','测试用户'];
      return {usage:{dimension,rows:[{...values,name:picked?name:'全天记录',children:[{...values,name:child}]}]}};
    }
    hourly.push(params);
    if(hourly.length===1)throw Error('Unavailable');
    const date=params.get('from');
    const row=(hour:string|null,cost:number|null,total:number)=>({date,hour:hour&&date+'T'+hour+':00:00+08:00',
      project_count:1,estimated_usd:cost,usd_coverage:{covered:cost==null?0:total,total},
      actual_quota:cost==null?null:cost/10,tokens:{total_tokens:total*1000}});
    return {usage:{view:'periods',timezone:'Asia/Shanghai',checked_at:date+'T04:17:10+08:00',
      rows:[row('04',null,3),row('02',0,2),row('00',4,1),row(null,100,100)]}};
  });
  render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/查看本轮和今日/}));
  const dialog=within(screen.getByRole('dialog'));
  const periods=within(dialog.getByRole('group',{name:'统计范围'}));
  const chart=periods.getByRole('button',{name:'每小时'});
  expect(chart).toHaveAttribute('aria-pressed','false');
  expect(hourly).toHaveLength(0);
  fireEvent.click(chart);
  expect(chart).toHaveAttribute('aria-pressed','true');
  expect(periods.getByRole('button',{name:'本轮'})).toHaveAttribute('aria-pressed','false');
  expect(await dialog.findByRole('alert')).toHaveTextContent('无法读取每小时用量');
  fireEvent.click(dialog.getByRole('button',{name:'重试'}));
  const plot=await dialog.findByRole('slider');
  expect(hourly).toHaveLength(2);
  expect(hourly[1].get('granularity')).toBe('hour');
  expect(hourly[1].get('from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(hourly[1].get('from')).toBe(hourly[1].get('to'));
  expect(hourly[1].has('dimension')).toBe(false);
  expect(dialog.getByText(/04:00 至 04:17/)).toBeVisible();
  expect(plot).toHaveAttribute('aria-valuetext',expect.stringContaining('04:00 · 未计价'));
  expect(plot.querySelectorAll('[data-zero=true]')).toHaveLength(1);
  expect(dialog.getByText(reading(/均值 2.00 · 2 小时/))).toBeVisible();
  expect(dialog.getByRole('button',{name:/调用次数/})).toHaveTextContent('3');
  expect(dialog.getByTitle('3,000 Token')).toBeVisible();
  expect(await dialog.findByRole('rowheader',{name:'示例项目'})).toBeVisible();
  expect(details.at(-1)?.get('start_ms')).toBe(String(Date.parse(hourly[1].get('from')+'T04:00:00+08:00')));
  fireEvent.click(dialog.getByRole('button',{name:/调用次数/}));
  const calls=dialog.getByRole('slider');
  expect(calls).toHaveAttribute('aria-valuetext',expect.stringContaining('04:00 · 3'));
  fireEvent.keyDown(calls,{key:'ArrowLeft'});
  expect(calls).toHaveAttribute('aria-valuetext',expect.stringContaining('03:00 · 无记录'));
  expect(dialog.getByRole('button',{name:/调用次数/})).toHaveTextContent('—');
  expect(dialog.queryByRole('rowheader')).toBeNull();
  fireEvent.keyDown(calls,{key:'ArrowLeft'});
  fireEvent.keyDown(calls,{key:'Enter'});
  const project=await dialog.findByRole('rowheader',{name:'示例项目'});
  expect(details.at(-1)?.get('start_ms')).toBe(String(Date.parse(hourly[1].get('from')+'T02:00:00+08:00')));
  expect(details.at(-1)?.get('end_ms')).toBe(details.at(-1)?.get('start_ms'));
  expect(project.closest('tr')).toHaveTextContent('0.00%');
  expect(dialog.getByText(/02:00 至 02:59/)).toBeVisible();
  expect(dialog.getByRole('button',{name:/调用次数/})).toHaveTextContent('2');
  expect(dialog.getByRole('button',{name:/预估金额/})).toHaveTextContent('0.00');
  fireEvent.click(within(project).getByRole('button'));
  expect(dialog.getByRole('rowheader',{name:'测试用户'})).toBeVisible();
  fireEvent.click(dialog.getByRole('button',{name:'用户'}));
  const user=await dialog.findByRole('rowheader',{name:'测试用户'});
  expect(details.at(-1)?.get('dimension')).toBe('user');
  expect(details.at(-1)?.get('start_ms')).toBe(details.at(-2)?.get('start_ms'));
  fireEvent.click(within(user).getByRole('button'));
  expect(dialog.getByRole('rowheader',{name:'示例项目'})).toBeVisible();
  expect(dialog.getAllByRole('table')).toHaveLength(1);
  fireEvent.click(dialog.getByRole('button',{name:'清除选区'}));
  expect(await dialog.findByRole('rowheader',{name:'测试用户'})).toBeVisible();
  expect(dialog.getByText(/04:00 至 04:17/)).toBeVisible();
  expect(details.at(-1)?.get('start_ms')).toBe(String(Date.parse(hourly[1].get('from')+'T04:00:00+08:00')));
  fireEvent.click(dialog.getByRole('button',{name:'本轮'}));
  expect(dialog.queryByRole('slider')).toBeNull();
  vi.mocked(fetchJSON).mockReset();
});

it.each([true,false])('reopens the authorized wallet after a historical binding was merged (phone=%s)',async phone=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  client.setQueryData(['projects'],{agents:[{id:'freehand',launch_providers:[{id:'provider:new',api_key_id:'new',binding_aliases:['provider:native']}]}]});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('provider:new',{kind:'provider',can_control:true,auth_mode:'api',api_key_id:'new',balance_group:'wallet'})]});
  vi.mocked(fetchJSON).mockImplementation(async url=>url.endsWith('/balance')?{
    status:'available',amount:7,currency:'USD',todayActualCost:2,todayRequests:10,checkedAt:new Date().toISOString(),
  }:{usage:{rows:[]}});
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={phone}
    session={{agent_id:'freehand',cli_type:'freehand',agent_environment_id:'provider:native',agent_account_label:'Team'} as Session}/></QueryClientProvider>);
  const button=await screen.findByRole('button',{name:/余额 .*7.*查看今日项目排名/});
  fireEvent.click(button);
  expect(await screen.findByRole('dialog')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:/关闭当前账号今日项目排名/}));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(button);
  expect(await screen.findByRole('dialog')).toBeVisible();
});

it.each([true,false])('uses the authorized shared wallet for a read-only Claude reference (phone=%s)', async phone => {
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  const shared = {kind:'provider',auth_mode:'api',api_key_id:'shared'} as const;
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic',environments:[
    provider('claude-provider:team',{...shared,can_control:false}),
  ]});
  const accounts = (enabled:boolean) => ({environments:[provider('provider:main',{...shared,enabled})]});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue(accounts(true));
  vi.mocked(fetchJSON).mockImplementation(async url => url.endsWith('/balance')
    ? {status:'available',amount:7,currency:'USD',checkedAt:new Date().toISOString()}
    : {usage:{rows:[]}});
  render(claudeHeader('team',phone));
  fireEvent.click(await screen.findByRole('button',{name:/余额 .*7.*查看今日项目排名/}));
  await waitFor(()=>expect(vi.mocked(fetchJSON).mock.calls.map(([url])=>url)).toEqual([
    '/codex/environments/provider%3Amain/balance',expect.stringMatching(/^\/codex\/environments\/provider%3Amain\/insights/),
  ]));
  await act(async()=>{client.setQueryData(['codex-environments'],accounts(false));});
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('button',{name:/余额/})).toBeNull();
});

it.each(['codex','claude','pi','deepseek','opencode','freehand'])('shows the same API project ranking from %s',async agent_id=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  const id=agent_id==='codex'?'provider:main':agent_id==='claude'?'claude-provider:team':'launch';
  client.setQueryData(['projects'],{agents:[{id:agent_id,launch_providers:[{id,api_key_id:'shared'}]}]});
  const shared={kind:'provider',can_control:true,auth_mode:'api',api_key_id:'shared',balance_group:'wallet'} as const;
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    provider('provider:main',shared),provider('provider:other',{...shared,api_key_id:'different'}),
  ]});
  vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic',environments:[provider('claude-provider:team',shared)]});
  vi.mocked(fetchJSON).mockImplementation(async url=>url.endsWith('/balance')?{
    status:'available',amount:7,accountName:'shared wallet',currency:'USD',todayRequests:1655,origin:'https://example.test',upstreamRate:0.04,
    todayActualCost:url.includes('other')?99:8.5234,
    checkedAt:new Date(Date.now()+(url.includes('other')?1000:0)).toISOString(),
  }:{
    usage:{partial:true,progress:{history_state:'retained'},api_pricing:{currency:'CNY'},rows:[{project_name:'Project',cwd:'/fixture',date:'2026-12-31',
      api_cost:{amount:0.034821072,coverage:{total:12,covered:8},breakdown:{input:0.03,cache:0.003,output:0.001821072,reasoning:null}},
      tokens:{total_tokens:249613,input_tokens:249000,cached_input_tokens:199200,output_tokens:613},usd_coverage:{total:12,covered:8},estimated_usd:0.19}]},
  });
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={agent_id==='freehand'}
    session={{agent_id,cli_type:agent_id,agent_environment_id:id,agent_account_label:'Team'} as Session}/></QueryClientProvider>);
  const button=await screen.findByRole('button',{name:/余额 .*7.*查看今日项目排名/});
  fireEvent.click(button);
  const dialog=within(await screen.findByRole('dialog'));
  expect(await dialog.findByText('Project')).toBeVisible();
  const totals=within(dialog.getByRole('table',{name:'今日用量对比'}));
  expect(totals.getByText('https://example.test')).toBeVisible();
  expect(totals.getByText('0.04×')).toBeVisible();
  expect(totals.getByRole('row',{name:/平台预估/})).toHaveTextContent('0.03*');
  expect(totals.getByRole('row',{name:/上游实扣/})).toHaveTextContent('8.52');
  const gap=totals.getByRole('row',{name:/上游差额/});
  expect(gap).toHaveTextContent('+1.64K');
  expect(within(gap).getAllByText('—')).toHaveLength(3);
  expect(totals.getByRole('columnheader',{name:'费用'})).toBeVisible();
  const projects=within(dialog.getByRole('table',{name:'当前账号今日项目排名'}));
  expect(projects.queryByRole('button')).toBeNull();
  expect(projects.getAllByRole('columnheader').map(cell=>cell.textContent)).toEqual([
    '项目','已计价 / 次数','输入 | 缓存率','输出','总量',
  ]);
  const detail=projects.getByRole('row',{name:/Project/});
  expect(detail).toHaveTextContent('249K');
  expect(detail).not.toHaveTextContent('199.2K');
  expect(detail).toHaveTextContent('80.00%');
  expect(detail).toHaveTextContent('<0.01');
  expect(detail).toHaveTextContent('0.03*');
  expect(detail).toHaveTextContent('8 / 12');
  expect(dialog.queryByText(/历史回执/)).toBeNull();
  expect(dialog.getByText(/4 次未计价/)).toBeVisible();
  fireEvent.click(dialog.getByRole('button',{name:'统计说明'}));
  expect(dialog.queryByText(/0.19/)).toBeNull();
  expect(dialog.queryByRole('button',{name:'本轮'})).toBeNull();
  expect(dialog.getByText(/历史回执/)).toBeVisible();
  expect(fetchJSON).toHaveBeenCalledWith(expect.stringContaining('/codex/environments/provider%3Amain/insights?'),expect.anything());
});

it.each(['account','provider'] as const)('never infers native views or credentials from the %s selector',selector=>{
  const agent={...builtinAgentDescriptors()[0],id:'other_engine',environmentSelector:selector};
  expect(launchCatalog(agent)).toBeUndefined();
  expect(providerEditors(agent)).toBeUndefined();
  render(<QueryClientProvider client={client}><AgentProviderStatuses isAdmin agents={[agent]} canReadAgents/></QueryClientProvider>);
  expect(api.codexEnvironments.list).not.toHaveBeenCalled();
  expect(api.claudeEnvironments.list).not.toHaveBeenCalled();
});

it.each([true,false])('separates retained history, empty today and wallet errors (phone=%s)',async phone=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  const id='provider:main';
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    provider(id,{kind:'provider',can_control:true,auth_mode:'api',api_key_id:'main'}),
  ]});
  for(const state of ['history','empty','failed','normal']){
    const history=state==='history';
    vi.mocked(fetchJSON).mockImplementation(async url=>{
      if(url.endsWith('/balance')){
        if(state==='failed')throw Error('offline');
        return {status:'available',amount:7,currency:'USD',todayActualCost:0.75,todayRequests:10,todayTokens:250,checkedAt:new Date().toISOString()};
      }
      const date=new URL(url,'https://fixture.invalid').searchParams.get('from');
      return {usage:{initialized:true,partial:history,progress:{history_state:history?'retained':'ready',collection_error:null},
        api_pricing:{currency:'USD'},rows:history||state==='empty'?[]:[{project_name:'日常项目',cwd:'/work',date,
          api_cost:{amount:1,coverage:{total:12,covered:12}},tokens:{total_tokens:200},usd_coverage:{covered:12,total:12}}]}};
    });
    const view=render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={phone}
      session={{agent_id:'codex',cli_type:'codex',agent_environment_id:id,agent_account_label:'Team'} as Session}/></QueryClientProvider>);
    fireEvent.click(await screen.findByRole('button',{name:state==='failed'?/暂不可用.*查看今日项目排名/:/余额 .*7.*查看今日项目排名/}));
    const dialog=within(await screen.findByRole('dialog'));
    expect(await dialog.findByText(history||state==='empty'?'今天暂无可归属的项目记录':'日常项目')).toBeVisible();
    expect(!!dialog.queryByText('历史核验不全，已保留旧账')).toBe(history);
    expect(!!dialog.queryByText('上游余额读取失败')).toBe(state==='failed');
    const gap=dialog.queryByRole('row',{name:/上游差额/});
    if(state==='normal'){
      expect(gap).toHaveTextContent('−2');
      expect(gap).toHaveTextContent('+50');
      expect(gap).toHaveTextContent('−0.25');
    }else expect(gap).toBeNull();
    expect(!!dialog.queryByText('上游实扣')).toBe(state!=='failed');
    expect(dialog.queryByText('待确认')).toBeNull();
    view.unmount();
    client.removeQueries({queryKey:['codex-engine-balance']});
    client.removeQueries({queryKey:['codex-insights']});
  }
});

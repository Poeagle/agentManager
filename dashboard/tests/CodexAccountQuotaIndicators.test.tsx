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
  vi.mocked(fetchJSON).mockReset();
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
  expect(vi.mocked(fetchJSON).mock.calls.every(([path])=>path.startsWith('/claude/environments/Team/') || path.startsWith('/agent-management/upstreams/insights?scope=mine&'))).toBe(true);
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

const insights = {summary:{requests:0}, groups:[], points:[], keys:[], options:{}, rows:[], count:0, timezone:'UTC', interval:'hour'};
async function checkAccount(id:string) {
  await waitFor(()=>{
    const accounts = vi.mocked(fetchJSON).mock.calls
      .filter(([url])=>url.startsWith('/agent-management/upstreams/insights?'))
      .map(([url])=>new URL(url, 'http://test').searchParams.getAll('account'));
    expect(accounts).toEqual([[id]]);
  });
  expect(screen.getByRole('dialog')).toBeVisible();
}

it.each([false,true])('opens account analysis before the point estimate is available for Freehand Grok (phone=%s)',async phone=>{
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
  vi.mocked(fetchJSON).mockImplementation(async path=>path.includes('view=cycle')?{usage:{partial:true,rows:[]}}:insights);
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={phone}
    session={{agent_id:'freehand',cli_type:'freehand',agent_environment_id:id,agent_account_label:'Grok 2'} as Session}/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:/63%.*查看账号用量分析/}));
  await checkAccount(id);
  const cycle={used_percent:37,remaining_percent:63,reset_at:new Date(reset).toISOString()};
  vi.mocked(fetchJSON).mockImplementation(async path=>path.includes('view=cycle')
    ? {usage:{cycle,rows:[{actual_quota:37,estimated_usd:74}]}} : insights);
  await act(()=>client.invalidateQueries({queryKey:['codex-insights']}));
  expect(await screen.findByRole('button',{name:/本轮每点额度预估 2.00/})).toBeVisible();
  expect(vi.mocked(fetchJSON).mock.calls.some(([url])=>url.includes('reset-credits'))).toBe(false);
  expect(screen.getByRole('dialog')).toBeVisible();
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

it('opens the phone analysis from a zero balance and removes it on permission loss',async()=>{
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
  vi.mocked(fetchJSON).mockResolvedValueOnce(insights);
  fireEvent.click(within(host).getByRole('button',{name:/查看账号用量分析/}));
  await checkAccount('claude-provider:team');
  act(()=>{client.setQueryData(['rbac-me'],{permissions:{}})});
  await waitFor(()=>expect(host).not.toHaveTextContent('0.00'));
  expect(screen.queryByRole('dialog')).toBeNull();
  view.rerender(ui('other'));
  expect(host).toBeEmptyDOMElement();
  view.unmount();
  expect(host).toBeEmptyDOMElement();
});

it('closes account analysis when switching the active subscription', async()=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('a'),provider('b')]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue(quota(83));
  vi.mocked(fetchJSON).mockImplementation(async path=>path.includes('/insights?')?insights:{});
  const view=render(codexHeader('a'));
  fireEvent.click(await screen.findByRole('button',{name:/83%.*查看账号用量分析/}));
  await checkAccount('a');
  view.rerender(codexHeader('b'));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByRole('button',{name:/b 当前会话.*83%/})).toBeVisible();
});

it.each([true,false])('reopens the authorized wallet after a historical binding was merged (phone=%s)',async phone=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  client.setQueryData(['projects'],{agents:[{id:'freehand',launch_providers:[{id:'provider:new',api_key_id:'new',binding_aliases:['provider:native']}]}]});
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[provider('provider:new',{kind:'provider',can_control:true,auth_mode:'api',api_key_id:'new',balance_group:'wallet'})]});
  vi.mocked(fetchJSON).mockImplementation(async url=>url.endsWith('/balance')?{
    status:'available',amount:7,currency:'USD',todayActualCost:2,todayRequests:10,checkedAt:new Date().toISOString(),
  }:insights);
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={phone}
    session={{agent_id:'freehand',cli_type:'freehand',agent_environment_id:'provider:native',agent_account_label:'Team'} as Session}/></QueryClientProvider>);
  const button=await screen.findByRole('button',{name:/余额 .*7.*查看账号用量分析/});
  fireEvent.click(button);
  await checkAccount('provider:new');
  fireEvent.click(screen.getByRole('button',{name:/关闭我的用量分析/}));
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
    : insights);
  render(claudeHeader('team',phone));
  fireEvent.click(await screen.findByRole('button',{name:/余额 .*7.*查看账号用量分析/}));
  await checkAccount('provider:main');
  expect(vi.mocked(fetchJSON).mock.calls.map(([url])=>url)).toContain('/codex/environments/provider%3Amain/balance');
  await act(async()=>{client.setQueryData(['codex-environments'],accounts(false));});
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('button',{name:/余额/})).toBeNull();
});

it.each(['codex','claude','pi','deepseek','opencode','freehand'])('opens the same shared account analysis from %s',async agent_id=>{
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
    status:'available',amount:7,currency:'USD',checkedAt:new Date().toISOString(),
  }:insights);
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={agent_id==='freehand'}
    session={{agent_id,cli_type:agent_id,agent_environment_id:id,agent_account_label:'Team'} as Session}/></QueryClientProvider>);
  const button=await screen.findByRole('button',{name:/余额 .*7.*查看账号用量分析/});
  fireEvent.click(button);
  await checkAccount('provider:main');
});

it.each(['account','provider'] as const)('never infers native views or credentials from the %s selector',selector=>{
  const agent={...builtinAgentDescriptors()[0],id:'other_engine',environmentSelector:selector};
  expect(launchCatalog(agent)).toBeUndefined();
  expect(providerEditors(agent)).toBeUndefined();
  render(<QueryClientProvider client={client}><AgentProviderStatuses isAdmin agents={[agent]} canReadAgents/></QueryClientProvider>);
  expect(api.codexEnvironments.list).not.toHaveBeenCalled();
  expect(api.claudeEnvironments.list).not.toHaveBeenCalled();
});

it.each([true,false])('opens analysis even when the wallet is offline (phone=%s)',async phone=>{
  client.setQueryData(['auth-status'],{user:{id:'owner',role:'admin'}});
  client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
  const id='provider:main';
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    provider(id,{kind:'provider',can_control:true,auth_mode:'api',api_key_id:'main'}),
  ]});
  vi.mocked(fetchJSON).mockImplementation(async url=>{
    if(url.endsWith('/balance')) throw Error('offline');
    return insights;
  });
  render(<QueryClientProvider client={client}><ActiveSessionAccountStatus phone={phone}
    session={{agent_id:'codex',cli_type:'codex',agent_environment_id:id,agent_account_label:'Team'} as Session}/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:/暂不可用.*查看账号用量分析/}));
  await checkAccount(id);
});

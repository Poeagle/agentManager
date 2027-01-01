import {reading} from './metric-reading';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {expect, it, vi} from 'vitest';
import {AgentProviderStatuses} from '../src/components/AgentProviderStatuses';
import {sessionAgent} from '../src/lib/agents';
import {ActiveSessionAccountStatus} from '../src/components/SessionAccountStatus';
import type {Session} from '../src/lib/api';

vi.mock('../src/lib/api', () => ({api: {claudeEnvironments:{list:vi.fn()},codexEnvironments: {list: vi.fn(async () => ({environments: [
  {id: 'native', name: 'Host', enabled: true, auth_mode: 'api', balance_group: 'shared'},
  {id: 'provider:x', name: 'API X', enabled: true, auth_mode: 'api', balance_group: 'shared'},
  {id: 'provider:y', name: 'API Y', enabled: true, auth_mode: 'api', balance_group: 'different'},
]}))}}}));
const readBalance = vi.fn<(id:string) => Promise<{status:string}>>(async () => ({status: 'unsupported'}));
vi.mock('../src/components/CodexEngineBalance', async original => ({
  ...await original<typeof import('../src/components/CodexEngineBalance')>(),
  engineBalanceOptions: (id: string) => ({queryKey: ['balance', id], queryFn: () => readBalance(id)}),
  CodexEngineBalanceGroupPage: ({provider, members}: {provider: {name: string}; members: Array<{name: string}>}) =>
    <p>{provider.name}: {members.map(member => member.name).join(', ')}</p>,
}));

it('shows the shared wallet in the session header even if the active key cannot read it', async () => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  client.setQueryData(['auth-status'], {user: {role:'admin'}});
  readBalance.mockClear().mockImplementation(async id => id === 'native'
    ? {status:'unavailable', error:'unauthorized'}
    : {status:'available', amount:id === 'provider:x' ? 50.30 : 0, currency:'USD', accountName:'shared-account'});
  const header = (id: string) => <QueryClientProvider client={client}>
    <ActiveSessionAccountStatus session={{cli_type:'codex',agent_environment_id:id} as Session} />
  </QueryClientProvider>;
  const view = render(header('native'));
  try {
    expect(await screen.findByText(reading('(余额 50.30)'))).toBeVisible();
    expect(readBalance).not.toHaveBeenCalledWith('provider:y');
    view.rerender(header('provider:y'));
    expect(await screen.findByText(reading('(余额 0.00)'))).toBeVisible();
    expect(screen.queryByText(reading('(余额 50.30)'))).toBeNull();
  } finally {
    view.unmount();client.clear();readBalance.mockReset();
  }
});

it('shows one tab per account with all its Keys and skips duplicates in keyboard navigation', async () => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const view = render(<QueryClientProvider client={client}>
    <AgentProviderStatuses agents={[sessionAgent({cli_type:'codex'})]} isAdmin canReadAgents />
  </QueryClientProvider>);

  fireEvent.click(await screen.findByRole('button',{name:'Usage'}));
  expect(await screen.findByRole('tabpanel', {name: 'Host'})).toHaveTextContent('Host: Host, API X');
  const first = screen.getByRole('tab', {name: 'Host'});
  first.focus();
  fireEvent.keyDown(first, {key: 'ArrowRight'});
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  expect(screen.queryByRole('tab', {name: 'API X'})).toBeNull();
  expect(screen.getByRole('tab', {name: 'API Y'})).toHaveFocus();
  expect(screen.getByRole('tabpanel', {name: 'API Y'})).toHaveTextContent('API Y: API Y');
  view.unmount();
  client.clear();
});

it('separates equal balances on the same host when an updated Key moves to a different account', async () => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  readBalance.mockImplementation(async id => ({
    status:'available', amount:42, origin:'https://api.deepseek.com',
    accountName:id==='provider:x'?'Ben':'Ada', groupKey:id==='provider:x'?'moved':'shared',
  }));
  const view=render(<QueryClientProvider client={client}>
    <AgentProviderStatuses agents={[sessionAgent({cli_type:'codex'})]} isAdmin canReadAgents />
  </QueryClientProvider>);
  try {
    fireEvent.click(await screen.findByRole('button',{name:'Usage'}));
    const picker=await screen.findByRole('table',{name:'上游账号总览'});
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab',{name:'deepseek'})).toHaveAttribute('title',expect.stringContaining('api.deepseek.com'));
    expect(within(picker).getAllByRole('button').map(el=>el.textContent)).toEqual(['Ada','Ben']);
    expect(within(picker).getAllByText('42.00')).toHaveLength(2);
    fireEvent.click(within(picker).getByRole('button',{name:'Ben'}));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('API X: API X');
  } finally {
    view.unmount();client.clear();readBalance.mockReset();
  }
});

it('shows one wallet entry when the native Key is also bound to another engine',async()=>{
 const {api}=await import('../src/lib/api');
 vi.mocked(api.codexEnvironments.list).mockResolvedValueOnce({environments:['native','copy','other'].map(id=>({
  id,name:id,kind:'provider',enabled:true,allowed_user_ids:null,auth_mode:'api',balance_group:'same-url',wallet_key_id:id==='copy'?'native':id,
 }))});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 readBalance.mockImplementation(async()=>({status:'available',amount:80}));
 const view=render(<QueryClientProvider client={client}><AgentProviderStatuses agents={[sessionAgent({cli_type:'codex'})]} isAdmin canReadAgents /></QueryClientProvider>);
 try{
  fireEvent.click(await screen.findByRole('button',{name:'Usage'}));
  const panel=await screen.findByRole('tabpanel');
  expect(panel).toHaveTextContent('native: native, other');
  expect(panel).not.toHaveTextContent('copy');
 }finally{view.unmount();client.clear();readBalance.mockReset();}
});

it('distinguishes two connection paths with the same origin and balance', async () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  readBalance.mockImplementation(async () => ({status:'available',amount:3.6,origin:'https://example.test'}));
  const view = render(<QueryClientProvider client={client}>
    <AgentProviderStatuses agents={[sessionAgent({cli_type:'codex'})]} isAdmin canReadAgents />
  </QueryClientProvider>);
  try {
    fireEvent.click(await screen.findByRole('button',{name:'Usage'}));
    const picker=await screen.findByRole('table',{name:'上游账号总览'});
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab',{name:'example'})).toBeVisible();
    expect(within(picker).getByRole('button',{name:'Host'})).toBeVisible();
    expect(within(picker).getByRole('row',{name:/API Y.*3.60/})).toBeVisible();
  } finally {view.unmount();client.clear();readBalance.mockReset();}
});

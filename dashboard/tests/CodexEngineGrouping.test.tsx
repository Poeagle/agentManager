import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {expect, it, vi} from 'vitest';
import {CodexProviderDialog} from '../src/components/CodexProviderPages';
import {sessionAgent} from '../src/lib/agents';
import {ActiveSessionAccountStatus} from '../src/components/SessionAccountStatus';
import type {Session} from '../src/lib/api';

vi.mock('../src/lib/api', () => ({api: {codexEnvironments: {list: vi.fn(async () => ({environments: [
  {id: 'native', name: 'Host', enabled: true, auth_mode: 'api', balance_group: 'shared'},
  {id: 'provider:x', name: 'API X', enabled: true, auth_mode: 'api', balance_group: 'shared'},
  {id: 'provider:y', name: 'API Y', enabled: true, auth_mode: 'api', balance_group: 'different'},
]}))}}}));
const readBalance = vi.fn(async (_id: string) => ({status: 'unsupported'}));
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
    : {status:'available', amount:id === 'provider:x' ? 50.30 : 0, currency:'USD'});
  const header = (id: string) => <QueryClientProvider client={client}>
    <ActiveSessionAccountStatus session={{cli_type:'codex',agent_environment_id:id} as Session} />
  </QueryClientProvider>;
  const view = render(header('native'));
  try {
    expect(await screen.findByText('(余额 50.30)')).toBeVisible();
    expect(readBalance).not.toHaveBeenCalledWith('provider:y');
    view.rerender(header('provider:y'));
    expect(await screen.findByText('(余额 0.00)')).toBeVisible();
    expect(screen.queryByText('(余额 50.30)')).toBeNull();
  } finally {
    view.unmount();client.clear();readBalance.mockReset();
  }
});

it('gives shared-wallet Engines individual tabs while preserving the upstream group', async () => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const view = render(<QueryClientProvider client={client}>
    <CodexProviderDialog agent={sessionAgent({cli_type: 'codex'})} isAdmin onClose={() => {}} />
  </QueryClientProvider>);

  expect(await screen.findByRole('tabpanel', {name: 'Host'})).toHaveTextContent('Host: Host, API X');
  const first = screen.getByRole('tab', {name: 'Host'});
  first.focus();
  fireEvent.keyDown(first, {key: 'ArrowRight'});
  const second = screen.getByRole('tab', {name: 'API X'});
  expect(second).toHaveFocus();
  expect(within(screen.getByRole('tabpanel', {name: 'API X'})).getByText('API X: Host, API X')).toBeVisible();

  fireEvent.keyDown(second, {key: 'End'});
  expect(screen.getByRole('tab', {name: 'API Y'})).toHaveFocus();
  expect(screen.getByRole('tabpanel', {name: 'API Y'})).toHaveTextContent('API Y: API Y');
  view.unmount();
  client.clear();
});

import { reading } from './metric-reading';
import { PhoneDailyUsage } from '../src/components/PhoneUsage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { DailyUserUsageLabel } from '../src/components/DailyUserUsageLabel';
import { ActiveSessionAccountStatus } from '../src/components/SessionAccountStatus';
import { api, fetchJSON, type DailyUsageGroup, type Session } from '../src/lib/api';

vi.mock('../src/lib/api', async (original) => {
  const actual = await original<typeof import('../src/lib/api')>();
  return {
    ...actual,
    fetchJSON: vi.fn(),
    api: {
      ...actual.api,
      auth: { ...actual.api.auth, dailyUsage: vi.fn() },
      codexEnvironments: { ...actual.api.codexEnvironments, list: vi.fn(), quota: vi.fn() },
    },
  };
});

const group = (key: string, name: string, amount: number): DailyUsageGroup => ({
  key,
  name,
  children: [],
  usage: { complete: true, tokens: null, requests: 1, tool_calls: 0, tool_rounds: 0, shared_messages: 0 },
  estimated_credits: null,
  estimated_credits_complete: true,
  estimated_api_costs: [{ amount, unit: 'USD', complete: true }],
});
const apiEngine = group('provider:gpt', 'gpt', 0.9);
const free = group('account:free', 'account one', 0.8);
const report = {
  start_at: '2026-12-12T00:00:00.000Z',
  end_at: '2026-12-13T00:00:00.000Z',
  usage: apiEngine.usage,
  estimated_credits: null,
  estimated_credits_complete: true,
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  vi.mocked(api.auth.dailyUsage).mockImplementation(async (_zone, _signal, dimension) => ({
    ...report,
    reconciliation: {
      assigned: 18,
      copies: 5,
      missing_project: 2,
      unassigned: 3,
      unassigned_tokens: 4000,
      inherited: 1,
      projects: [
        {
          account: 'Account A',
          project: 'Alpha',
          requests: 20,
          mine_usd: 15.25,
          others_usd: 2,
          pending_usd: 0.75,
          pending_requests: 1,
          total_usd: 18,
        },
      ],
    },
    ...(dimension === 'engine' && {
      breakdown: {
        dimensions: ['engine', 'project', 'model'],
        rows: [
          { ...apiEngine, children: [group('alpha', 'Alpha', 0.8)] },
          { ...free, key: 'idle', name: 'Idle account', usage: { ...free.usage, requests: 0 } },
          {
            ...free,
            children: [
              { ...group('alpha', 'Alpha', 0.8), external_usage: { requests: 199, estimated_usd: 15.6414 } },
            ],
          },
        ],
      },
    }),
  }));
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({
    environments: [
      {
        id: apiEngine.key!,
        name: apiEngine.name,
        kind: 'provider',
        enabled: true,
        auth_mode: 'api',
        allowed_user_ids: null,
      },
      {
        id: free.key!,
        binding_aliases: ['provider:legacy'],
        name: free.name,
        kind: 'account',
        enabled: true,
        auth_mode: 'account',
        subscription_plan: 'free',
        allowed_user_ids: null,
      },
    ],
  });
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue({
    quota: {
      remainingPercent: 95,
      usedPercent: 5,
      planType: 'free',
      checkedAt: '2026-12-12T13:01:00Z',
      windowDurationMins: 10080,
      resetsAt: null,
    },
  });
  vi.mocked(fetchJSON).mockImplementation(async (path) => {
    if (path.startsWith('/agent-management/upstreams/insights')) {
      const summary = { requests: 1, tools: 3, total: 774100000, cost: 38.88, priced: 1 };
      return {
        summary,
        groups: [],
        breakdowns: {
          account: {
            groups: [apiEngine, free].map((g, i) => ({
              ...summary,
              id: g.key,
              name: g.name,
              requests: i ? 0 : 1,
            })),
            points: [],
          },
          model: { groups: [{ ...summary, id: 'm', name: 'm' }], points: [] },
        },
        interval: 'hour',
        timezone: 'Asia/Shanghai',
        options: { model: ['m'], account: ['account:free'], agent: [] },
        names: {},
        points: [{ ...summary, at: 1, until: 2 }],
        rows: [],
        count: 1,
        keys: [{ id: 'key', name: 'Test', upstream: 'upstream' }],
      };
    }
    return {
      status: 'available',
      auth_mode: 'api',
      amount: 12.34,
      currency: 'USD',
      checkedAt: '2026-12-12T13:01:00Z',
    };
  });
});

it.each([
  { role: 'member', settings: true, phone: true, scope: 'mine' },
  { role: 'admin', settings: false, phone: false, scope: 'mine' },
  { role: 'admin', settings: true, phone: true, scope: 'platform' },
  { role: 'admin', settings: true, phone: false, scope: 'platform' },
])(
  'opens $scope analysis for the resolved account ($role, settings=$settings, phone=$phone)',
  async ({ role, settings, phone, scope }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['auth-status'], { user: { id: 'test', role } });
    client.setQueryData(['rbac-me'], {
      permissions: { agent_api: 'read', ...(settings && { settings: 'read' }) },
    });
    const session = {
      cli_type: 'codex',
      agent_environment_id: 'provider:legacy',
      agent_account_label: '历史账号',
    } as Session;
    const view = render(
      <QueryClientProvider client={client}>
        <ActiveSessionAccountStatus phone={phone} session={session} />
      </QueryClientProvider>,
    );
    try {
      const button = await screen.findByRole('button', { name: /95%/ });
      await userEvent.click(button);
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAccessibleName(scope === 'mine' ? '我的用量分析' : '全局分析');
      expect(within(dialog).getByText(phone ? 'account one' : '历史账号')).toBeVisible();
      expect(within(dialog).getByRole('button', { name: /时间范围/ })).toBeVisible();
      expect(
        await within(await within(dialog).findByRole('table', { name: '用量分布' })).findByText('今天合计'),
      ).toBeVisible();
      expect(
        within(dialog).queryAllByRole('button', { name: /^(Key|上游|Provider)(筛选)?$/ }),
      ).toHaveLength(0);
      const paths = vi
        .mocked(fetchJSON)
        .mock.calls.map(([path]) => path)
        .filter((path) => path.includes('/insights?'));
      expect(paths).toHaveLength(1);
      const url = new URL(paths[0], 'http://test');
      expect(url.pathname).toBe('/agent-management/upstreams/insights');
      expect(url.searchParams.get('account')).toBe(free.key);
      expect(url.searchParams.get('scope')).toBe(scope);
      expect(api.auth.dailyUsage).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      client.clear();
    }
  },
);

it('shows one amount across API and account on Today and opens locked analysis without focusing granularity', async () => {
  vi.mocked(api.auth.dailyUsage).mockResolvedValue({
    ...report,
    usage: {
      ...report.usage,
      tokens: { total_tokens: 774100000 },
      costs: [
        { amount: 3.27, unit: 'CNY', complete: true },
        { amount: 35.61, unit: 'USD', complete: true },
      ],
    },
  } as never);
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <DailyUserUsageLabel userId="sum" />
    </QueryClientProvider>,
  );
  const button = screen.getByRole('button', { name: '查看今日 Token 用量' });
  await waitFor(() => expect(button).toHaveTextContent('774.1M (38.88)'));
  await userEvent.click(button);
  const dialog = screen.getByRole('dialog', { name: '我的用量分析' });
  expect(within(dialog).getByLabelText('统计粒度')).not.toHaveFocus();
  expect(within(dialog).queryByRole('button', { name: /时间范围/ })).toBeNull();
});
it.each(['admin', 'member'])('opens one personal analysis with account details, role %s', async (role) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['auth-status'], { user: { role, id: 'test' } });
  const view = render(
    <QueryClientProvider client={client}>
      <DailyUserUsageLabel userId="test" />
    </QueryClientProvider>,
  );
  try {
    await userEvent.click(screen.getByRole('button', { name: '查看今日 Token 用量' }));
    const dialog = await screen.findByRole('dialog', { name: '我的用量分析' });
    expect(
      await within(await within(dialog).findByRole('table', { name: '用量分布' })).findByText('今天合计'),
    ).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Provider' }));
    expect(await within(dialog).findByText('余额')).toBeVisible();
    const table = within(within(dialog).getByRole('table', { name: '用量分布' }));
    expect(await table.findByText('gpt')).toBeVisible();
    expect(table.queryByText('account one')).toBeNull();
    expect(table.queryByText('Idle account')).toBeNull();
    expect(table.queryByRole('button', { name: /^展开 / })).toBeNull();
    expect(vi.mocked(api.auth.dailyUsage).mock.calls.some(([, , dimension]) => dimension === 'engine')).toBe(false);
    if (role === 'admin') expect(await within(dialog).findByText(reading('12.34'))).toBeVisible();
    else expect(vi.mocked(fetchJSON).mock.calls.some(([p]) => p.endsWith('/balance'))).toBe(false);
  } finally {
    view.unmount();
    client.clear();
  }
});
it('opens mobile Today directly without a date picker', async () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <PhoneDailyUsage userId="mobile" />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: '查看今日 Token 用量' }));
  expect(await screen.findByText('今天合计')).toBeVisible();
  expect(screen.getByLabelText('统计粒度')).not.toHaveFocus();
  expect(screen.queryByRole('button', { name: /时间范围/ })).toBeNull();
  view.unmount();
  client.clear();
});

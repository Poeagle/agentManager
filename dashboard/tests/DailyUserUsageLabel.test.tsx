import { reading } from './metric-reading';
import { PhoneDailyUsage, AccountRankingButton } from '../src/components/PhoneUsage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { DailyUserUsageLabel } from '../src/components/DailyUserUsageLabel';
import { api, fetchJSON, type DailyUsageGroup } from '../src/lib/api';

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
          apiEngine,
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
      const group = new URL(path, 'http://test').searchParams.get('group');
      const summary = { requests: 1, tools: 3, total: 774100000, cost: 38.88, priced: 1 };
      const groups =
        group === 'account'
          ? [apiEngine, free].map((g, i) => ({ ...summary, id: g.key, name: g.name, requests: i ? 0 : 1 }))
          : [{ ...summary, id: 'm', name: 'm' }];
      return {
        summary,
        groups,
        interval: 'hour',
        timezone: 'Asia/Shanghai',
        options: { model: ['m'], account: ['account:free'], agent: [] },
        names: {},
        points: [{ ...summary, at: 1, until: 2 }],
        rows: [],
        count: 1,
        keys: [],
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

it.each([false, true])(
  'limits non-admin account rankings to personal usage for the selected account (alias=%s)',
  async (alias) => {
    const client = new QueryClient();
    const other = { ...apiEngine, children: [group('other', '其他账号项目', 54)] };
    const current = {
      ...free,
      binding_aliases: ['provider:legacy'],
      children: [{ ...group('a', '本人项目', 4), estimated_quota_percent: 11.75 }],
    };
    vi.mocked(api.auth.dailyUsage).mockResolvedValue({
      ...report,
      breakdown: { dimensions: ['engine', 'project', 'model'], rows: [other, current] },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <AccountRankingButton
          name="测试账号"
          userId="member"
          amount="53%"
          isAdmin={false}
          account={{ mode: 'quota', id: alias ? 'provider:legacy' : free.key!, path: '/unavailable' }}
        />
      </QueryClientProvider>,
    );
    try {
      await userEvent.click(screen.getByRole('button'));
      await screen.findByText('本人项目');
      expect(screen.getByText(reading('11.75%'))).toBeVisible();
      expect(screen.queryByText('其他账号项目')).toBeNull();
      expect(fetchJSON).not.toHaveBeenCalled();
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
  expect(within(dialog).getByRole('button', { name: /时间范围/ })).toBeVisible();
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
    expect(await within(dialog).findByText('今天合计')).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Engine 账号' }));
    expect(await within(dialog).findByText('余额')).toBeVisible();
    const expand = await within(dialog).findByRole('button', { name: '展开 account one' });
    await userEvent.click(expand);
    expect(await within(dialog).findByText('Alpha')).toBeVisible();
    if (role === 'admin') expect(await within(dialog).findByText(reading('12.34'))).toBeVisible();
    else expect(vi.mocked(fetchJSON).mock.calls.some(([p]) => p.endsWith('/balance'))).toBe(false);
  } finally {
    view.unmount();
    client.clear();
  }
});
it('opens mobile Today directly, leaving the picker closed', async () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <PhoneDailyUsage userId="mobile" />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: '查看今日 Token 用量' }));
  expect(await screen.findByText('今天合计')).toBeVisible();
  expect(screen.getByLabelText('统计粒度')).not.toHaveFocus();
  view.unmount();
  client.clear();
});

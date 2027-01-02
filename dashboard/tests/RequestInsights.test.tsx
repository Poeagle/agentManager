import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RequestInsights } from '../src/components/RequestInsights';
import { fetchJSON } from '../src/lib/api';
import { clock, midnight } from '../src/components/insight-metrics';
import type { ComponentProps } from 'react';
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  fetchJSON: vi.fn(),
}));
const requests: URLSearchParams[] = [];
const metric = { requests: 2, total: 10, read: 6, priced: 2, cost: 1 };
beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(fetchJSON).mockImplementation(async (path) => {
    const q = new URL(path, 'http://test').searchParams;
    requests.push(q);
    return {
      summary: metric,
      interval: 'hour',
      timezone: 'Asia/Shanghai',
      options: { model: ['A', 'B'], agent: ['t'], account: ['a'], project: ['x', 'y'], engine: ['e'] },
      names: {},
      accessibleAgents: ['t'],
      keys: [
        { id: 'k', name: 'K', upstream: 'U' },
        { id: 'other', name: 'Other', upstream: 'V' },
      ],
      groups: [],
      breakdowns: Object.fromEntries(
        ['model', 'agent', 'account', 'project', 'engine'].map((k) => [
          k,
          {
            groups: [{ ...metric, id: k === 'agent' ? 't' : 'A', name: 'A' }],
            points: [],
            moreGroups: false,
          },
        ]),
      ),
      points: [{ ...metric, at: 1000, until: 2000 }],
      rows: [],
      count: 2,
      page: 1,
    };
  });
});
async function open(props: Omit<ComponentProps<typeof RequestInsights>, 'onClose'>) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RequestInsights {...props} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return within(await screen.findByRole('group', { name: '分组维度' }));
}
it.each([
  {
    props: { scope: 'platform' as const, account: 'a' },
    field: 'account',
    id: 'a',
    hidden: ['Engine 账号', 'Key', '上游'],
  },
  { props: { initialKey: 'k' }, field: 'key', id: 'k', hidden: ['Engine 账号', 'Key', '上游'] },
  {
    props: { scope: 'tab' as const, agent: 't', lifetime: true },
    field: 'agent',
    id: 't',
    hidden: ['agent', '项目', 'Key', '上游'],
  },
])(
  'locks the $field in both pickers and grouping through reset and model drilldown',
  async ({ props, field, id, hidden }) => {
    const dims = await open(props);
    for (const label of hidden) {
      expect(screen.queryByRole('button', { name: label + '筛选' })).toBeNull();
      expect(dims.queryByRole('button', { name: label })).toBeNull();
    }
    const tab = field === 'agent';
    fireEvent.click(screen.getByRole('button', { name: tab ? '模型筛选' : '项目筛选' }));
    fireEvent.click(screen.getByLabelText(tab ? 'A' : 'x'));
    await waitFor(() => expect(requests.at(-1)?.get(tab ? 'model' : 'project')).toBe(tab ? 'A' : 'x'));
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    fireEvent.click(await screen.findByRole('button', { name: '模型', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'A' }));
    await waitFor(() => expect(requests.at(-1)?.get('model')).toBe('A'));
    expect(requests.every((q) => q.get(field) === id)).toBe(true);
  },
);
it('locks the daily entry to Beijing today without a date picker', async () => {
  await open({ scope: 'mine' });
  expect(document.querySelector('.ri-controls button:not([aria-label="刷新"])')).toBeNull();
  const q = requests[0];
  expect(Number(q.get('from'))).toBe(
    midnight(clock('Asia/Shanghai')(Number(q.get('until')) - 1).slice(0, 10), 'Asia/Shanghai'),
  );
});
it('keeps global filters selectable, drops a single selected grouping and restores it on multiselect', async () => {
  const dims = await open({ scope: 'platform' });
  expect(dims.getByRole('button', { name: 'Key' })).toBeVisible();
  fireEvent.click(dims.getByRole('button', { name: '模型' }));
  fireEvent.click(screen.getByRole('button', { name: '模型筛选' }));
  fireEvent.click(screen.getByLabelText('A'));
  await waitFor(() => expect(requests.at(-1)?.get('model')).toBe('A'));
  expect(requests.at(-1)?.has('group')).toBe(false);
  expect(
    within(await screen.findByRole('group', { name: '分组维度' })).queryByRole('button', { name: '模型' }),
  ).toBeNull();
  fireEvent.click(screen.getByLabelText('B'));
  await waitFor(() => expect(requests.at(-1)?.get('multi')).toContain('B'));
  expect(await screen.findByRole('button', { name: '模型', exact: true })).toBeVisible();
});

it('drills into an agent within the current account rather than opening its full history', async () => {
  const dims = await open({ scope: 'platform', account: 'locked' });
  fireEvent.click(dims.getByRole('button', { name: 'agent' }));
  fireEvent.click(await screen.findByRole('button', { name: 'A' }));
  await waitFor(() => expect(requests.at(-1)?.get('agent')).toBe('t'));
  expect(
    requests.every((q) => q.get('account') === 'locked' && q.get('from') === requests[0].get('from')),
  ).toBe(true);
  expect(requests.at(-1)?.has('group')).toBe(false);
});

it.each([
  { scope: 'tab' as const, agent: 't' },
  { scope: 'mine' as const },
  { scope: 'platform' as const, account: 'a' },
  { scope: 'upstream' as const, initialKey: 'k' },
])('shows single values directly and keeps $scope stable until explicit refresh', async (props) => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <RequestInsights {...props} onClose={() => {}} />
    </QueryClientProvider>,
  );
  const filters = within(await screen.findByRole('group', { name: '用量筛选' }));
  const dimensions = within(screen.getByRole('group', { name: '分组维度' }));
  if (props.scope === 'tab') {
    expect(filters.queryByText('项目')).toBeNull();
    expect(dimensions.queryByRole('button', { name: '项目' })).toBeNull();
  }
  expect(filters.queryByRole('button', { name: '引擎筛选' })).toBeNull();
  expect(filters.getByText('e')).toBeVisible();
  expect(filters.getByRole('button', { name: '模型筛选' })).toBeVisible();
  client.setQueryData(['tab-usage', 't'], { requests: 10 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(requests).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(requests.length).toBe(2));
});

it('shows estimated weekly points only for subscription usage and marks incomplete totals', async () => {
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    summary: { ...metric, weeklyQuota: 0.35, weeklyQuotaPartial: true },
    interval: 'hour',
    timezone: 'UTC',
    options: {},
    keys: [],
    groups: [],
    rows: [],
    page: 1,
    points: [{ ...metric, at: 1000, until: 2000, weeklyQuota: 0.001 }],
  });
  await open({ scope: 'platform' });
  const grid = screen.getByRole('table', { name: '用量分布' });
  expect(grid).toHaveTextContent('预估周额度');
  expect(grid).toHaveTextContent('≈0.35%');
  expect(grid).toHaveTextContent('<0.01%');
});

it('reuses visited filters only inside the current dialog and drops them on refresh and close', async () => {
  const client = new QueryClient();
  const dialog = render(
    <QueryClientProvider client={client}>
      <RequestInsights scope="platform" onClose={() => {}} />
    </QueryClientProvider>,
  );
  async function choose() {
    fireEvent.click(await screen.findByRole('button', { name: '模型筛选' }));
    fireEvent.click(screen.getByLabelText('A'));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    await screen.findByRole('button', { name: '模型筛选' });
    await waitFor(() => expect(client.isFetching()).toBe(0));
  }
  await choose();
  await choose();
  expect(requests).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(requests).toHaveLength(3));
  await choose();
  expect(requests).toHaveLength(4);
  dialog.unmount();
  expect(client.getQueryCache().getAll()).toHaveLength(0);
});

it('does not refill the query cache when switching past its historical capacity', async () => {
  await open({ scope: 'platform' });
  for (const label of ['模型', '项目', 'agent', '引擎', '时间']) {
    const dims = within(screen.getByRole('group', { name: '分组维度' }));
    fireEvent.click(dims.getByRole('button', { name: label }));
    await waitFor(() => {
      expect(requests).toHaveLength(1);
      expect(document.querySelector('.ri-body')).toHaveAttribute('aria-busy', 'false');
    });
    expect(requests).toHaveLength(1);
  }
});

it('switches every available dimension from the same period without another report or detail read', async () => {
  const groups = [
    'user',
    'model',
    'agent',
    'project',
    'account',
    'engine',
    'origin',
    'key',
    'upstream',
    'session',
  ];
  const breakdowns = Object.fromEntries(
    groups.map((k) => [
      k,
      {
        groups: [{ ...metric, id: k, name: 'group-' + k }],
        moreGroups: false,
      },
    ]),
  );
  vi.mocked(fetchJSON).mockImplementation(async (path) => {
    requests.push(new URL(path, 'http://test').searchParams);
    return {
      summary: metric,
      interval: 'day',
      timezone: 'Asia/Shanghai',
      options: Object.fromEntries(groups.map((k) => [k, [k]])),
      names: {},
      keys: [{ id: 'k', name: 'K', upstream: 'U' }],
      groups: [],
      breakdowns,
      requestSeries: {
        ids: {},
        points: [1000, 1500].map((at) => ({ ...metric, requests: 1, at, until: at + 1 })),
      },
      points: [{ ...metric, at: 1000, until: 2000 }],
      rows: [],
      count: 2,
      page: 1,
    };
  });
  const dims = await open({ scope: 'platform' });
  for (const label of dims
    .getAllByRole('button')
    .slice(1)
    .map((b) => b.textContent!)) {
    fireEvent.click(screen.getByRole('button', { name: label, exact: true }));
    expect(screen.getByRole('table', { name: '用量分布' })).toHaveTextContent('group-');
    expect(requests).toHaveLength(1);
  }
  fireEvent.click(screen.getByRole('button', { name: '时间' }));
  expect(requests).toHaveLength(1);
  expect(requests[0].get('breakdowns')).toBe('1');
  fireEvent.change(screen.getByLabelText('统计粒度'), { target: { value: 'request' } });
  expect(document.querySelectorAll('.ri-grid [data-index]')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '用户' }));
  expect(screen.getByRole('table', { name: '用量分布' })).toHaveTextContent('group-user');
  expect(requests).toHaveLength(1);
});

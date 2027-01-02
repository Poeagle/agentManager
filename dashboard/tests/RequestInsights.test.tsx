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
      groups: [{ ...metric, id: q.get('group') === 'agent' ? 't' : 'A', name: 'A' }],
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
    hidden: ['agent', 'Key', '上游'],
  },
])(
  'locks the $field in both pickers and grouping through reset and model drilldown',
  async ({ props, field, id, hidden }) => {
    const dims = await open(props);
    for (const label of hidden) {
      expect(screen.queryByRole('button', { name: label + '筛选' })).toBeNull();
      expect(dims.queryByRole('button', { name: label })).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: '项目筛选' }));
    fireEvent.click(screen.getByLabelText('x'));
    await waitFor(() => expect(requests.at(-1)?.get('project')).toBe('x'));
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

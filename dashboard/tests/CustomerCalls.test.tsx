import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { CustomerCalls } from '../src/components/CustomerCalls';
import { fetchJSON } from '../src/lib/api';

vi.mock('../src/lib/api', () => ({ fetchJSON: vi.fn() }));
vi.mock('../src/components/MarkdownContent', () => ({ MarkdownContent: () => null }));

it('labels upstream HTTP 200 separately from failed delivery and avoids guessing old stream modes', async () => {
  const client = new QueryClient();
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    calls: [
      {
        id: 1,
        started_at: 1234,
        protocol: 'responses',
        model: 'm',
        stream: false,
        status: 'failed',
        http_status: 200,
        first_token_ms: null,
        input_tokens: null,
        output_tokens: null,
        cached_tokens: null,
        duration_ms: 1200,
        tokens_per_second: null,
        has_content: false,
      },
    ],
  });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/fixture" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByText('失败')).toBeVisible();
    expect(screen.getByText('上游 HTTP 200')).toBeVisible();
    expect(screen.queryByText(/非流式/)).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});

it('distinguishes uncached responses from missing usage and shows the percentage of total input', async () => {
  const client = new QueryClient();
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    calls: [
      [14404, 14232],
      [14235, 0],
      [0, 0],
      [14000, null],
    ].map(([input_tokens, cached_tokens], id) => ({
      id,
      started_at: 1234,
      protocol: 'responses',
      model: 'm',
      status: 'success',
      input_tokens,
      cached_tokens,
    })),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/rates" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByText('98.81%')).toBeVisible();
    expect(screen.getByText('0.00%')).toBeVisible();
    expect(
      [...view.baseElement.querySelectorAll('td[data-label="缓存 / 缓存率"] small')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['98.81%', '0.00%', '—', '—']);
  } finally {
    view.unmount();
    client.clear();
  }
});

it('sorts and combines session, enum and numeric filters across all pages, keeping unknown usage last', async () => {
  const client = new QueryClient();
  const calls = Array.from({ length: 17 }, (_, i) => ({
    id: 20 - i,
    started_at: 200000 - i * 1000,
    ip: '10.0.0.1',
    model: 'model-' + i,
    cache_session: i === 0 || i >= 15 ? 'S-123456abcdef' : i === 1 ? null : 'P-567890abcdef',
    protocol: 'responses',
    stream: true,
    status: i === 0 ? 'failed' : 'success',
    input_tokens: i === 0 ? null : 100,
    cached_tokens: i === 0 ? null : i === 16 ? 99 : i,
    duration_ms: i === 16 ? 12000 : 540,
    http_status: i === 0 ? 429 : 200,
    has_content: i === 0,
  }));
  vi.mocked(fetchJSON).mockResolvedValueOnce({ calls, can_view_content: true });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/groups" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByText('未记录')).toBeVisible();
    expect(fetchJSON).toHaveBeenCalledWith('/groups?view=table', expect.anything());
    const table = within(screen.getByRole('table'));
    const first = () => table.getAllByRole('row')[1];
    const choose = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(table.getByRole('button', { name: '按缓存率排序' }));
    expect(first()).toHaveTextContent('model-16');
    fireEvent.click(table.getByRole('button', { name: '按缓存率排序' }));
    expect(first()).toHaveTextContent('model-1');
    fireEvent.click(screen.getByRole('button', { name: '下一页记录' }));
    fireEvent.click(table.getAllByRole('button', { name: '筛选会话 S-123456abcdef' })[0]);
    expect(table.getAllByRole('row')).toHaveLength(4);
    choose('筛选列', 'status');
    choose('筛选状态', '成功');
    expect(table.getAllByRole('row')).toHaveLength(3);
    choose('筛选列', 'rate');
    choose('缓存率最小值', '90');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-16');
    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    expect(table.getAllByRole('row')).toHaveLength(16);
    choose('筛选列', 'ip');
    choose('搜索来源 IP', '192.168');
    expect(screen.getByText('没有匹配的调用记录')).toBeVisible();
    choose('搜索来源 IP', '');
    choose('筛选列', 'duration');
    choose('耗时最大值', '0.54');
    choose('筛选列', 'http');
    choose('筛选上游 HTTP', '429');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-0');
    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    choose('筛选列', 'source');
    choose('筛选会话来源', '未记录');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-1');
    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    choose('筛选列', 'session');
    choose('搜索缓存会话', 'abcdef');
    choose('筛选列', 'model');
    choose('筛选模型', 'model-16');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-16');
  } finally {
    view.unmount();
    client.clear();
  }
});

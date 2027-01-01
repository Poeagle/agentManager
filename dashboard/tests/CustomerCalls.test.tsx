import {reading} from './metric-reading';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { parseCallSnapshot } from '../src/lib/call-snapshot';
import { CustomerCalls } from '../src/components/CustomerCalls';
import { fetchJSON } from '../src/lib/api';

vi.mock('../src/lib/api', () => ({ fetchJSON: vi.fn() }));
vi.mock('../src/components/MarkdownContent', () => ({
  MarkdownContent: ({ children }: { children: string }) => <p>{children}</p>,
}));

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
      duration_ms: id === 0 ? 90000 : 40,
      tokens_per_second: id === 0 ? 160 : 2,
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
    expect(await screen.findByText(reading('98.81%'))).toBeVisible();
    expect(screen.getByText(reading('0.00%'))).toBeVisible();
    const colors = (column: string) => Array.from(
      view.baseElement.querySelectorAll<HTMLElement>('td[data-label="' + column + '"] [data-metric-value]'),
      el => el.style.color,
    ).slice(0,2);
    const green = expect.stringContaining('--usage-low');
    const red = expect.stringContaining('--usage-high');
    expect(colors('Token/s')).toEqual([green, red]);
    expect(colors('耗时')).toEqual([red, green]);
    expect(screen.getByText('98.81').style.color).toContain('--usage-low');
    expect(screen.getByText('0.00').style.color).toContain('--usage-high');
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
    client_agent: i === 0 || i === 16 ? 'Codex' : i === 1 ? null : 'Pi',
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
    const fields = [
      '请求时间',
      '来源 IP',
      'Agent',
      '缓存会话',
      '会话来源',
      '模型',
      '协议',
      '传输方式',
      '状态',
      '上游结果',
      '输入',
      '缓存',
      '缓存率',
      '输出',
      '首字',
      '耗时',
      '生成速度',
      '操作',
    ];
    expect(screen.queryByLabelText('筛选列')).toBeNull();
    expect(screen.queryByLabelText('排序列')).toBeNull();
    const head = within(table.getAllByRole('row')[0]);
    for (const title of fields) {
      expect(head.getByRole('button', { name: title + '排序' }).querySelector('svg')).toBeTruthy();
      expect(head.getByRole('button', { name: '筛选' + title }).querySelector('svg')).toBeTruthy();
    }
    const filter = (title: string, apply: (popup: ReturnType<typeof within>) => void) => {
      fireEvent.click(head.getByRole('button', { name: '筛选' + title }));
      const popup = within(screen.getByRole('dialog', { name: title + '筛选' }));
      apply(popup);
      fireEvent.click(popup.getByRole('button', { name: '筛选' }));
    };
    const choose = (title: string, value: string) =>
      filter(title, (popup) => fireEvent.click(popup.getByRole('checkbox', { name: value })));
    const fill = (title: string, label: string, value: string) =>
      filter(title, (popup) => fireEvent.change(popup.getByLabelText(label), { target: { value } }));
    const clear = () => fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    choose('Agent', 'Codex');
    expect(table.getAllByRole('row')).toHaveLength(3);
    expect(table.getByText('model-16')).toBeVisible();
    clear();
    choose('Agent', '未知');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-1');
    clear();
    fireEvent.click(head.getByRole('button', { name: '缓存率排序' }));
    expect(first()).toHaveTextContent('model-1');
    fireEvent.click(head.getByRole('button', { name: '缓存率排序' }));
    expect(first()).toHaveTextContent('model-16');
    fireEvent.click(screen.getByRole('button', { name: '下一页记录' }));
    fireEvent.click(table.getByRole('button', { name: '筛选会话 S-123456abcdef' }));
    expect(table.getAllByRole('row')).toHaveLength(4);
    choose('状态', '成功');
    expect(table.getAllByRole('row')).toHaveLength(3);
    fill('缓存率', '缓存率最小值', '90');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-16');
    clear();
    expect(table.getAllByRole('row')).toHaveLength(16);
    fill('来源 IP', '来源 IP关键词', '192.168');
    expect(screen.getByText('没有匹配的调用记录')).toBeVisible();
    clear();
    fill('耗时', '耗时最大值', '0.54');
    choose('上游结果', '429');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-0');
    clear();
    choose('会话来源', '未记录');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-1');
    clear();
    fill('缓存会话', '缓存会话关键词', 'abcdef');
    choose('模型', 'model-16');
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(first()).toHaveTextContent('model-16');
  } finally {
    view.unmount();
    client.clear();
  }
});

it('shows setup failures separately from legacy rows and allows filtering them', async () => {
  const client = new QueryClient();
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    calls: ['connect_reset', 'no_response', null].map((failure_stage, id) => ({
      id,
      started_at: 1234,
      model: 'fixture',
      status: 'failed',
      protocol: 'responses',
      stream: true,
      http_status: null,
      failure_stage,
    })),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/setup" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByText('建连时断开')).toBeVisible();
    expect(screen.getByText('未收到响应头')).toBeVisible();
    expect(screen.getByText('原因未留存')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '筛选上游结果' }));
    const popup = within(screen.getByRole('dialog', { name: '上游结果筛选' }));
    fireEvent.click(popup.getByRole('checkbox', { name: '建连时断开' }));
    fireEvent.click(popup.getByRole('button', { name: '筛选' }));
    expect(screen.getAllByText('失败')).toHaveLength(1);
  } finally {
    view.unmount();
    client.clear();
  }
});

it('shows individual wait intervals without fetching restricted or expired bodies', async () => {
  const client = new QueryClient();
  const row = {
    started_at: 1234,
    protocol: 'responses',
    model: 'm',
    status: 'success',
    stream: true,
    admission_ms: 8,
    gateway_ms: 0,
    upstream_headers_ms: 120,
    first_event_ms: 320,
    first_token_ms: 901,
    duration_ms: 2345,
  };
  vi.mocked(fetchJSON)
    .mockClear()
    .mockResolvedValueOnce({
      calls: [
        { ...row, id: 1, has_content: true },
        { ...row, id: 2, has_content: false },
      ],
      can_view_content: false,
    });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/timing" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    const buttons = await screen.findAllByRole('button', { name: '耗时明细' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    const timing = screen.getByRole('region', { name: '分段耗时' });
    expect([...timing.querySelectorAll('dd')].map((el) => el.textContent)).toEqual([
      '0 ms',
      '120 ms',
      '200 ms',
      '581 ms',
    ]);
    expect(timing).toHaveTextContent('首字 901 ms');
    expect(timing).toHaveTextContent('总耗时 2.35 s');
    expect(screen.queryByText('查看原文')).toBeNull();
    expect(fetchJSON).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    client.clear();
  }
});

it('renders a saved message prefix and preserves the exact clipped JSON in raw mode', async () => {
  const client = new QueryClient();
  const request =
    JSON.stringify({
      model: 'example',
      input: [
        { role: 'system', content: 'Long instruction '.repeat(40) },
        { role: 'developer', content: '<permissions instructions>只读</permissions instructions>' },
        { type: 'function_call', name: 'list_files', arguments: '{}' },
        {
          role: 'developer',
          content: [{ type: 'input_text', text: 'First line\n\n## Next "step" \\ done' }],
        },
      ],
    }).slice(0, -6) + '\\u00';
  vi.mocked(fetchJSON)
    .mockResolvedValueOnce({
      can_view_content: true,
      calls: [
        {
          id: 1,
          model: 'example',
          started_at: 123,
          status: 'success',
          protocol: 'responses',
          has_content: true,
        },
      ],
    })
    .mockResolvedValueOnce({ request, response: '{"role":"assistant","content":"模型回复', truncated: true });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/preview" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    fireEvent.click(await screen.findByRole('button', { name: '详情' }));
    const dialog = within(screen.getByRole('dialog', { name: '调用详情' }));
    expect(await dialog.findByText('开发者指令')).toBeVisible();
    for (const name of ['系统指令', '工具调用 · list_files', '开发者指令 · 权限说明']) {
      expect(dialog.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false');
    }
    fireEvent.click(dialog.getByRole('button', { name: '开发者指令 · 权限说明' }));
    expect(dialog.getByText('只读')).toBeVisible();
    const overview = dialog.getByRole('button', { name: '调用概览' });
    fireEvent.click(overview);
    expect(overview).toHaveAttribute('aria-expanded', 'false');
    expect(dialog.getByText('只读')).toBeVisible();
    expect(dialog.getByText(/First line/).textContent).toBe('First line\n\n## Next "step" \\ done');
    fireEvent.click(dialog.getByRole('button', { name: '查看原文' }));
    expect(dialog.getByText(/input_text/).textContent).toBe(request);
    fireEvent.click(dialog.getByRole('button', { name: '渲染预览' }));
    const output = dialog.getByRole('button', { name: '模型输出' });
    fireEvent.click(output);
    expect(dialog.getByText('模型回复')).not.toBeVisible();
    fireEvent.click(output);
    expect(dialog.getByText('模型回复')).toBeVisible();
  } finally {
    view.unmount();
    client.clear();
  }
});

it('recovers only the saved prefix and does not guess missing keys, scalar values or invalid JSON', () => {
  const body = JSON.stringify({
    messages: [{ role: 'user', content: 'a "quote" \\ [ { \n正文' }],
    stream: true,
  });
  for (let i = 1; i < body.length; i++) {
    expect(parseCallSnapshot(body.slice(0, i), true)).toBeDefined();
  }
  expect(parseCallSnapshot('{"messages":["one"],"unfinished', true)).toEqual({ messages: ['one'] });
  expect(parseCallSnapshot('{"messages":["one"],"count":12', true)).toEqual({ messages: ['one'] });
  expect(parseCallSnapshot('{"input":"partial\\', true)).toEqual({ input: 'partial' });
  expect(parseCallSnapshot('{"input":"partial', false)).toBeUndefined();
  expect(parseCallSnapshot('{"input":[}', true)).toBeUndefined();
  expect(parseCallSnapshot(body, true)).toEqual(JSON.parse(body));
});

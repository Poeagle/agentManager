import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RequestInsights } from '../src/components/RequestInsights';
import { fetchJSON } from '../src/lib/api';
import { clock, midnight, tableValue } from '../src/components/insight-metrics';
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
    hidden: ['Provider', 'Key', '上游'],
  },
  { props: { initialKey: 'k' }, field: 'key', id: 'k', hidden: ['Provider', 'Key', '上游'] },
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
    fireEvent.click(screen.getByRole('button',{name:'应用'}));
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
it('hides a picker-locked grouping until a second model is selected', async () => {
  const dims = await open({ scope: 'platform' });
  expect(dims.getByRole('button', { name: 'Provider' })).toBeVisible();
  fireEvent.click(dims.getByRole('button', { name: '模型' }));
  fireEvent.click(screen.getByRole('button', { name: '模型筛选' }));
  fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByRole('button',{name:'应用'}));
  await waitFor(() => expect(requests.at(-1)?.get('model')).toBe('A'));
  expect(requests.at(-1)?.has('group')).toBe(false);
  await waitFor(() => expect(screen.queryByRole('button',{name:'模型',exact:true})).toBeNull());
  fireEvent.click(screen.getByRole('button',{name:'模型筛选'}));
  fireEvent.click(screen.getByLabelText('B'));
  fireEvent.click(screen.getByRole('button',{name:'应用'}));
  await waitFor(() => expect(requests.at(-1)?.get('multi')).toContain('B'));
  expect(await screen.findByRole('button', { name: '模型', exact: true })).toBeVisible();
});

it('keeps the account locked while selecting an engine category',async()=>{
 const dims=await open({scope:'platform',account:'locked'});
 expect(dims.queryByRole('button',{name:'agent',exact:true})).toBeNull();
 fireEvent.click(dims.getByRole('button',{name:'Agent',exact:true}));
 fireEvent.click(screen.getByRole('checkbox',{name:'选择 A'}));
 await waitFor(()=>expect(requests.at(-1)?.get('engine')).toBe('A'));
 expect(requests.every(q=>q.get('account')==='locked'&&q.get('from')===requests[0].get('from'))).toBe(true);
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
  expect(filters.getByRole('button',{name:'Agent筛选'})).toBeVisible();
  expect(filters.getByRole('button', { name: '模型筛选' })).toBeVisible();
  client.setQueryData(['tab-usage', 't'], { requests: 10 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(requests).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(requests.length).toBe(2));
});

it.each([true, false])('omits weekly quota without a usable account total (mixed: %s)', async (mixed) => {
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    summary: { ...metric, weeklyQuota: null, weeklyQuotaMixed: mixed || undefined },
    interval: 'hour', timezone: 'UTC', options: {}, keys: [], groups: [], rows: [], page: 1,
    points: [{ ...metric, at: 1000, until: 2000, weeklyQuota: 0.35 }],
  });
  await open({ scope: 'platform' });
  const plot = screen.getByRole('slider');
  expect(plot).toHaveTextContent('预估费用');
  expect(plot).not.toHaveTextContent(/预估周额度|分账号查看/);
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
    points: [{ ...metric, at: 1000, until: 2000, weeklyQuota: 0.001, tools: 0 },
      { ...metric, at: 2000, until: 3000, tools: null },
      { ...metric, at: 3000, until: 4000, weeklyQuota: null, tools: 1 },
      { ...metric, at: 4000, until: 5000, cost: 90.44, weeklyQuota: 3.44 },
      { ...metric, at: 5000, until: 6000, weeklyQuota: 0 },
      { ...metric, at: 6000, until: 7000, weeklyQuotaMixed: true }],
  });
  await open({ scope: 'platform' });
  const grid = screen.getByRole('table', { name: '用量分布' });
  expect(grid).not.toHaveTextContent('预估周额度');
  expect(grid).toHaveTextContent('1(≈0.35%)');
  expect(grid).toHaveTextContent('1(<0.01%)');
  expect(grid).toHaveTextContent('90.44(3.44%)');
  expect(grid).toHaveTextContent('1(0.00%)');
  expect(grid).not.toHaveTextContent(/不适用|缺样本|分账号查看/);
  expect(within(grid).getAllByRole('cell', {name:'1'}).length).toBeGreaterThanOrEqual(3);
  expect(screen.getByRole('slider')).toHaveTextContent('预估周额度');
  expect(grid).toHaveTextContent('未记录');
  expect(within(grid).getByText('0')).toBeVisible();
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
    fireEvent.click(screen.getByRole('button',{name:'应用'}));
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
  for (const label of ['模型', '项目', 'Agent', 'Provider', '模型']) {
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
    .map((b) => b.textContent!)) {
    fireEvent.click(screen.getByRole('button', { name: label, exact: true }));
    expect(screen.getByRole('table', { name: '用量分布' })).toHaveTextContent('group-');
    expect(requests).toHaveLength(1);
  }
  expect(dims.queryByRole('button', { name: '时间' })).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0].get('breakdowns')).toBe('1');
  fireEvent.change(screen.getByLabelText('统计粒度'), { target: { value: 'request' } });
  fireEvent.click(screen.getByRole('button', { name: '时间' }));
  expect(document.querySelectorAll('.ri-grid [data-index]')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '用户' }));
  expect(screen.getByRole('table', { name: '用量分布' })).toHaveTextContent('group-user');
  expect(requests).toHaveLength(1);
});

it('keeps the filters in the header, hiding unused configured keys and non-selected defaults', async () => {
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    summary: metric, interval: 'day', timezone: 'Asia/Shanghai', options: {model:['A','B'], engine:['codex']},
    keys:[{id:'one',name:'Example · A',upstream:'example.test'},{id:'two',name:'Example · B',upstream:'example.test'}],
    comparison:[], names:{},groups:[],points:[],rows:[],page:1,count:2,
  });
  const dims = await open({scope:'platform'});
  const header = document.querySelector('.ri-dialog header')!;
  const trigger = screen.getByRole('button',{name:'模型筛选'});
  expect(header).toContainElement(trigger);
  expect(trigger).toHaveTextContent('全部');
  expect(screen.queryByText('example.test')).toBeNull();
  expect(dims.queryByRole('button',{name:'Key'})).toBeNull();
  fireEvent.click(trigger);
  expect(screen.queryByRole('button',{name:'Key筛选'})).toBeNull();
  expect(screen.getByRole('button',{name:'模型筛选'})).toBeVisible();
  fireEvent.keyDown(screen.getByRole('searchbox'),{key:'Escape'});
  expect(trigger).toHaveAttribute('aria-expanded','false');
  expect(trigger).toHaveFocus();
  expect(screen.getByRole('dialog')).toBeVisible();
});

it('offers one Provider dimension for API and subscription usage with independent origin but no internal session selector', async () => {
  vi.mocked(fetchJSON).mockImplementation(async path => {
    requests.push(new URL(path, 'http://test').searchParams);
    return {
      summary: metric, interval:'hour', timezone:'Asia/Shanghai',
      options: {provider:['old-pair'],account:['route','plan'],session:['s1','s2'], origin:['inside','outside'],model:['A','B'],user:['u','v'],agent:['x','y'],engine:['a','b'],project:['p','q']},
      keys:[{id:'one',name:'Example · A',upstream:'example.test'},{id:'two',name:'Example · B',upstream:'example.test'}],
      comparison:[{key:'one',requests:1}], names:{account:{route:'测试 API',plan:'Codex 订阅'}},
      groups:[],points:[],rows:[],page:1,count:2,
    };
  });
  const dims=await open({scope:'platform'});
  expect(dims.getAllByRole('button').map(b=>b.textContent).sort()).toEqual(['时间','项目','Provider','模型','Agent','用户','来源'].sort());
  expect(screen.getByRole('group',{name:'用量筛选'}).querySelectorAll('button')).toHaveLength(6);
  expect(screen.queryByRole('button',{name:/^(上游|Key|原生会话)筛选$/})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Provider筛选'}));
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'api'}});
  expect(screen.queryByLabelText('Codex 订阅')).toBeNull();
  fireEvent.click(screen.getByLabelText('测试 API'));
  expect(requests).toHaveLength(1);
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:''}});
  fireEvent.click(screen.getByLabelText('Codex 订阅'));
  fireEvent.click(screen.getByRole('button',{name:'应用'}));
  await waitFor(()=>expect(requests.at(-1)?.get('multi')).toBe(JSON.stringify({account:['route','plan']})));
  fireEvent.click(screen.getByRole('button',{name:'Provider筛选'}));
  fireEvent.click(screen.getByRole('button',{name:'清空'}));
  fireEvent.click(screen.getByRole('button',{name:'应用'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Provider筛选'})).toHaveAttribute('data-chosen','false'));
  expect(requests).toHaveLength(2);
});
it('keeps independent projects available while checking non-adjacent rows and switching to users',async()=>{
  const ids=['p1','p2','p3'];
  vi.mocked(fetchJSON).mockImplementation(async path=>{
    const q=new URL(path,'http://test').searchParams;
    requests.push(q);
    const groups=ids.map(id=>({...metric,id,name:id}));
    const users=['u1','u2'].map(id=>({...metric,id,name:id}));
    return {summary:metric, interval:'hour', timezone:'Asia/Shanghai',
      options:{project:ids,user:['u1','u2'],account:['a','b'],engine:['codex','claude'],origin:['1','2']},
      names:{account:{a:'Account · A',b:'Account · B'}},keys:[],points:[{...metric,at:1000,until:2000}],
      breakdowns:{project:{groups,points:[]},user:{groups:users,points:[]}},choices:{project:groups,user:users},
      rows:[],count:6,page:1,groups:[]};
  });
  const dims=await open({scope:'platform'});
  expect(dims.getAllByRole('button').map(b=>b.textContent)).toEqual(['用户','项目','Provider','Agent','来源']);
  fireEvent.click(dims.getByRole('button',{name:'项目'}));
  fireEvent.click(screen.getByLabelText('选择 p1'));
  fireEvent.click(screen.getByLabelText('选择 p3'));
  await waitFor(()=>expect(requests.at(-1)?.get('multi')).toBe(JSON.stringify({project:['p1','p3']})));
  expect(screen.getByLabelText('选择 p2')).not.toBeChecked();
  fireEvent.click(screen.getByRole('button',{name:'用户',exact:true}));
  fireEvent.click(screen.getByLabelText('选择 u2'));
  await waitFor(()=>expect(requests.at(-1)?.get('user')).toBe('u2'));
  expect(requests.at(-1)?.get('multi')).toBe(JSON.stringify({project:['p1','p3']}));
  fireEvent.click(screen.getByRole('button',{name:'撤销'}));
  await waitFor(()=>expect(screen.getByLabelText('选择 u2')).not.toBeChecked());
});

it('keeps only amount, total tokens and cache rate after the phone row label', async () => {
  vi.stubGlobal('matchMedia', () => ({matches:true,addEventListener(){},removeEventListener(){}}));
  try {
    await open({scope:'platform'});
    for(const label of ['模型','项目']){
      fireEvent.click(screen.getByRole('button',{name:label,exact:true}));
      const table=within(screen.getByRole('table',{name:'用量分布'}));
      expect(table.getAllByRole('columnheader').map(h=>h.textContent?.replace(/[↓↑↕]/g,''))).toEqual([label,'金额','总 Token','缓存率']);
      expect(table.getAllByRole('row').at(-1)?.children).toHaveLength(4);
    }
    expect(requests).toHaveLength(1);
  }finally{vi.unstubAllGlobals();}
});

it('uses the plot for calendar time and plots total tokens by default', async () => {
  const dims = await open({scope:'platform'});
  expect(dims.queryByRole('button',{name:'时间'})).toBeNull();
  const plot = screen.getByRole('slider', {name:'多指标趋势'});
  const total = within(plot).getByRole('button', {name:'总 Token'});
  expect(total).toHaveTextContent('10');
  expect(plot.querySelector('[data-series="total"]')).not.toBeNull();
  fireEvent.click(total);
  expect(plot.querySelector('[data-series="total"]')).toBeNull();
  expect(within(plot).queryByRole('button', {name:'工具调用'})).toBeNull();
});

it('keeps weekly estimates in the same narrow amount cell without changing its numeric value', () => {
  const row = { ...metric, cost: 90.44, weeklyQuota: 3.44 } as Parameters<typeof tableValue>[0];
  expect(tableValue({ ...row, tools: 2, toolsPartial: true }, 'tools')).toBe('≥2');
  expect(tableValue({ ...row, tools: 0 }, 'tools')).toBe('0');
  expect(tableValue(row, 'cost', true)).toBe('90.44\n(3.44%)');
  expect(tableValue({ ...row, weeklyQuotaMixed: true }, 'cost')).toBe('90.44');
  expect(tableValue({ ...row, weeklyQuota: null }, 'cost')).toBe('90.44');
});

it('locks the shared cursor, keeps it on pointer exit and clears the detail filter on Escape', async () => {
  const dims = await open({ scope: 'platform' });
  fireEvent.click(dims.getByRole('button', { name: '模型' }));
  const grid = screen.getByRole('table', { name: '用量分布' });
  expect(within(grid).getByRole('columnheader', { name: '费用占比' })).toBeVisible();
  expect(grid.querySelector('tbody .ri-share')).toHaveTextContent('100.00%');
  const plot = screen.getByRole('slider');
  fireEvent.keyDown(plot, { key: 'Home' });
  fireEvent.keyDown(plot, { key: 'Enter' });
  fireEvent.pointerLeave(plot);
  expect(plot).toHaveTextContent('已锁定');
  expect(screen.getByRole('button', { name: /×/ })).toBeVisible();
  fireEvent.keyDown(plot, { key: 'Escape' });
  expect(plot).not.toHaveTextContent('已锁定');
  expect(screen.queryByRole('button', { name: /×/ })).toBeNull();
});

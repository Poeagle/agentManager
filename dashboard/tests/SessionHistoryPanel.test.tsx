import {calibrateServerClock,resetServerClock} from '../src/lib/display-clock';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionHistoryPanel } from '../src/components/SessionHistoryPanel';
import { api, type Project, type Session } from '../src/lib/api';

vi.mock('../src/lib/api', async (original) => {
  const actual = await original<typeof import('../src/lib/api')>();
  return { ...actual, api: { ...actual.api, codexEnvironments:{...actual.api.codexEnvironments,list:vi.fn(async()=>({environments:[{id:'native',name:'本机 Engine'}]})),quota:vi.fn()}, sessions: { ...actual.api.sessions, list: vi.fn(), queueEndedRecordDeletions: vi.fn(), output: vi.fn() },agent:{...actual.api.agent,conversation:vi.fn()} } };
});

const ended: Session = { id: 'ended', project_id: 'project', task: 'Ended task', status: 'cancelled', mode: 'session', cli_type: 'codex',
  pid: null, exit_code: null, started_at: null, completed_at: '2026-10-14T08:00:00Z', created_at: '2026-10-14T07:00:00Z' };
const active: Session = { ...ended, id: 'active', task: 'Active task', status: 'running' };
let client: QueryClient;
let records: Session[];
beforeEach(() => {
  vi.clearAllMocks();
  records = [ended, active];
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(['sessions'], { sessions: [ended, active, { ...ended, id: 'other-project', project_id: 'other' }] });
  vi.mocked(api.sessions.list).mockImplementation(async (_status, _id, _signal, view) => ({ sessions: records, view }));
  vi.mocked(api.sessions.output).mockResolvedValue({ chunks: [], hasMore: false, oldestSeq: null });
  vi.mocked(api.sessions.queueEndedRecordDeletions).mockImplementation(async (_project, ids) => {
    records = records.map(record => ids.includes(record.id) ? { ...record, record_deletion: 'pending' } : record);
    return { accepted_ids: ids, rejected_ids: [] };
  });
});
afterEach(() => client.clear());
async function mount(onOpen = vi.fn()) {
  render(<QueryClientProvider client={client}><SessionHistoryPanel projectId="project" openTabIds={new Set(['ended'])}
    displayNames={{ ended: '已关闭的会话' }} onOpen={onOpen} /></QueryClientProvider>);
  await screen.findByRole('button', { name: '删除会话 已关闭的会话' });
}

it('shows ready projects and only requests lightweight lists even with cached full records', async () => {
  const projects: Project[] = [
    { id: 'project', name: 'Project Alpha', path: '/alpha', description: null, color: '', created_at: '' },
    { id: 'other', name: 'Project Beta', path: '/beta', description: null, color: '', created_at: '' },
  ];
  const deferredBeta = Promise.withResolvers<{ sessions: Session[]; view: 'summary' }>();
  const beta = { ...ended, id: 'beta', project_id: 'other', task: 'Beta task' };
  const cached = { ...ended, content_summary: '原生对话摘要' };
  client.setQueryData(['project-sessions', 'project'], { sessions: [cached] });
  vi.mocked(api.sessions.list).mockImplementation(async (_status, id, _signal, view) => {
    if (id === 'other') return deferredBeta.promise;
    return { sessions: [ended], view };
  });
  render(<QueryClientProvider client={client}><SessionHistoryPanel projects={projects}
    openTabIds={new Set()} onOpen={vi.fn()} /></QueryClientProvider>);

  const table = screen.getByRole('table', { name: '会话历史' });
  try {
    expect(await within(table).findByRole('button', { name: ended.task, exact: true })).toBeVisible();
    expect(screen.getByText('正在加载其余项目…')).toBeVisible();
    expect(within(table).queryByText('加载中…')).not.toBeInTheDocument();
    expect(api.sessions.list).toHaveBeenCalledWith(undefined, 'project', expect.any(AbortSignal), 'summary', undefined, true);

    await act(async () => deferredBeta.resolve({ sessions: [beta], view: 'summary' }));
    expect(await within(table).findByRole('button', { name: 'Beta task', exact: true })).toBeVisible();
    expect(screen.queryByText('正在加载其余项目…')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(api.sessions.list).toHaveBeenCalledTimes(4));
    expect(vi.mocked(api.sessions.list).mock.calls.map(call => call[3])).toEqual(Array(4).fill('summary'));
    expect(client.getQueryData(['project-sessions', 'project'])).toEqual({ sessions: [cached] });
  } finally {
    deferredBeta.resolve({ sessions: [], view: 'summary' });
  }
});

it('shows lifetime usage in sortable columns without the account and handles missing data', async () => {
  records = [
    {...ended, agent_account_label:'备用账号',
      recorded_usage:{tokens:{total_tokens:1000,input_tokens:900,cached_input_tokens:450,output_tokens:100,reasoning_output_tokens:30},
        requests:2,tool_calls:3,tool_rounds:1,complete:true,cost:{amount:0.3,unit:'USD',complete:true,
          breakdown:{input:0.1,cache:0.05,output:0.15,reasoning:0.04}}}},
    active,
  ];
  await mount();
  const table = screen.getByRole('table', {name:'会话历史'});
  expect(within(table).queryByRole('columnheader', {name:'当前账号'})).not.toBeInTheDocument();
  const row = screen.getByRole('button',{name:'已关闭的会话',exact:true}).closest('tr')!;
  const cells = within(row).getAllByRole('cell');
  expect(cells.slice(2,10).map(cell=>cell.textContent)).toEqual([
    '1K (0.30)','450 (0.10)','450 (0.05)','50.00%','30 (0.04)','100 (0.15)','2','3',
  ]);
  expect(row).not.toHaveTextContent('备用账号');
  expect(api.codexEnvironments.quota).not.toHaveBeenCalled();
  const missing = screen.getByRole('button',{name:'Active task',exact:true}).closest('tr')!;
  expect(within(missing).getAllByRole('cell').slice(2,10).map(cell=>cell.textContent)).toEqual(Array(8).fill('—'));
  await userEvent.click(within(table).getByRole('button', {name:'总 Token排序'}));
  expect(within(table).getAllByRole('row')[1]).toBe(row);
});

it('separates CNY and USD amounts for lifetime usage', async () => {
  records = [{ ...ended, recorded_usage:{
    tokens:{total_tokens:100,input_tokens:90,cached_input_tokens:40,output_tokens:10},
    requests:1,tool_calls:0,tool_rounds:0,complete:true,cost:null,
    costs:[{unit:'CNY',amount:2,complete:true},{unit:'USD',amount:1,complete:true}],
  }}];
  await mount();
  const row = screen.getByRole('button',{name:'已关闭的会话',exact:true}).closest('tr')!;
  expect(within(row).getAllByRole('cell')[2]).toHaveTextContent('100 (2.00 / 1.00)');
});

describe('project session deletion', () => {
  it.each([
    [undefined, '删除失败，可重试'],
    ['归档公开对话失败（EACCES）', '归档公开对话失败（EACCES），可重试'],
  ])('shows background deletion and enables retry only after failure (%s)', async (reason, message) => {
    records = [{...ended,record_deletion:'pending'}];
    const user = userEvent.setup();
    await mount();
    expect(screen.getByText('后台删除中')).toBeVisible();
    expect(screen.getByRole('button',{name:'删除会话 已关闭的会话'})).toBeDisabled();
    expect(screen.getByRole('button',{name:'已关闭的会话',exact:true})).toBeDisabled();

    records = [{...ended,record_deletion:'failed',record_deletion_error:reason}];
    await act(async () => { await client.invalidateQueries({queryKey:['project-sessions','project']}); });
    expect(await screen.findByText(message)).toBeVisible();
    await user.click(screen.getByRole('button',{name:'删除会话 已关闭的会话'}));
    await user.click(within(screen.getByRole('dialog')).getByRole('button',{name:'删除记录',exact:true}));
    await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
  });

  it('closes bulk confirmation on queue acceptance, keeps rejected rows selected, and allows more work', async () => {
    records = [ended, active, { ...ended, id: 'second', task: 'Second task' }];
    vi.mocked(api.sessions.queueEndedRecordDeletions).mockImplementation(async () => {
      records = records.map(row => row.id === 'ended' ? { ...row, record_deletion: 'pending' } : row);
      return { accepted_ids: ['ended'], rejected_ids: ['second'] };
    });
    const user = userEvent.setup();
    await mount();
    expect(screen.getByRole('checkbox', { name: '选择会话 Active task' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '全选可删除会话' }));
    await user.click(screen.getByRole('button', { name: '批量删除 (2)' }));
    expect(api.sessions.queueEndedRecordDeletions).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '确认批量删除' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.sessions.queueEndedRecordDeletions).toHaveBeenCalledExactlyOnceWith('project', ['ended', 'second']);
    expect(await screen.findByText('后台删除中')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('1 条未提交');
    expect(screen.getByRole('checkbox', { name: '选择会话 Second task' })).toBeChecked();
    expect(screen.getByRole('button', { name: '批量删除 (1)' })).toBeEnabled();
  });

  it('keeps the bulk confirmation and selection when the queue request fails', async () => {
    vi.mocked(api.sessions.queueEndedRecordDeletions).mockRejectedValueOnce(new Error('暂时无法提交'));
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('checkbox', { name: '选择会话 已关闭的会话' }));
    await user.click(screen.getByRole('button', { name: '批量删除 (1)' }));
    const dialog = screen.getByRole('dialog', { name: '批量删除会话记录' });
    await user.click(within(dialog).getByRole('button', { name: '确认批量删除' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法提交');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.getByRole('checkbox', { name: '选择会话 已关闭的会话' })).toBeChecked();
  });
  it('opens sessions directly from a compact list and confirms before deletion', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    await mount(onOpen);
    const table = screen.getByRole('table', { name: '会话历史' });
    expect(within(table).getAllByRole('columnheader').slice(1).map(header => header.getAttribute('aria-label') || header.textContent)).toEqual([
      '会话名称', '总 Token', '输入', '缓存', '缓存命中率', '推理', '输出', '轮次', '调用', '创建时间', '最近更新', '操作',
    ]);
    expect(screen.getByRole('button', { name: '删除会话 Active task' })).toBeDisabled();
    await user.click(within(table).getByRole('button', { name: '已关闭的会话', exact: true }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(ended);
    expect(api.agent.conversation).not.toHaveBeenCalled();
    expect(api.codexEnvironments.list).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '删除会话 已关闭的会话' }));
    expect(api.sessions.queueEndedRecordDeletions).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog', { name: '删除记录' })).getByRole('button', { name: '取消' }));
    expect(api.sessions.queueEndedRecordDeletions).not.toHaveBeenCalled();
    expect(within(table).getByRole('button', { name: '删除会话 已关闭的会话' })).toBeVisible();
  });

  it('confirms the number of platform-only records and submits only those IDs in a mixed selection', async () => {
    records = [ended, {...ended, id:'old', task:'Old', platform_only_deletion:true}];
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('checkbox', {name:'全选可删除会话'}));
    await user.click(screen.getByRole('button', {name:'批量删除 (2)'}));
    const dialog = screen.getByRole('dialog', {name:'批量删除会话记录'});
    expect(dialog).toHaveTextContent('其中 1 条的 Provider 已移除');
    await user.click(within(dialog).getByRole('button', {name:'确认批量删除'}));
    await waitFor(() => expect(api.sessions.queueEndedRecordDeletions).toHaveBeenCalledExactlyOnceWith('project', ['ended','old'], ['old']));
  });

  it('closes single confirmation on acceptance and retains the pending row until cleanup', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('button', { name: '删除会话 已关闭的会话' }));
    await user.click(within(screen.getByRole('dialog', { name: '删除记录' })).getByRole('button', { name: '删除记录', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.sessions.queueEndedRecordDeletions).toHaveBeenCalledExactlyOnceWith('project', ['ended']);
    expect(await screen.findByText('已提交 1 条后台删除。')).toBeVisible();
    expect(screen.getByRole('button', { name: '删除会话 已关闭的会话' })).toBeDisabled();
    expect(screen.getByText('后台删除中')).toBeVisible();
    records = [active];
    await act(async () => { await client.invalidateQueries({ queryKey: ['project-sessions', 'project'] }); });
    await waitFor(() => expect(screen.queryByRole('button', { name: '删除会话 已关闭的会话' })).not.toBeInTheDocument());
  });

  it('keeps the single confirmation open when the record could not be accepted', async () => {
    vi.mocked(api.sessions.queueEndedRecordDeletions).mockResolvedValueOnce({ accepted_ids: [], rejected_ids: ['ended'] });
    const user = userEvent.setup();
    await mount();
    const remove = screen.getByRole('button', { name: '删除会话 已关闭的会话' });
    await user.click(remove);
    const dialog = screen.getByRole('dialog', { name: '删除记录' });
    await user.click(within(dialog).getByRole('button', { name: '删除记录', exact: true }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('未能提交这条会话记录');
    expect(screen.queryByText('后台删除中')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(remove).toBeEnabled();
  });

  it('blocks duplicate submissions and closing while pending, and preserves the row and agent on failure', async () => {
    const user = userEvent.setup();
    await mount();
    let reject!: (error: Error) => void;
    vi.mocked(api.sessions.queueEndedRecordDeletions).mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
    await user.click(screen.getByRole('button', { name: '删除会话 已关闭的会话' }));
    const dialog = screen.getByRole('dialog', { name: '删除记录' });
    await user.dblClick(within(dialog).getByRole('button', { name: '删除记录', exact: true }));
    expect(api.sessions.queueEndedRecordDeletions).toHaveBeenCalledOnce();
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(dialog).toBeVisible();
    await act(async () => reject(new Error('无法删除记录')));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('无法删除记录');
    expect(screen.getByRole('button', { name: '已关闭的会话', exact: true })).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: '删除记录', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('后台删除中')).toBeVisible();
  });
});

it('preserves creation and activity timestamps when the browser clock is skewed',async()=>{
  await mount();
  try {
    act(()=>calibrateServerClock(120000,0));
    const row=screen.getByRole('button',{name:'删除会话 已关闭的会话'}).closest('tr')!;
    expect(row).toHaveTextContent('2026-10-14 15:00');
    expect(row).toHaveTextContent('2026-10-14 16:00');
  } finally { act(resetServerClock); }
});

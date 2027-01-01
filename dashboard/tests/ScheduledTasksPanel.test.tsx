import {reading} from './metric-reading';
import * as phoneWorkspace from '../src/lib/phone-workspace';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionScheduledTasks } from '../src/components/SessionScheduledTasks';
import { ScheduledTasksPanel } from '../src/components/ScheduledTasksPanel';
import { ApiError, api, type ProgramMessage, type ScheduledTask, type Session } from '../src/lib/api';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      files: { ...actual.api.files, read: vi.fn() },
      scheduledTasks: {
        programFile: (id:string,run:string,index:number)=>'/api/scheduled-tasks/'+id+'/files/'+run+'/'+index,
        list: vi.fn(), check: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), run: vi.fn(), runs: vi.fn(), logs: vi.fn(), result: vi.fn(), agentQuota: vi.fn(),
      },
      sessions: { ...actual.api.sessions, launchModels:vi.fn(), list: vi.fn() },
      claudeEnvironments: { ...actual.api.claudeEnvironments, list: vi.fn(async()=>({environments:[]})) },
      codexEnvironments: { ...actual.api.codexEnvironments, list: vi.fn() },
    },
  };
});

const task: ScheduledTask = {
  id: 'schedule-1',
  user_id: 'user-1',
  project_id: 'project-1',
  name: '每日代码巡检',
  prompt: '检查测试状态',
  schedule_kind: 'daily',
  schedule_value: '09:30',
  timezone: 'Asia/Taipei',
  target_type: 'existing',
  target_session_id: 'session-1',
  new_mode: null,
  new_cli_type: null,
  inactive_policy: 'resume',
  daily_stop_time: null,
  enabled: 1,
  next_run_at: '2026-08-14T01:30:00.000Z',
  daily_stop_at: null,
  successful_runs: 0,
  consecutive_failures: 0,
  last_quota_remaining: null,
  stopped_at: null,
  stop_reason: null,
  last_run_at: null,
  last_status: null,
  last_error: null,
  created_at: '2026-08-13T00:00:00Z',
  updated_at: '2026-08-13T00:00:00Z',
};

const session: Session = {
  id: 'session-1', project_id: 'project-1', task: 'Review code', status: 'running', mode: 'session',
  pid: null, started_at: null, completed_at: null, exit_code: null, created_at: '2026-08-13T00:00:00Z',
};

const historicalSession: Session = {
  ...session,
  id: 'session-history',
  task: 'Old terminal',
  status: 'completed',
  created_at: '2026-07-01T00:00:00Z',
};

function renderPanel(sessionTabs: Array<{ id: string; label: string; customLabel?: string }> = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><ScheduledTasksPanel projectId="project-1" sessionTabs={sessionTabs} /></QueryClientProvider>);
  return client;
}
const editor = () => within(screen.getByRole('dialog'));

async function setText(user: ReturnType<typeof userEvent.setup>, value: string, label = '提示词') {
  await user.click(editor().getByRole('button', { name: label === 'AI 提示词' ? '编辑 AI 提示词' : '编辑' + label }));
  fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });
  await user.click(screen.getByRole('button', { name: '应用' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[{id:'native',name:'本机',enabled:true,kind:'native',allowed_user_ids:null}]});
  vi.mocked(api.sessions.launchModels).mockResolvedValue({models:[{model_id:'test-model',provider:'test',default_reasoning_effort:'high',reasoning_efforts:['high'],service_tiers:[]}]});
  vi.mocked(api.scheduledTasks.list).mockResolvedValue({ tasks: [task] });
  vi.mocked(api.scheduledTasks.runs).mockResolvedValue({ runs: [] });
  vi.mocked(api.scheduledTasks.run).mockResolvedValue({
    ok: true,
    run: {id:'run-1',status:'running',session_id:null},
  });
  vi.mocked(api.scheduledTasks.agentQuota).mockResolvedValue({
    quota: {
      usedPercent: 35, remainingPercent: 65, windowDurationMins: 10080,
      resetsAt: 1787196804, planType: 'pro', checkedAt: '2026-08-13T08:00:00Z',
    },
  });
  vi.mocked(api.sessions.list).mockResolvedValue({ sessions: [session, historicalSession] });
  vi.mocked(api.scheduledTasks.create).mockImplementation(async (input) => ({
    ok: true,
    task: { ...task, ...input, id: 'schedule-new', enabled: input.enabled ? 1 : 0 },
  }));
});

describe('ScheduledTasksPanel', () => {
  const withDaytime = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(editor().getByText('执行条件 · 无限制'));
    await user.click(editor().getByRole('button', {name:'仅在 09:00–18:00 执行'}));
  };

  it('flags existing time guards that exclude a clock without removing them', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button',{name:'新建任务'}));
    await withDaytime(user);
    fireEvent.change(editor().getByLabelText('执行时间'), {target:{value:'20:30'}});
    expect(editor().getByRole('status')).toHaveTextContent('20:30 不在执行条件允许的时段内');
    expect(editor().getByLabelText('每天停止条件 1时间')).toHaveValue('18:00');
    fireEvent.change(editor().getByLabelText('执行时间'), {target:{value:'17:00'}});
    expect(editor().queryByText(/不在执行条件/)).toBeNull();
  });

  it('keeps clock drafts across modes and saves only selected times without default interval guards', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(editor().getByLabelText('任务名称'), {target:{value:'晚间检查'}});
    const kind = editor().getByLabelText('执行周期');
    await user.selectOptions(kind, 'interval');
    await user.selectOptions(kind, 'daily');
    expect(editor().queryByLabelText('每天停止条件 1时间')).toBeNull();
    await user.click(editor().getByRole('button', { name: '添加时间' }));
    const second = editor().getByLabelText('执行时间 2');
    fireEvent.change(second, {target:{value:'09:00'}});
    expect(editor().getByRole('alert')).toHaveTextContent('重复');
    fireEvent.change(second, {target:{value:'20:30'}});
    await user.selectOptions(kind, 'weekly');
    await user.click(editor().getByRole('button', { name:'周末' }));
    await user.selectOptions(kind, 'cron');
    await user.selectOptions(kind, 'weekly');
    expect(editor().getByLabelText('每周执行时间 2')).toHaveValue('20:30');
    await setText(user, '检查');
    vi.mocked(api.scheduledTasks.list).mockImplementationOnce(() => new Promise(() => {}));
    await user.click(editor().getByRole('button', { name:'创建任务' }));
    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      schedule_kind:'weekly', schedule_value:'0,6@09:00,20:30', start_conditions:null, daily_stop_conditions:null,
    })));
    expect(await screen.findByText('晚间检查')).toBeVisible();
  });

  it('lists and creates tasks for an existing Channels session without a project', async () => {
    const channelTask = { ...task, project_id: null, name: '渠道巡检', target_session_id: 'channel-session' };
    vi.mocked(api.scheduledTasks.list).mockResolvedValue({ tasks: [channelTask] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><ScheduledTasksPanel projects={[]} channelTabs={[{
      id: 'channel', name: '总控', channel_id: null, kind: null, enabled: true, prompt: '', preferred_account: null,
      conversations: [{ id: 'chat', title: '总控会话', session_id: 'channel-session', updated_at: '', address: '', kind: 'web', can_send: true }],
    }]} /></QueryClientProvider>);
    const user = userEvent.setup();
    expect(await screen.findByRole('button', { name: '查看任务 渠道巡检' })).toBeVisible();
    expect(screen.getByText('总控会话')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    expect(editor().getByLabelText('目标 agent')).toHaveValue('channel-session');
    await user.type(editor().getByPlaceholderText('例如：每日代码巡检'), '第二个渠道任务');
    await setText(user, '检查回归结果');
    await user.click(editor().getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      project_id: null, target_type: 'existing', target_session_id: 'channel-session',
    })));
  });

  it('uses declared providers for a new engine and clears previous model settings', async () => {
    const user = userEvent.setup();
    const client = renderPanel();
    const provider = {id:'sample:account',name:'Authorized',models:['m'],defaultModel:'m',reasoning_efforts:{m:['low','high']}};
    const agents = ['one','two'].map(id => ({id, label:id, project_default:id==='two', capabilities:{launch:true}, launch_providers:[provider]}));
    client.setQueryData(['projects'], {projects:[{id:'project-1',agent_catalog:agents}]});
    await screen.findByText('每日代码巡检');
    await user.click(screen.getByRole('button',{name:'新建任务'}));
    expect(editor().getByLabelText('Agent 类型')).toHaveValue('two');
    await user.selectOptions(editor().getByLabelText('Agent 类型'),'one');
    await user.selectOptions(editor().getByLabelText('Engine'),provider.id);
    await user.selectOptions(editor().getByLabelText('模型'),JSON.stringify(['m','']));
    await user.selectOptions(editor().getByLabelText('推理强度'),'high');
    await user.selectOptions(editor().getByLabelText('Agent 类型'),'two');
    expect(editor().getByLabelText('Engine')).toHaveValue('');
    expect(editor().queryByLabelText('推理强度')).toBeNull();
    await user.selectOptions(editor().getByLabelText('Engine'),provider.id);
    await user.type(editor().getByPlaceholderText('例如：每日代码巡检'),'授权账号');
    await setText(user,'执行检查');
    await user.click(editor().getByRole('button',{name:'创建任务'}));
    await waitFor(()=>expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      new_cli_type:'two',new_environment_id:provider.id,new_model_preference:null,
    })));
  });

  it('saves the selected engine, model and reasoning effort for a new Codex session', async () => {
    vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[{id:'native',name:'本机',enabled:true,kind:'native',allowed_user_ids:null}]});
    vi.mocked(api.sessions.launchModels).mockResolvedValue({models:[{model_id:'test-model',provider:'test',default_reasoning_effort:'high',reasoning_efforts:['high'],service_tiers:[]}]});
    const user=userEvent.setup(); renderPanel();
    await screen.findByText('每日代码巡检');
    await user.click(screen.getByRole('button',{name:'新建任务'}));
    await user.selectOptions(editor().getByLabelText('Agent 类型'),'codex');
    await user.selectOptions(await editor().findByLabelText('Engine'),'native');
    await user.selectOptions(await editor().findByLabelText('模型'),JSON.stringify(['test-model','test']));
    await user.type(editor().getByPlaceholderText('例如：每日代码巡检'),'Codex 任务');
    await setText(user, '执行检查');
    await user.click(editor().getByRole('button',{name:'创建任务'}));
    await waitFor(()=>expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({new_environment_id:'native',new_model_preference:{model:'test-model',provider:'test',effort:'high'}})));
  });

  it('shows the next run and can execute a task immediately', async () => {
    const user = userEvent.setup();
    renderPanel();

    expect(await screen.findByText('每日代码巡检')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: '定时任务列表' })).toBeVisible();
    expect(screen.queryByLabelText('任务运行情况')).not.toBeInTheDocument();
    expect(screen.getByText(/每天 09:30/)).toBeInTheDocument();
    await user.click(screen.getByTitle('立即执行'));
    await waitFor(() => expect(api.scheduledTasks.run).toHaveBeenCalledWith('schedule-1', true));
  });

  it.each([
    '目标 agent 正在执行或等待交互，跳过本次发送',
    '目标 agent 已有排队消息，跳过本次发送',
  ])('keeps a manual skip in run history without showing a warning (%s)', async (reason) => {
    vi.mocked(api.scheduledTasks.run).mockResolvedValueOnce({ok:true,run:{id:'busy-skip',status:'running',session_id:null}});
    vi.mocked(api.scheduledTasks.runs).mockResolvedValue({ runs: [{
      id: 'busy-skip', task_id: task.id, trigger: 'manual', scheduled_for: task.next_run_at!, status: 'skipped',
      session_id: null, error: reason, started_at: '2026-10-13T01:30:00Z', completed_at: '2026-10-13T01:30:01Z',
    }] });
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText(task.name);
    const run = screen.getByTitle('立即执行');
    await user.click(run);
    await waitFor(() => expect(api.scheduledTasks.list).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await screen.findByText(`已跳过 · ${reason}`)).toBeVisible();

    await user.click(screen.getByRole('button', { name: `查看任务 ${task.name}` }));
    await user.click(editor().getByRole('tab', { name: '执行记录' }));
    const table = await screen.findByRole('table', { name: '定时任务执行记录' });
    expect(await within(table).findByText('已跳过')).toBeVisible();
    expect(within(table).getByText(reason)).toBeVisible();
  });

  it('still shows a send failure for a manual run that could not read history', async () => {
    const reason = '无法读取原会话历史，简要压缩未执行';
    vi.mocked(api.scheduledTasks.run).mockRejectedValueOnce(new ApiError(reason, 409));
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText(task.name);
    await user.click(screen.getByTitle('立即执行'));
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
  });

  it('reconciles the task list once when a push arrives before the create receipt', async()=>{
    const {connectStream,setQueryClient}=await import('../src/lib/websocket');
    let socket!: {onmessage?:(evt:{data:string})=>void};
    vi.stubGlobal('WebSocket',class {readyState=3;close(){} constructor(){socket=this as typeof socket;}});
    const user=userEvent.setup();
    const client=renderPanel();
    try {
      setQueryClient(client);
      connectStream();
      await screen.findByText('每日代码巡检');
      await user.click(screen.getByRole('button',{name:'新建任务'}));
      await user.type(editor().getByPlaceholderText('例如：每日代码巡检'),'保存测试');
      await setText(user,'运行测试');
      const create=vi.mocked(api.scheduledTasks.create).getMockImplementation()!;
      vi.mocked(api.scheduledTasks.create).mockImplementationOnce(input=>{
        socket.onmessage?.({data:JSON.stringify({type:'scheduled-task.changed'})});
        return create(input);
      });
      vi.mocked(api.scheduledTasks.list).mockClear();
      await user.click(screen.getByRole('button',{name:'创建任务'}));
      await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
      expect(api.scheduledTasks.list).toHaveBeenCalledTimes(1);
    } finally {vi.unstubAllGlobals();client.clear();}
  });

  it('locks the draft during submission and keeps it available on failure', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(api.scheduledTasks.create).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('每日代码巡检');
    await user.click(screen.getByRole('button', {name:'新建任务'}));
    const name = editor().getByPlaceholderText('例如：每日代码巡检');
    await user.type(name, '并发保护');
    await setText(user, '保留草稿');
    const submit = screen.getByRole('button', {name:'创建任务'});
    await user.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    expect(name).toBeDisabled();
    await user.click(submit);
    await user.keyboard('{Escape}');
    expect(api.scheduledTasks.create).toHaveBeenCalledTimes(1);
    reject(new Error('保存暂时失败'));
    expect(await screen.findByText('保存暂时失败')).toBeVisible();
    expect(name).toHaveValue('并发保护');
    expect(name).toBeEnabled();
  });

  it('creates a new server-side session schedule with the entered prompt', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('每日代码巡检');

    await user.click(screen.getByRole('button', { name: '新建任务' }));
    await user.type(editor().getByPlaceholderText('例如：每日代码巡检'), '夜间测试');
    await setText(user, '运行完整测试并总结失败项');
    await user.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      project_id: 'project-1',
      name: '夜间测试',
      prompt: '运行完整测试并总结失败项',
      target_type: 'new',
      new_mode: 'session',
      schedule_kind: 'daily',
      schedule_value: '09:00',
      daily_start_time: null,
      daily_end_time: null,
      start_conditions: null, daily_stop_conditions: null,
      condition_unmet_policy: 'skip',
    })));
  });

  it('uses the visible tab name when selecting an existing target', async () => {
    const user = userEvent.setup();
    renderPanel([{ id: session.id, label: 'Session 1', customLabel: '代码巡检主会话' }]);

    await screen.findByText('每日代码巡检');
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    await user.selectOptions(screen.getByLabelText('发送到'), 'existing');
    expect(screen.getByRole('option', { name: '代码巡检主会话 · Session · running' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Old terminal/ })).not.toBeInTheDocument();
  });

  it('keeps daily pauses separate from optional permanent limits and shows Codex quota', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('每日代码巡检');

    await user.click(screen.getByRole('button', { name: '新建任务' }));
    await user.selectOptions(screen.getByLabelText('Agent 类型'), 'codex');
    await user.selectOptions(await screen.findByLabelText('Engine'), 'native');
    await user.selectOptions(await screen.findByLabelText('模型'), JSON.stringify(['test-model','test']));
    await withDaytime(user);
    await user.click(screen.getByText('任务截止 · 无限制'));
    const addCondition = screen.getByRole('button', { name: '添加停止条件' });
    await user.click(addCondition);
    await user.selectOptions(screen.getByLabelText('停止条件 1'), 'success_count');
    await user.clear(screen.getByLabelText('成功派发次数'));
    await user.type(screen.getByLabelText('成功派发次数'), '2');
    await user.click(addCondition);
    await user.selectOptions(screen.getByLabelText('停止条件 2'), 'failure_count');
    await user.clear(screen.getByLabelText('连续失败次数'));
    await user.type(screen.getByLabelText('连续失败次数'), '3');
    await user.click(addCondition);
    await user.selectOptions(screen.getByLabelText('停止条件 3'), 'quota_floor');
    expect(await screen.findByText(reading('65%'))).toBeInTheDocument();
    await user.clear(screen.getByLabelText('周额度下限'));
    await user.type(screen.getByLabelText('周额度下限'), '20');
    fireEvent.change(screen.getByLabelText('每天停止条件 1时间'), { target: { value: '18:30' } });
    await user.type(screen.getByPlaceholderText('例如：每日代码巡检'), '受保护任务');
    await setText(user, '继续工作');
    await user.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      new_cli_type: 'codex',
      max_successful_runs: 2,
      max_consecutive_failures: 3,
      quota_remaining_below: 20,
      daily_stop_time: null,
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:30' }] },
    })));
  });

  it('edits in a centered dialog while keeping the task list behind it', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('每日代码巡检');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `查看任务 ${task.name}` }));
    expect(screen.getByRole('dialog', { name: '编辑定时任务' })).toBeVisible();
    expect(screen.getByText('任务列表')).toBeInTheDocument();
    expect(editor().getByLabelText('任务名称')).toHaveValue(task.name);
    expect(api.scheduledTasks.runs).not.toHaveBeenCalled();
    await setText(user, '未保存的草稿');
    await user.click(editor().getByRole('tab', { name: '执行记录' }));
    expect(editor().getByLabelText('任务运行情况')).toBeVisible();
    await user.keyboard('{ArrowLeft}');
    expect(editor().getByText('未保存的草稿')).toBeVisible();
    await user.keyboard('{Home}');
    await user.selectOptions(editor().getByLabelText('执行周期'), 'interval');
    expect(editor().queryByLabelText('限定每天执行时段')).not.toBeInTheDocument();
    await user.click(editor().getByText('执行条件 · 无限制'));
    expect(editor().getByText('不限制开始条件，按周期执行。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '关闭编辑定时任务' }));
    expect(screen.getByLabelText('定时任务展示')).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('saves daily conditions in the single execution configuration area', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText(task.name);
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    await user.type(editor().getByLabelText('任务名称'), '白天巡检');
    await setText(user, '继续检查');
    await user.selectOptions(editor().getByLabelText('执行周期'), 'interval');
    await withDaytime(user);
    await user.clear(editor().getByLabelText('执行间隔'));
    await user.type(editor().getByLabelText('执行间隔'), '30');
    await user.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      daily_start_time: null, daily_end_time: null, schedule_value: '30', daily_stop_time: null,
      start_conditions: { operator: 'and', conditions: [{ type: 'time_after', value: '09:00' }] },
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:00' }] },
      condition_unmet_policy: 'skip',
    })));
    await waitFor(() => expect(screen.getByLabelText('定时任务展示')).toBeVisible());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('supports mixed AND/OR groups and preserves them on save', async () => {
    const user = userEvent.setup();
    renderPanel([{ id: session.id, label: '巡检' }]);
    await screen.findByText(task.name);
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    await user.selectOptions(editor().getByLabelText('发送到'), 'existing');
    await user.selectOptions(editor().getByLabelText('目标 agent'), session.id);
    await withDaytime(user);
    await user.click(editor().getByRole('button', { name: '每次开始条件添加分组' }));
    await user.click(editor().getByRole('button', { name: '每次开始条件 2分组添加条件' }));
    await user.selectOptions(editor().getByLabelText('每次开始条件 2分组 2'), 'weekday');
    const operator = (name: string) => editor().getByRole('button', { name });
    await user.click(operator('每次开始条件连接方式'));
    expect(operator('每次开始条件组合方式')).toHaveTextContent('或');
    await user.click(operator('每次开始条件 2分组组合方式'));
    expect(operator('每次开始条件 2分组连接方式')).toHaveTextContent('且');
    expect(operator('每次开始条件连接方式')).toHaveTextContent('或');
    await user.click(operator('每天停止条件组合方式'));
    expect(operator('每天停止条件组合方式')).toHaveTextContent('且');
    await user.type(editor().getByLabelText('任务名称'), '条件巡检');
    await setText(user, '继续检查');
    await user.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      condition_unmet_policy: 'skip',
      start_conditions: { operator: 'or', conditions: [
        { type: 'time_after', value: '09:00' },
        { operator: 'and', conditions: [{ type: 'target_idle', value: true }, { type: 'weekday', value: 'workday' }] },
      ] },
    })));
  });

  it('shows execution time, status and result in the execution history tab', async () => {
    vi.mocked(api.scheduledTasks.runs).mockResolvedValue({ runs: [{
      id: 'skip', task_id: task.id, trigger: 'scheduled', scheduled_for: task.next_run_at!, status: 'skipped',
      session_id: session.id, error: 'agent 仍忙，跳过本次', started_at: '2026-10-13T01:30:00Z', completed_at: '2026-10-13T01:30:01Z',
    }, {
      id: 'queued', task_id: task.id, trigger: 'scheduled', scheduled_for: task.next_run_at!, status: 'queued',
      session_id: session.id, error: null, started_at: '2026-10-14T01:30:00Z', completed_at: '2026-10-14T01:30:01Z',
    }] });
    const user = userEvent.setup();
    renderPanel([{ id: session.id, label: '巡检' }]);
    await user.click(await screen.findByRole('button', { name: `查看任务 ${task.name}` }));
    await user.click(editor().getByRole('tab', { name: '执行记录' }));
    const table = await screen.findByRole('table', { name: '定时任务执行记录' });
    const save = screen.getByRole('button', { name: '保存更改' });
    expect(save.closest('header')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '保存更改' })).toHaveLength(1);
    expect(within(table).getByRole('columnheader', { name: '执行时间' })).toBeVisible();
    expect(await within(table).findByText('已跳过')).toBeVisible();
    expect(within(table).getByText('agent 仍忙，跳过本次')).toBeVisible();
    expect(within(table).getByText('已排队')).toBeVisible();
    expect(within(table).getByText('提交时已加入后续消息队列')).toBeVisible();
    expect(editor().queryByRole('textbox', { name: '提示词' })).toBeNull();
  });
});

describe('SessionScheduledTasks', () => {
  function renderSession(canManage: boolean) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}>
      <SessionScheduledTasks session={session} projectPath="/demo" canManage={canManage} onNavigate={() => {}} />
    </QueryClientProvider>);
  }

  it('keeps focus and blocks a second launch while waiting for the run receipt', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(api.scheduledTasks.run).mockImplementationOnce(async () => {
      await pending;
      return {ok:true, run:{id:'manual',status:'success',session_id:session.id}};
    });
    const user = userEvent.setup();
    renderSession(true);
    await user.click(screen.getByRole('button', {name:'定时任务'}));
    const run = await screen.findByRole('button', {name:'立即执行 '+task.name});
    await user.click(run);
    expect(run).toHaveFocus();
    expect(run).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(api.scheduledTasks.run).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(run).toHaveAttribute('aria-disabled', 'false'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('pastes clock lists and creates an independent paused copy with a fresh history', async () => {
    const user = userEvent.setup();
    renderSession(true);
    await user.click(screen.getByRole('button', {name:'定时任务'}));
    await user.click(await screen.findByRole('button', {name:'复制 '+task.name}));
    expect(editor().getByLabelText('启用')).not.toBeChecked();
    expect(editor().queryByRole('tab', {name:'执行记录'})).toBeNull();
    const clock = editor().getByLabelText('执行时间');
    await user.click(clock);
    await user.paste('17:00、9:00，1330 22:00');
    await user.click(editor().getByRole('button',{name:'删除时间 4'}));
    await user.click(editor().getByRole('button',{name:'创建任务'}));
    await waitFor(() => expect(api.scheduledTasks.create).toHaveBeenCalledWith(expect.objectContaining({
      enabled:false, schedule_value:'09:00,13:30,17:00', prompt: task.prompt, target_session_id: session.id,
    })));
    expect(api.scheduledTasks.update).not.toHaveBeenCalled();
  });

  it('does not fall back to an unscoped file request when script access is denied', async () => {
    vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[{...task,program:{runtime:'python',script:'check.py'}}]});
    vi.mocked(api.files.read).mockRejectedValueOnce(new ApiError('无权读取文件',403));
    const user = userEvent.setup();
    renderSession(true);
    await user.click(screen.getByRole('button', {name:'定时任务'}));
    const view = await screen.findByRole('button', {name:'编辑 ' + task.name});
    expect(screen.getByRole('button',{name:'新建定时任务'}).closest('header')).toBeTruthy();
    expect(screen.queryByRole('button',{name:/查看脚本/})).toBeNull();
    expect(view.closest('tr')?.querySelector('td')?.textContent).toBe(task.name);
    await user.click(view);
    await user.click(await screen.findByRole('button', {name:/查看脚本/}));
    expect(await screen.findByRole('alert')).toHaveTextContent('无权读取文件');
    expect(api.files.read).toHaveBeenCalledTimes(1);
    expect(api.files.read).toHaveBeenCalledWith('/demo/check.py','project-1',expect.anything());
  });

  it('reads a project script only on demand and never runs it when previewing', async () => {
    const item = {...task, program:{runtime:'python' as const, script:'jobs/test.py'}};
    vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[item]});
    vi.mocked(api.files.read).mockResolvedValue({path:'/demo/jobs/test.py',content:'print(42)',extension:'py',size:9});
    const user = userEvent.setup();
    renderSession(true);
    await user.click(screen.getByRole('button', {name:'定时任务'}));
    await user.click(await screen.findByRole('button', {name:'编辑 ' + task.name}));
    expect(api.files.read).not.toHaveBeenCalled();
    await user.click(editor().getByRole('button', {name:/查看脚本.*jobs/}));
    expect(await screen.findByText('print(42)')).toBeVisible();
    expect(api.files.read).toHaveBeenCalledWith('/demo/jobs/test.py', 'project-1', expect.anything());
    expect(api.scheduledTasks.run).not.toHaveBeenCalled();
  });

  it('keeps the draft on save failure and cancels back to the task row with focus', async () => {
    vi.mocked(api.scheduledTasks.update).mockRejectedValueOnce(new ApiError('任务暂时无法保存', 400));
    const user = userEvent.setup();
    renderSession(true);
    await user.click(screen.getByRole('button', { name: '定时任务' }));
    const editButton = () => screen.getByRole('button', { name: `编辑 ${task.name}` });
    await user.click(await screen.findByRole('button', { name: `编辑 ${task.name}` }));
    await user.clear(editor().getByLabelText('任务名称'));
    await user.type(editor().getByLabelText('任务名称'), '新的巡检任务');
    await user.click(editor().getByRole('button', { name: '保存更改' }));
    expect(await editor().findByRole('alert')).toHaveTextContent('任务暂时无法保存');
    expect(editor().getByLabelText('任务名称')).toHaveValue('新的巡检任务');
    const patch = vi.mocked(api.scheduledTasks.update).mock.calls[0]?.[1];
    expect(patch).toMatchObject({ name: '新的巡检任务' });
    expect(patch).not.toHaveProperty('target_session_id');
    expect(patch).not.toHaveProperty('enabled');
    expect(patch).not.toHaveProperty('start_conditions');
    await user.click(editor().getByRole('button', { name: '取消' }));
    expect(editButton()).toHaveFocus();
    expect(editor().getByText(task.name)).toBeVisible();
  });

  it('distinguishes failed program runs with the same exit code and falls back to the error', async () => {
    const { ProgramHistory } = await import('../src/components/ProgramResults');
    const client = new QueryClient();
    const summaries = ['Working tree has local changes', 'Local commits ahead', '   '];
    vi.mocked(api.scheduledTasks.runs).mockResolvedValue({
      runs: summaries.map((summary, index) => ({
        ...runDetail, id: String(index), status: 'failed' as const, summary, error: '程序退出码 1',
      })),
    });
    render(<QueryClientProvider client={client}><ProgramHistory taskId={task.id} name={task.name} /></QueryClientProvider>);
    const table = within(screen.getByRole('table', { name: '定时任务执行记录' }));
    expect(await table.findByText('Working tree has local changes')).toBeVisible();
    expect(table.getByText('Local commits ahead')).toBeVisible();
    expect(table.getByText('程序退出码 1')).toBeVisible();
  });

  it('lists program runs as a table and reads details only for the selected run',async()=>{
    const user=userEvent.setup();
    vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[{...task,program:{runtime:'python',script:'job.py'}}]});
    vi.mocked(api.scheduledTasks.runs).mockResolvedValue({runs:[{
      id:'observed',task_id:task.id,started_at:task.created_at,scheduled_for:task.created_at,
      completed_at:'2026-08-13T00:00:03.000Z',finished:'2026-08-13T00:00:03.000Z',
      session_id:session.id,status:'success',trigger:'manual',summary:'归档成功',error:null,
    }]});
    renderSession(true);
    await user.click(screen.getByRole('button',{name:'定时任务'}));
    await user.click(await screen.findByRole('button',{name:'编辑 '+task.name}));
    await user.click(editor().getByRole('tab',{name:'执行记录'}));
    const table=within(await screen.findByRole('table',{name:'定时任务执行记录'}));
    expect(table.getByText('归档成功')).toBeVisible();
    expect(table.getByRole('cell',{name:'手动执行'})).toBeVisible();
    expect(api.scheduledTasks.result).not.toHaveBeenCalled();
    vi.mocked(api.scheduledTasks.result).mockResolvedValueOnce({runs:[]});
    await user.click(table.getByRole('button',{name:/查看/}));
    expect(api.scheduledTasks.result).toHaveBeenCalledWith(task.id,'observed');
  });

  it('keeps drafts and the selected node across settings, workflow and history and reveals a missing stage',async()=>{
    const user=userEvent.setup();
    vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[{...task,program:{runtime:'workflow',steps:[
      {name:'采集',runtime:'python',source:'print(1)'},{name:'归纳',runtime:'ai',prompt:'汇报结果'}
    ]}}]});
    renderSession(true);
    await user.click(screen.getByRole('button',{name:'定时任务'}));
    const edit = await screen.findByRole('button',{name:'编辑 '+task.name});
    expect(screen.getByRole('button',{name:'查看 '+task.name})).toBeVisible();
    await user.click(edit);
    expect(editor().getAllByRole('tab').map(el=>el.textContent)).toEqual(['基本设置','任务编排','执行记录']);
    await user.click(editor().getByRole('tab',{name:'任务编排'}));
    expect(editor().queryByLabelText('程序代码')).toBeNull();
    const code = editor().getByRole('button',{name:'编辑代码'});
    await user.click(code);
    const text = screen.getByRole('textbox',{name:'程序代码'});
    expect(text).toHaveValue('print(1)');
    await user.clear(text);
    await user.keyboard('{Escape}');
    expect(code).toHaveFocus();
    await user.click(code);
    expect(screen.getByLabelText('程序代码')).toHaveValue('print(1)');
    await user.click(screen.getByRole('button',{name:'应用'}));
    await user.click(editor().getByRole('button',{name:/2 · 归纳/}));
    await setText(user, '汇报结果并解释', 'AI 提示词');
    await user.click(editor().getByRole('tab',{name:'执行记录'}));
    await user.keyboard('{ArrowLeft}');
    expect(editor().getByText('汇报结果并解释')).toBeVisible();
    await setText(user, '', 'AI 提示词');
    await user.click(within(editor().getByRole('group',{name:'选择阶段'})).getByRole('button',{name:/1 · 采集/}));
    await user.click(editor().getByRole('tab',{name:'基本设置'}));
    await user.click(editor().getByRole('button',{name:'保存更改'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('第 2 阶段');
    expect(editor().getByRole('button',{name:'编辑 AI 提示词'})).toBeVisible();
    expect(api.scheduledTasks.update).not.toHaveBeenCalled();
  });

  it('keeps viewing available in a read-only session', async () => {
    const user = userEvent.setup();
    renderSession(false);
    await user.click(screen.getByRole('button', { name: '定时任务' }));
    expect(await editor().findByRole('button', { name: `查看 ${task.name}` })).toBeVisible();
    expect(editor().queryByRole('button', { name: `编辑 ${task.name}` })).not.toBeInTheDocument();
    await user.click(editor().getByRole('button',{name:'查看 '+task.name}));
    await user.click(editor().getByRole('tab',{name:'执行记录'}));
    expect(await screen.findByRole('table',{name:'定时任务执行记录'})).toBeVisible();
    expect(editor().queryByRole('button',{name:'立即执行'})).toBeNull();
  });
});

it('creates an independent program with an explicit analysis rule and result policy', async () => {
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SessionScheduledTasks session={session} canManage onNavigate={() => {}} />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole('button', { name: '定时任务' }));
  await user.click(await screen.findByRole('button', { name: '新建定时任务' }));
  await user.type(editor().getByLabelText('任务名称'), '数据检查');
  await user.selectOptions(editor().getByLabelText('执行方式'), 'program');
  await user.type(editor().getByLabelText('脚本文件'), 'check.py');
  expect(editor().getByLabelText('平台 API')).toHaveValue('off');
  await user.selectOptions(editor().getByLabelText('平台 API'),'write');
  await user.selectOptions(editor().getByLabelText('执行方式'), 'workflow');
  await user.click(editor().getByRole('tab',{name:'任务编排'}));
  expect(editor().getByRole('tab',{name:'任务编排'})).toHaveAttribute('aria-selected','true');
  expect(editor().getByLabelText('脚本文件')).toHaveValue('check.py');
  expect(editor().getByLabelText('平台 API')).toHaveValue('write');
  await user.click(editor().getByRole('tab',{name:'基本设置'}));
  await user.selectOptions(editor().getByLabelText('执行方式'), 'program');
  expect(editor().getByLabelText('脚本文件')).toHaveValue('check.py');
  expect(editor().getByLabelText('平台 API')).toHaveValue('write');
  expect(editor().queryByLabelText('对话展示')).toBeNull();
  await user.selectOptions(editor().getByLabelText('交给 AI 分析'), 'signal');
  await setText(user, '分析异常', '分析提示词');
  await user.click(editor().getByRole('button', { name: '创建任务' }));
  expect(api.scheduledTasks.create).toHaveBeenCalledWith(
    expect.objectContaining({
      name: '数据检查',
      target_type: 'existing',
      target_session_id: session.id,
      project_id: session.project_id,
      prompt: '分析异常',
      program: expect.objectContaining({ script: 'check.py', analyze: 'signal', platform_api: true }),
    }),
  );
});

it('displays program blocks, keeps log details collapsed and quotes the exact run without running it again', async () => {
  const { ProgramCard } = await import('../src/components/ProgramResults');
  const onQuote = vi.fn(),
    client = new QueryClient();
  const run = {
    id: 'run-6',
    task_id: 'task-3',
    name: '行情',
    published_at: task.created_at,
    started_at: task.created_at,
    finished: task.created_at,
    status: 'success' as const,
    result: {
      summary: '摘要',
      level: 'info',
      duration_ms: 34,
      exit_code: 0,
      content: [
        { type: 'image' as const, index: 1, name: '趋势图.png' },
        { type: 'file' as const, index: 0, name: '日报.pdf' },
        { type: 'markdown' as const, text: '**结论**' },
        { type: 'text' as const, text: '普通文本' },
        { type: 'code' as const, text: 'print(1)' },
        { type: 'log' as const, text: '详细日志' },
        { type: 'metrics' as const, items: [{ label: '价格', value: 23, unit: '元' }] },
        { type: 'chart' as const, labels: ['一', '二'], values: [1, 2] },
      ],
    },
  };
  render(
    <QueryClientProvider client={client}>
      <ProgramCard run={run} manage={false} onQuote={onQuote} />
    </QueryClientProvider>,
  );
  vi.mocked(api.scheduledTasks.result).mockResolvedValue({runs:[{...runDetail,...run}]});
  expect(screen.queryByText('结论')).toBeNull();
  fireEvent.click(screen.getByText('行情'));
  expect((await screen.findByText('结论')).tagName).toBe('STRONG');
  expect(screen.getByAltText('趋势图.png')).toHaveAttribute('src', '/api/scheduled-tasks/task-3/files/run-6/1');
  expect(screen.getByText('下载 日报.pdf')).toHaveAttribute('download', '日报.pdf');
  expect(screen.getByText('普通文本')).toBeVisible();
  expect(screen.getByText('print(1)')).toBeVisible();
  expect(screen.getByText('详细日志')).not.toBeVisible();
  expect(screen.getByText('23 元')).toBeVisible();
  fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } });
  expect(screen.getByText('2')).toBeVisible();
  expect(screen.queryByText('重新执行')).not.toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('dialog')).getByText('交给 AI 分析'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(onQuote).toHaveBeenCalledWith(expect.stringContaining('task_id=task-3 run_id=run-6'));
  expect(api.scheduledTasks.run).not.toHaveBeenCalled();
});

const programRun = {
  id: 'run-log',
  task_id: task.id,
  name: '待办检查',
  published_at: task.created_at,
  started_at: task.created_at,
  finished: task.created_at,
  status: 'success' as const,
  result: {
    summary: '待办 2 项',
    level: 'warning',
    duration_ms: 34,
    exit_code: 0,
    content: [
      { type: 'markdown' as const, text: '**需要跟进**' },
      { type: 'chart' as const, labels: ['周一', '周二'], values: [1, 2] },
    ],
  },
};
const runDetail = {
  ...programRun, trigger: 'manual' as const, scheduled_for: task.created_at, session_id: session.id,
  error: null, completed_at: task.created_at, stdout: JSON.stringify(programRun.result), stderr: '',
};

async function renderResult(run: ProgramMessage = programRun) {
  const { ProgramCard } = await import('../src/components/ProgramResults');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ProgramCard run={run} manage /></QueryClientProvider>);
  return userEvent.setup();
}

it('opens live logs from task history and isolates parallel workflow stages',async()=>{
  const {ProgramHistory}=await import('../src/components/ProgramResults');
  const user=userEvent.setup();
  const running={...runDetail,status:'running' as const,finished:'',result:{...runDetail.result,
    steps:['准备','同步'].map(name=>({name,status:'running' as const,runtime:'python' as const,depends_on:[]}))}};
  vi.mocked(api.scheduledTasks.runs).mockResolvedValue({runs:[running]});
  vi.mocked(api.scheduledTasks.result).mockResolvedValue({runs:[running]});
  vi.mocked(api.scheduledTasks.logs).mockImplementation(async(_task,_run,stage)=>({
    entries:[{seq:1,at:1,stream:'stdout',text:'分支 '+stage}],first:1,next:1,more:false,truncated:false,reset:false,
  }));
  render(<QueryClientProvider client={new QueryClient()}><ProgramHistory taskId={task.id} name={task.name}/></QueryClientProvider>);
  await user.click(await screen.findByText('实时日志'));
  const log=within(await screen.findByRole('dialog'));
  expect(await log.findByText('分支 1')).toBeVisible();
  await user.click(log.getByRole('button',{name:/同步/}));
  expect(await log.findByText('分支 2')).toBeVisible();
  expect(log.queryByText('分支 1')).toBeNull();
});

it('opens running output immediately, follows pages and stops reading on close', async () => {
  const run = {...runDetail,status:'running' as const,finished:''};
  vi.mocked(api.scheduledTasks.result).mockResolvedValue({runs:[run]});
  const page={first:1,reset:false,truncated:false};
  vi.mocked(api.scheduledTasks.logs).mockResolvedValueOnce({...page,next:1,more:true,
    entries:[{seq:1,stream:'stdout',at:1,text:'下载开始'}]}).mockResolvedValueOnce({...page,next:2,more:false,
    entries:[{seq:2,stream:'stderr',at:2,text:'正在重试'}]});
  const user=await renderResult(run);
  await user.click(screen.getByRole('button',{name:/查看执行详情/}));
  const log=within(screen.getByRole('dialog'));
  const output=await log.findByRole('log');
  await waitFor(()=>expect(output).toHaveTextContent('正在重试'));
  expect(output).toHaveTextContent('下载开始');
  const call=vi.mocked(api.scheduledTasks.logs).mock.calls.at(-1)!;
  expect(call.slice(0,4)).toEqual([run.task_id,run.id,0,1]);
  await user.click(log.getByRole('button',{name:'暂停滚动'}));
  expect(log.getByRole('button',{name:'跳到最新'})).toBeVisible();
  await user.keyboard('{Escape}');
  expect(call[4].aborted).toBe(true);
});

it('distinguishes a manual plain report from a business verdict in the card and log', async () => {
  const summary = '环境检查：两项不可读';
  const run = { ...runDetail, stdout: summary, result: {
    ...runDetail.result, summary, level: 'info', content: [],
  } };
  vi.mocked(api.scheduledTasks.result).mockResolvedValue({ runs: [run] });
  const user = await renderResult(run);
  const card = screen.getByRole('article', { name: '程序结果 待办检查' });
  expect(card).toHaveTextContent('手动执行');
  expect(card).toHaveTextContent('业务未判定');
  expect(card).not.toHaveTextContent(/连续检查|正常.*次|异常.*次/);
  await user.click(within(card).getByRole('button', { name: /手动执行.*业务未判定/ }));
  const log = within(screen.getByRole('dialog'));
  expect(await log.findByText(summary)).toBeVisible();
  expect(log.getByText('执行成功')).toBeVisible();
  expect(log.getByText(/业务未判定/)).toBeVisible();
});

it.each([
  ['success', 'success', '执行成功'],
  ['success', 'warning', '发现异常'],
  ['success', 'error', '发现异常'],
  ['failed', 'error', '执行失败'],
  ['stopped', 'info', '已停止'],
] as const)('keeps scheduled %s / %s separate from unclassified runs', async (status, level, state) => {
  await renderResult({ ...programRun, status, trigger: 'scheduled', result: {
    ...programRun.result, level, exit_code: status === 'failed' ? 1 : 0,
  } });
  const card = screen.getByRole('article');
  expect(within(card).getByRole('img', { name: state })).toBeVisible();
  expect(card).not.toHaveTextContent(/手动执行|业务未判定|正常.*次|异常.*次/);
});

it('shows one restart reason and keeps the receipt visible without replaying a scheduled program', async () => {
  const reason = '服务重启，程序结果待确认';
  const run = {
    ...runDetail, trigger: 'scheduled' as const, status: 'unknown' as const, error: reason, stdout: '',
    result: { ...runDetail.result, summary: reason, failure: reason, level: 'error', exit_code: null, content: [] },
  };
  vi.mocked(api.scheduledTasks.result).mockResolvedValue({ runs: [run] });
  const user = await renderResult(run);
  const card = within(screen.getByRole('article'));
  await user.click(card.getByRole('button', { name: /查看执行详情.*结果待确认/ }));
  const log = within(screen.getByRole('dialog'));
  expect(await log.findByText('执行结果')).toBeVisible();
  expect(log.getAllByText(reason)).toHaveLength(1);
  expect(log.queryByText('手动停止')).toBeNull();
  await user.click(log.getByRole('button', { name: '原始输出' }));
  expect(log.getByText(reason)).toBeVisible();
  expect(api.scheduledTasks.run).not.toHaveBeenCalled();
});

it('opens one run in a dialog with rendered output first and raw stdout on demand', async () => {
  vi.mocked(api.scheduledTasks.result).mockResolvedValue({ runs: [runDetail] });
  const user = await renderResult();
  expect(api.scheduledTasks.result).not.toHaveBeenCalled();
  const card = within(screen.getByRole('article', { name: '程序结果 待办检查' }));
  expect(card.getAllByRole('button')).toHaveLength(1);
  expect(card.queryByText(programRun.result.summary)).toBeNull();
  expect(card.queryByText('重新执行')).toBeNull();
  const trigger = card.getByRole('button', { name: /查看执行详情 待办检查/ });
  await user.click(trigger);
  const log = within(screen.getByRole('dialog', { name: '执行日志 · 待办检查' }));
  expect((await log.findByText('需要跟进')).tagName).toBe('STRONG');
  expect(api.scheduledTasks.result).toHaveBeenCalledWith(task.id, programRun.id);
  expect(log.getByText('手动执行')).toBeVisible();
  expect(log.queryByText(programRun.id)).toBeNull();
  expect(log.getByText('执行成功').closest('header')).not.toBeNull();
  const info = log.getByRole('button', {name:'运行信息'});
  await user.click(info);
  expect(log.getByText(programRun.id)).toBeVisible();
  await user.click(info);
  expect(log.getByText('执行成功')).toBeVisible();
  expect(log.getByText('发现异常')).toBeVisible();
  expect(log.queryByText('标准错误')).toBeNull();
  expect(log.queryByText(runDetail.stdout)).toBeNull();
  await user.click(log.getByRole('button', { name: '原始输出' }));
  expect(log.getByText(runDetail.stdout)).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
  await user.click(trigger);
  expect(within(screen.getByRole('dialog')).getByRole('slider')).not.toHaveFocus();
});

it('keeps stderr visible on failed runs and supports retry after a read error', async () => {
  vi.mocked(api.scheduledTasks.result).mockRejectedValueOnce(Error('读取失败')).mockResolvedValueOnce({
    runs: [{ ...runDetail, status: 'failed', stderr: '无法读取配置', result: { ...runDetail.result, exit_code: 1, level: 'error' } }],
  });
  const user = await renderResult();
  await user.click(screen.getByRole('button', {name:/查看执行详情 待办检查/}));
  await user.click(await screen.findByText('读取失败，重试'));
  expect(await screen.findByText('无法读取配置')).toBeVisible();
  expect(screen.getByText('执行失败')).toBeVisible();
});

it('keeps run history out of the conversation after a confirmed rerun', async () => {
  const user = await renderResult();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    vi.mocked(api.scheduledTasks.result).mockResolvedValue({ runs: [runDetail] });
    await user.click(screen.getByRole('button', {name:/查看执行详情 待办检查/}));
    const again = within(screen.getByRole('dialog')).getByRole('button', { name: '重新执行' });
    await user.click(again);
    await waitFor(() => expect(api.scheduledTasks.run).toHaveBeenCalledWith(task.id, true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.scheduledTasks.runs).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('程序运行历史')).toBeNull();
    expect(screen.queryByText('历史记录')).toBeNull();
  } finally {
    confirm.mockRestore();
  }
});

it('checks a single read-only program without saving and clears stale checks after editing',async()=>{
  const user = userEvent.setup();
  renderPanel([{id:session.id,label:"Review"}]);
  await screen.findByText(task.name);
  await user.click(screen.getByRole('button',{name:'新建任务'}));
  await user.type(editor().getByLabelText('任务名称'),'单次统计');
  await user.selectOptions(editor().getByLabelText('执行方式'),'program');
  await user.selectOptions(editor().getByLabelText('执行周期'),'once');
  fireEvent.change(editor().getByLabelText('执行日期时间'),{target:{value:'2099-01-02T09:00'}});
  await user.selectOptions(editor().getByLabelText('错过计划'),'skip');
  await user.selectOptions(editor().getByLabelText('平台 API'),'read');
  expect(editor().queryByRole('tab',{name:'任务编排'})).toBeNull();
  await user.type(editor().getByLabelText('脚本文件'),'usage.py');
  vi.mocked(api.scheduledTasks.check).mockResolvedValueOnce({times:[],checks:['检查完成，未执行']});
  await user.click(editor().getByRole('button',{name:'检查配置'}));
  expect(await screen.findByText(/检查完成，未执行/)).toBeVisible();
  expect(api.scheduledTasks.check).toHaveBeenCalledWith(expect.objectContaining({
    missed_policy:'skip',schedule_kind:'once',schedule_value:'2099-01-02T09:00',
    program:expect.objectContaining({platform_api:'read'}),
  }));
  expect(api.scheduledTasks.create).not.toHaveBeenCalled();
  expect(api.scheduledTasks.run).not.toHaveBeenCalled();
  await user.type(editor().getByLabelText('脚本文件'),'x');
  expect(screen.queryByText(/检查完成，未执行/)).toBeNull();
});

it('keeps the latest scheduled outcome separate from dispatch after reload',async()=>{
  vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[{...task, latest_run:{
    id:'latest',status:'queued',started_at:'2026-10-13T01:30:00Z',state:'failed',deliveries:['pending']
  }}]});
  renderPanel();
  expect(await screen.findByText(/已排队 · 后续执行失败 · 渠道排队中/)).toBeVisible();
});

it('preserves the deadline instant while editing the task time zone',async()=>{
  vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[{...task,timezone:'UTC',stop_at:'2099-01-03T01:05:37Z'}]});
  const user=userEvent.setup();
  renderPanel();
  await user.click(await screen.findByRole('button',{name:'查看任务 '+task.name}));
  await user.click(editor().getByText(/任务截止/));
  fireEvent.change(editor().getByLabelText('时区'),{target:{value:'Asia/'}});
  fireEvent.change(editor().getByLabelText('时区'),{target:{value:'Asia/Taipei'}});
  expect(editor().getByLabelText('指定停止日期时间')).toHaveValue('2099-01-03T09:05');
});

it('returns from the program log on a phone tap but keeps chart and output controls usable', async () => {
  const phone = vi.spyOn(phoneWorkspace, 'useTouchPhone').mockReturnValue(true);
  const tap = (target: HTMLElement) => {
    fireEvent(target, Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType: 'touch', isPrimary: true }));
    fireEvent.click(target);
  };
  try {
    vi.mocked(api.scheduledTasks.result).mockResolvedValue({ runs: [runDetail] });
    const user = await renderResult();
    const trigger = screen.getByRole('button', { name: /查看执行详情 待办检查/ });
    await user.click(trigger);
    const log = within(screen.getByRole('dialog'));
    tap(await log.findByRole('img', { name: '趋势图' }));
    tap(log.getByRole('button', { name: '原始输出' }));
    tap(log.getByText(runDetail.stdout));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  } finally { phone.mockRestore(); }
});

it('keeps project tasks together and collapses them independently from channel tasks',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 vi.mocked(api.scheduledTasks.list).mockResolvedValue({tasks:[task,{...task,id:'two',name:'第二个任务'},{...task,id:'three',name:'渠道同步',project_id:null}]});
 render(<QueryClientProvider client={client}><ScheduledTasksPanel projects={[{id:task.project_id!,name:'Project A',path:'/test',color:'',description:null,created_at:''}]}/></QueryClientProvider>);
 const user=userEvent.setup();
 await user.click(await screen.findByRole('button',{name:'收起项目 Project A'}));
 expect(screen.queryByText('第二个任务')).toBeNull();
 expect(screen.getByText('渠道同步')).toBeVisible();
 await user.click(screen.getByRole('button',{name:'展开项目 Project A'}));
 expect(screen.getByText('第二个任务')).toBeVisible();
 client.clear();
});

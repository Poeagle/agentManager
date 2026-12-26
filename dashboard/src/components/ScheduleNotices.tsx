import {formatDisplayTimestamp, useDisplayClock} from '../lib/display-clock';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type ScheduleNotice, type ScheduledTaskRun, type ScheduledTask } from '../lib/api';
import { effectiveTargets, NoticeSettings, useNotices } from './NoticeSettings';

const site = { never: '关闭', always: '每次通知', alerts: '异常及恢复' };
const policies = { ...site, smart: '智能判断', custom: '自定义条件', signal: '程序输出 notify 为 true' };
const content = { result: '任务最终结果', summary: 'AI 精简摘要', status: '仅执行状态' };
export function initialNotice(source?: ScheduledTask): ScheduleNotice {
  const program = source?.program;
  return (
    source?.notification ?? {
      site: program?.notify ?? 'never',
      channel: program?.channel_notify && program.notify ? program.notify : 'never',
      content: 'result',
    }
  );
}

export function ScheduleNotices({
  project,
  agent,
  program,
  value: n,
  change,
  legacyChat,
}: {
  project?: string | null;
  agent?: string;
  program: boolean;
  value: ScheduleNotice;
  change: (value: ScheduleNotice) => void;
  legacyChat: boolean;
}) {
  const [open, setOpen] = useState(false);
  const settings = useNotices(!!project);
  const targets = effectiveTargets(settings.data, project ?? '', agent, true);
  const enabled = n.channel !== 'never',
    usesAI = ['smart', 'custom'].includes(n.channel) || n.content === 'summary';
  const edit = (patch: Partial<ScheduleNotice>) => change({ ...n, ...patch });
  const invalid = n.recipient_ids?.filter((id) => !targets.some((t) => t.id === id)).length;
  const configure = project && (
    <button type="button" className="text-[var(--accent)]" onClick={() => setOpen(true)}>
      {targets.length ? '修改渠道' : '去配置'}
    </button>
  );
  return (
    <div
      className="compact-form mt-3 space-y-2 border-t border-[var(--border)] pt-3"
      role="group"
      aria-label="通知设置"
    >
      <div className="flex flex-wrap items-end gap-3">
        <label>
          站内通知
          <select value={n.site} onChange={(e) => edit({ site: e.target.value as ScheduleNotice['site'] })}>
            {Object.entries(site).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          渠道通知
          <select
            value={n.channel}
            onChange={(e) => {
              const channel = e.target.value as ScheduleNotice['channel'];
              edit({
                channel,
                condition: channel === 'custom' ? '' : undefined,
                recipient_ids: channel === 'never' ? undefined : n.recipient_ids,
              });
            }}
          >
            {Object.entries(policies)
              .filter(([k]) => program || k !== 'signal')
              .map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
          </select>
        </label>
        {enabled && (
          <label>
            通知内容
            <select value={n.content} onChange={(e) => edit({ content: e.target.value as ScheduleNotice['content'] })}>
              {Object.entries(content).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        )}
        {enabled && !!project && !!targets.length && (
          <label>
            接收范围
            <select
              value={n.recipient_ids ? 'some' : 'all'}
              onChange={(e) => edit({ recipient_ids: e.target.value === 'all' ? undefined : [] })}
            >
              <option value="all">跟随全部有效渠道</option>
              <option value="some">仅指定渠道</option>
            </select>
          </label>
        )}
      </div>
      {enabled && n.channel === 'custom' && (
        <label className="!flex !items-center gap-2">
          通知条件
          <textarea className="min-w-0 flex-1 resize-y rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5"
            rows={2}
            maxLength={1000}
            placeholder="例如，仅在发现新增风险时通知"
            value={n.condition ?? ''}
            onChange={(e) => edit({ condition: e.target.value })}
          />
        </label>
      )}
      {enabled && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
          {!project ? (
            program ? (
              '请先选择执行项目'
            ) : (
              '接收会话 · 当前外部渠道'
            )
          ) : settings.isPending ? (
            '读取渠道中…'
          ) : settings.isError ? (
            '读取渠道失败'
          ) : !targets.length ? (
            '暂无已启用的完成通知渠道'
          ) : n.recipient_ids ? (
            targets.map((t) => (
              <label key={t.id} className="!flex !flex-row items-center gap-1">
                <input
                  type="checkbox"
                  checked={n.recipient_ids?.includes(t.id)}
                  onChange={(e) =>
                    edit({
                      recipient_ids: e.target.checked
                        ? [...(n.recipient_ids ?? []), t.id]
                        : n.recipient_ids?.filter((id) => id !== t.id),
                    })
                  }
                />
                {t.name}
              </label>
            ))
          ) : (
            <span className="min-w-0 break-words">接收会话 · {targets.map((t) => t.name).join('、')}</span>
          )}
          {configure}
          {!!invalid && (
            <button
              type="button"
              onClick={() => edit({ recipient_ids: n.recipient_ids?.filter((id) => targets.some((t) => t.id === id)) })}
            >
              移除 {invalid} 个失效目标
            </button>
          )}
          {usesAI && <span>由接收会话的 superAgent 评估，可能消耗额度</span>}
        </div>
      )}
      {legacyChat && <p className="text-xs">旧任务沿用原渠道回复。修改通知设置后按新策略发送。</p>}
      {open && project && (
        <NoticeSettings project={project} ids={agent ? [agent] : undefined} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

const labels: Record<string, string> = {
  sent: '已发送',
  failed: '发送失败',
  cancelled: '未发送',
  pending: '待发送',
  sending: '发送中',
};
export function DeliveryDetails({ run, manage = true }: { run: ScheduledTaskRun; manage?: boolean }) {
  useDisplayClock();
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: (id: string) => api.scheduledTasks.retryDelivery(run.task_id, id),
    onSuccess: () => client.invalidateQueries({ queryKey: ['scheduled-task-runs', run.task_id] }),
  });
  const details = run.delivery_details;
  if (!details?.length)
    return run.notice_reason ? <div className="text-xs text-[var(--text-secondary)]">{run.notice_reason}</div> : null;
  return (
    <details className="mt-1 text-xs">
      <summary className="cursor-pointer">
        渠道通知 · {details.filter((d) => d.status === 'sent').length}/{details.length} 已发送
      </summary>
      {details.map((d) => (
        <div className="my-1 flex flex-wrap items-center gap-1.5" key={d.id}>
          <span>{d.name || '接收会话'}</span>
          <span>{labels[d.status] ?? d.status}</span>
          {d.sent_at && <time>{formatDisplayTimestamp(d.sent_at).slice(-8)}</time>}
          {d.error && <span>{d.error}</span>}
          {manage && d.status === 'failed' && (
            <button
              type="button"
              disabled={retry.isPending}
              className="text-[var(--accent)]"
              onClick={() => retry.mutate(d.id)}
            >
              重试通知
            </button>
          )}
        </div>
      ))}
      {retry.error && <p role="alert">{retry.error.message}</p>}
    </details>
  );
}

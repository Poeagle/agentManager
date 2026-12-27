import { ProgramLog } from './ProgramLog';
import {formatDisplayTimestamp as time, eventTimeMs, estimatedServerNow} from '../lib/display-clock';
import { TableFrame, TableStateRow } from './table/DataTable';
import { WorkflowGraph } from './WorkflowGraph';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Check, CircleCheck, CircleX, Clock3, Info, Loader2, TriangleAlert } from 'lucide-react';
import { api, type ProgramBlock, type ProgramMessage, type ScheduledTaskRun } from '../lib/api';
import { ConversationMarkdown } from './ConversationMarkdown';
import { flushSync } from 'react-dom';
import { ConversationDialogCard } from './ConversationDialogCard';
import { TableActionButton } from './table/TableActions';
import { ScheduleDialog } from './ScheduleDialog';
import './ProgramResults.css';

import { outcomeText, programLabels } from '../lib/scheduled-tasks';
// Plain stdout and reports without a verdict default to info, even on exit 0.
function businessUndetermined(status: ScheduledTaskRun['status'], level: string) {
  return status === 'success' && level === 'info';
}

function ProgramChart({ block }: { block: Extract<ProgramBlock, { type: 'chart' }> }) {
  const [index, select] = useState(0);
  const { labels, values } = block;
  const low = Math.min(0, ...values),
    high = Math.max(0, ...values);
  if (!values.length) return null;
  const x = (i: number) => 8 + (584 * i) / Math.max(1, values.length - 1);
  const y = (v: number) => 144 - (136 * (v - low)) / (high - low || 1);
  return (
    <figure className="program-chart">
      <figcaption>
        {block.title && block.title + ' · '}
        {labels[index]} <strong>{values[index]}</strong>
      </figcaption>
      <svg
        data-preview-interactive
        viewBox="0 0 600 152"
        role="img"
        aria-label={block.title || '趋势图'}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          select(
            Math.min(
              values.length - 1,
              Math.max(0, Math.round(((((e.clientX - rect.left) * 600) / rect.width - 8) / 584) * (values.length - 1))),
            ),
          );
        }}
      >
        <path d={'M8 ' + y(0) + 'H592'} stroke="var(--border)" />
        <polyline
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2"
          points={values.map((v, i) => x(i) + ',' + y(v)).join(' ')}
        />
        <circle cx={x(index)} cy={y(values[index])} r="5" fill="var(--accent)" />
      </svg>
      <input
        className="program-chart-range"
        type="range"
        aria-label="选择数据点"
        min="0"
        max={values.length - 1}
        value={index}
        onChange={(e) => select(Number(e.target.value))}
      />
      <div className="flex justify-between">
        <span>{labels[0]}</span>
        <span>{labels.at(-1)}</span>
      </div>
    </figure>
  );
}

const duration = (ms: number) =>
  ms < 1000
    ? ms + ' ms'
    : ms < 60000
      ? (ms / 1000).toFixed(1) + ' 秒'
      : Math.floor(ms / 60000) + ' 分 ' + Math.floor((ms / 1000) % 60) + ' 秒';
type ResultRun = Pick<ProgramMessage, 'id' | 'task_id' | 'result'>;

function Block({ block, run, index }: { block: ProgramBlock; run: ResultRun; index: number }) {
  switch (block.type) {
    case 'markdown':
      return (
        <ConversationMarkdown
          content={block.text}
          messageId={run.id + '-' + index}
          projectId={null}
          onNavigate={() => {}}
        />
      );
    case 'chart':
      return <ProgramChart block={block} />;
    case 'table':
      return (
        <TableFrame label="程序结果" pagination={false} header={block.columns.map((c, i) => <th key={i}>{c}</th>)}>
          {block.rows.map((row, i) => (
            <tr key={i}>
              {row.map((v, j) => <td key={j}>{String(v ?? '—')}</td>)}
            </tr>
          ))}
        </TableFrame>
      );
    case 'metrics':
      return (
        <dl className="flex flex-wrap gap-4">
          {block.items.map((item, i) => (
            <div key={i}>
              <dt>{item.label}</dt>
              <dd className="font-semibold">
                {String(item.value ?? '—')} {item.unit}
              </dd>
            </div>
          ))}
        </dl>
      );
    case 'file':
    case 'image': {
      const url = api.scheduledTasks.programFile(run.task_id, run.id, block.index);
      return (
        <div>
          {block.type === 'image' && (
            <a href={url} target="_blank" rel="noreferrer">
              <img loading="lazy" alt={block.name} src={url} />
            </a>
          )}
          <a href={url} download={block.name}>
            下载 {block.name}
          </a>
        </div>
      );
    }
    case 'log':
      return (
        <details>
          <summary>程序日志</summary>
          <pre>{block.text}</pre>
        </details>
      );
    case 'code':
      return (
        <pre>
          <code>{block.text}</code>
        </pre>
      );
    default:
      return <div className="whitespace-pre-wrap">{block.text}</div>;
  }
}
export function ProgramHistory({ taskId, name, manage = true }: { taskId: string; name: string; manage?: boolean }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors.at(-1);
  const run = useMutation({
    mutationFn: () => api.scheduledTasks.run(taskId, true),
    onSuccess: () => {
      setCursors([]);
      void history.refetch();
    },
  });
  const history = useQuery({
    queryKey: ['scheduled-task-runs', taskId, 'page', before],
    queryFn: () => api.scheduledTasks.runs(taskId, before),
  });
  const runs = history.data?.runs;
  const next = history.data?.next_before;
  return (
    <section className="program-history" aria-label="程序运行历史">
      <div className="run-toolbar">
        <strong className="truncate" title={name}>
          {name}
        </strong>
        {manage && (
          <button
            type="button"
            className="shrink-0"
            title="按已保存的设置立即执行"
            disabled={run.isPending || runs?.some((r) => r.status === 'running')}
            onClick={() => run.mutate()}
          >
            {run.isPending ? '提交中…' : '立即执行'}
          </button>
        )}
      </div>
      {manage && <p className="text-xs text-[var(--text-secondary)]">立即执行会按已保存配置运行并计数，可能写入数据或发出通知。</p>}
      {run.error && <p role="alert">{run.error.message}</p>}
      <TableFrame
        label="定时任务执行记录"
        fitWidth
        pagination={false}
        loading={history.isLoading}
        className="run-table"
        header={
          <>
            <th>执行时间</th>
            <th>触发方式</th>
            <th>状态</th>
            <th>耗时</th>
            <th>结果摘要</th>
            <th>操作</th>
          </>
        }
      >
        {history.isError ? (
          <TableStateRow columnCount={6} error onRetry={() => void history.refetch()}>读取失败</TableStateRow>
        ) : !runs?.length ? (
          <TableStateRow columnCount={6} loading={history.isLoading}>{history.isLoading ? '加载中…' : '暂无记录'}</TableStateRow>
        ) : (
          runs.map((row) => <HistoryRow key={row.id} row={row} manage={manage} />)
        )}
      </TableFrame>
      {(cursors.length > 0 || next) && (
        <div className="run-toolbar">
          <button type="button" disabled={!before || history.isFetching} onClick={() => setCursors(cursors.slice(0,-1))}>
            上一页
          </button>
          <span>第 {cursors.length + 1} 页</span>
          <button
            type="button"
            disabled={!next || history.isFetching}
            onClick={() => next && setCursors([...cursors,next])}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
import {DeliveryDetails} from './ScheduleNotices';
function HistoryRow({ row, manage }: { row: ScheduledTaskRun; manage: boolean }) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const stop = useMutation({
    mutationFn: () => api.scheduledTasks.stop(row.task_id, row.id),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['scheduled-task-runs', row.task_id] }),
  });
  const elapsed = Date.parse(row.finished || row.completed_at || '') - Date.parse(row.started_at);
  const summary = row.summary?.trim() || row.error || (row.status === 'running' ? '运行中…' : '—');
  const trigger = row.trigger === 'manual' ? '手动执行' : '定时触发';
  const spent = Number.isFinite(elapsed) && elapsed >= 0 ? duration(elapsed) : '—';
  return (
    <tr>
      <td>
        <time dateTime={row.started_at}>{time(row.started_at)}</time>
        <small>{trigger}</small>
      </td>
      <td>{trigger}</td>
      <td>
        <span data-state={row.status}>{programLabels[row.status]}</span>
        {outcomeText(row) && <div className="text-xs">{outcomeText(row)}</div>}
        <small>{spent}</small>
      </td>
      <td>{spent}</td>
      <td>
        <span className="line-clamp-2" title={summary}>
          {summary}
        </span>
        <DeliveryDetails run={row} manage={manage}/>
      </td>
      <td>
        {row.finished != null ? (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={'查看 ' + time(row.started_at) + ' 执行详情'}
            onClick={() => setOpen(true)}
          >
            {row.status === 'running' ? '实时日志' : '查看'}
          </button>
        ) : (
          '—'
        )}
        {manage && row.status === 'running' && (
          <button type="button" disabled={stop.isPending} onClick={() => stop.mutate()}>
            停止运行
          </button>
        )}
        {stop.error && <span role="alert">{stop.error.message}</span>}
        {open && (
          <ProgramLogDialog
            taskId={row.task_id}
            id={row.id}
            name={row.name || time(row.started_at)}
            close={() => setOpen(false)}
          />
        )}
      </td>
    </tr>
  );
}
function RunningTime({start}: {start:string}) {
  const [now, setNow] = useState(estimatedServerNow());
  useEffect(() => {
    const timer = setInterval(() => setNow(estimatedServerNow()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="run-duration">已运行 {duration(Math.max(0, now - eventTimeMs(start)))}</span>;
}

function ProgramLogDialog({
  taskId,
  id,
  name,
  close,
  footer,
}: {
  taskId: string;
  id: string;
  name: string;
  close: () => void;
  footer?: ReactNode;
}) {
  const start = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const frame = (content: ReactNode, actions?: ReactNode) => (
    <ScheduleDialog
      title={'执行日志 · ' + name}
      dismissOnTap
      className="program-log-dialog"
      initialFocus={start}
      onClose={close}
      actions={actions}
    >
      <div ref={start} tabIndex={-1} className="outline-none">
        {content}
      </div>
      {footer}
    </ScheduleDialog>
  );
  const [choice, setView] = useState<'result' | 'input' | 'raw' | 'log'>();
  const [selected, select] = useState<number>();
  const detail = useQuery({
    queryKey: ['scheduled-task-runs', taskId, id],
    retry: false,
    queryFn: () => api.scheduledTasks.result(taskId, id),
  });
  const row = detail.data?.runs[0];
  if (detail.isLoading) return frame('加载中…');
  if (detail.isError)
    return frame(
      <button type="button" onClick={() => void detail.refetch()}>
        读取失败，重试
      </button>,
    );
  if (!row?.result) return frame('记录已过期');
  const { result } = row;
  const steps = result.steps;
  const active = steps?.findIndex((s) => s.status === 'running' || s.status === 'queued') ?? -1;
  const index =
    selected ?? (active >= 0 ? active : Math.max(0, steps?.reduce((j, s, k) => (s.output ? k : j), 0) ?? 0));
  const step = steps?.[index];
  const output = step ? step.output : { ...result, stdout: row.stdout, stderr: row.stderr };
  const live = row.status === 'running' && (!step || step.status === 'running') && step?.runtime !== 'ai';
  const hasLog = live || !!output?.log_bytes;
  const view = choice === 'log' && !hasLog ? 'result' : choice ?? (live ? 'log' : 'result');
  const pendingReason = row.status === 'unknown' ? row.error || result.summary : undefined;
  const success = row.status === 'success';
  const alert = result.level === 'warning' || result.level === 'error';
  const statusColor = success ? 'var(--success)' : row.status === 'failed' ? 'var(--error)' : 'var(--text-secondary)';
  const StatusIcon = row.status === 'running' ? Loader2 : success ? CircleCheck : row.status === 'failed' ? CircleX : TriangleAlert;
  const actions = (
    <div className="program-run-state">
      <strong>
        <StatusIcon size={16} color={statusColor} className={row.status === 'running' ? 'motion-safe:animate-spin' : undefined} />
        {programLabels[row.status]}
      </strong>
      {success && alert && (
        <span className="run-warning">
          <TriangleAlert size={15} color="var(--warning)" />
          发现异常
        </span>
      )}
      {row.status === 'running' && <RunningTime start={row.started_at} />}
      <span className="run-trigger">{row.trigger === 'manual' ? '手动执行' : '定时触发'}</span>
      <time dateTime={row.scheduled_for}>{time(row.scheduled_for)}</time>
      {result.duration_ms != null && <span className="run-duration">耗时 {duration(result.duration_ms)}</span>}
      <button
        type="button"
        aria-label="运行信息"
        title="运行信息"
        aria-expanded={expanded}
        onClick={() => {
          setExpanded(!expanded);
          start.current?.parentElement?.scrollTo?.(0, 0);
        }}
      >
        <Info size={16} />
        <span>运行信息</span>
      </button>
    </div>
  );
  return frame(
    <div className="program-result program-detail">
      {expanded && (
        <section className="program-run-info" aria-label="运行信息">
          <div className="program-run-times">
            <strong>{row.trigger === 'manual' ? '手动执行' : '定时触发'}</strong>
            {result.duration_ms != null && <span>耗时 {duration(result.duration_ms)}</span>}
            {!steps && <span>退出码 {result.exit_code ?? '—'}</span>}
          </div>
          <div className="program-run-times">
            <span>
              {row.trigger === 'manual' ? '发起' : '计划'} {time(row.scheduled_for)}
            </span>
            <span>开始 {time(row.started_at)}</span>
            <span>结束 {row.finished ? time(row.finished) : '—'}</span>
          </div>
          <div className="program-run-times">
            <span>
              任务 ID <code>{taskId}</code>
            </span>
            <span>
              运行 ID <code>{id}</code>
            </span>
            {row.analysis && <span>{row.analysis}</span>}
            {result.channel && <span>{result.channel}</span>}
          </div>
          {step && (
            <div className="program-run-times">
              <strong>{step.name}</strong>
              {step.started_at && <span>开始 {time(step.started_at)}</span>}
              {step.finished && <span>结束 {time(step.finished)}</span>}
              {output && <span>耗时 {duration(output.duration_ms)}</span>}
              {output && step.runtime !== 'ai' && <span>退出码 {output.exit_code ?? '—'}</span>}
            </div>
          )}
        </section>
      )}
      {steps && (
        <WorkflowGraph
          label="执行阶段"
          steps={steps}
          selected={index}
          select={(i) => {
            select(i);
            setView(undefined);
          }}
        />
      )}
      {businessUndetermined(row.status, result.level) && (
        <p className="text-[var(--text-secondary)]">业务未判定，程序未返回明确的业务状态。</p>
      )}
      {pendingReason && (view !== 'result' || pendingReason !== output?.summary) && <p>{pendingReason}</p>}
      {result.failure && result.failure !== pendingReason && result.failure !== output?.summary && (
        <p role="alert">{result.failure}</p>
      )}
      {output?.log_error && <p role="alert">{output.log_error}</p>}
      {hasLog || (output && (row.status !== 'running' || step?.output)) || step?.input !== undefined ? (
        <>
          <div className="program-output-switch" role="group" aria-label="输出视图">
            {hasLog && (
              <button type="button" aria-pressed={view === 'log'} onClick={() => setView('log')}>
                {live ? '实时日志' : '运行日志'}
              </button>
            )}
            {step && (
              <button type="button" aria-pressed={view === 'input'} onClick={() => setView('input')}>
                阶段输入
              </button>
            )}
            <button type="button" aria-pressed={view === 'result'} onClick={() => setView('result')}>
              执行结果
            </button>
            <button type="button" disabled={live} aria-pressed={view === 'raw'} onClick={() => setView('raw')}>
              原始输出
            </button>
          </div>
          {view === 'log' ? (
            <ProgramLog key={row.id + ':' + index} task={taskId} run={row.id} stage={step ? index + 1 : 0} live={live} />
          ) : view === 'input' && step ? (
            <section>
              <strong>
                {step.runtime === 'ai' ? 'AI 提示词' : '标准输入'}
                {step.depends_on?.length ? ' · 来自阶段 ' + step.depends_on.join('、') : ''}
              </strong>
              <pre tabIndex={0} aria-label="阶段输入内容">
                {step.input === undefined ? '没有记录输入' : step.input || '（空）'}
              </pre>
            </section>
          ) : !output || live ? (
            <p>等待执行结果…</p>
          ) : view === 'raw' ? (
            <pre tabIndex={0} aria-label="标准输出">
              {output.stdout || '（空）'}
            </pre>
          ) : (
            <ResultBody key={index} run={{ id: row.id, task_id: row.task_id, result: output }} />
          )}
          {view !== 'input' && view !== 'log' && (output?.stdout_truncated || output?.stderr_truncated) &&
            <small>原始输出仅保留每路最后 64 KiB，更多内容见运行日志。</small>}
          {view !== 'input' && view !== 'log' && output?.stderr && (
            <section>
              <strong>标准错误</strong>
              <pre tabIndex={0}>{output.stderr}</pre>
            </section>
          )}
        </>
      ) : (
        <p>
          {step?.status === 'skipped'
            ? '本阶段未执行'
            : step?.status === 'pending'
              ? '等待上一步完成'
              : '等待执行结果…'}
        </p>
      )}
    </div>,
    actions,
  );
}

function ResultBody({ run }: { run: ResultRun }) {
  return (
    <>
      {run.result.content[0]?.type !== 'markdown' ||
      run.result.content[0].text
        .split('\n')[0]
        .replace(/^#+\s*/, '')
        .trim() !== run.result.summary.trim() ? (
        <strong>{run.result.summary}</strong>
      ) : null}
      {run.result.content.map((block, i) => (
        <Block key={i} index={i} block={block} run={run} />
      ))}
    </>
  );
}

export function ProgramCard({
  run,
  runIds,
  onQuote,
  manage,
}: {
  run: ProgramMessage;
  runIds?: string[];
  onQuote?: (value: string) => void;
  manage: boolean;
}) {
  const client = useQueryClient();
  const again = useMutation({
    mutationFn: () => api.scheduledTasks.run(run.task_id, true),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['scheduled-task-runs'] });
    },
  });
  const manual = run.trigger === 'manual';
  const unclassified = businessUndetermined(run.status, run.result.level);
  const r = run.result,
    warning = r.level === 'warning' || r.level === 'error';
  const state =
    run.status !== 'success' ? programLabels[run.status] : r.recovery ? '已恢复' : warning ? '发现异常' : '执行成功';
  const timestamp = time(run.started_at);
  const dateEnd = timestamp.indexOf(' ') + 1;
  const statusIcon =
    run.status === 'running' ? (
      <Loader2 size={13} className="motion-safe:animate-spin text-[var(--accent)]" />
    ) : run.status === 'failed' ? (
      <CircleX size={13} color="var(--error)" />
    ) : run.status !== 'success' ? (
      <Clock3 size={13} />
    ) : warning && !r.recovery ? (
      <TriangleAlert size={13} color="var(--warning)" />
    ) : (
      <Check size={13} color="var(--success)" />
    );

  function quote(analyze: boolean, close: () => void) {
    // Restore focus to the card before the composer takes focus.
    flushSync(close);
    const ref = '程序结果「' + run.name + '」 task_id=' + run.task_id + ' run_id=' + run.id + '\n' + r.summary;
    onQuote?.((analyze ? '请分析以下程序结果，如需详情请按运行 ID 读取记录。\n' : '') + ref + '\n');
  }
  return (
    <article className="session-chat-sourced" aria-label={'程序结果 ' + run.name} data-program-run-ids={JSON.stringify(runIds)}>
      <ConversationDialogCard
        title={'执行日志 · ' + run.name}
        triggerLabel={`查看执行详情 ${run.name} · ${manual ? '手动执行 · ' : ''}${state}${unclassified ? ' · 业务未判定' : ''} · ${timestamp}`}
        summary={{
          icon: <CalendarClock size={14} />,
          label: manual ? '手动执行' : '定时任务',
          title: run.name,
          meta: (
            <>
              <time dateTime={run.started_at} title={'开始时间 ' + timestamp}>
                <span className="program-card-date">{timestamp.slice(0, dateEnd)}</span>{timestamp.slice(dateEnd)}
              </time>
              {unclassified ? (
                <span className="shrink-0" title={state}>业务未判定</span>
              ) : (
                <span role="img" aria-label={state} title={state} className="shrink-0">
                  {statusIcon}
                </span>
              )}
            </>
          ),
        }}
        renderDialog={(close) => (
          <ProgramLogDialog
            taskId={run.task_id}
            id={run.id}
            name={run.name}
            close={close}
            footer={
              (onQuote || manage) && (
                <footer className="program-run-actions">
                  {again.error && <span role="alert">{again.error.message}</span>}
                  {onQuote && (
                    <>
                      <TableActionButton onClick={() => quote(false, close)}>引用结果</TableActionButton>
                      <TableActionButton title="填入输入框，确认发送后调用模型" onClick={() => quote(true, close)}>
                        交给 AI 分析
                      </TableActionButton>
                    </>
                  )}
                  {manage && (
                    <TableActionButton
                      disabled={again.isPending || run.status === 'running'}
                      onClick={() => {
                        if (window.confirm('按当前保存的配置重新执行并计数，可能重复写入或发送通知。继续吗？'))
                          again.mutate(undefined, { onSuccess: close });
                      }}
                    >
                      {again.isPending ? '提交中…' : '重新执行'}
                    </TableActionButton>
                  )}
                </footer>
              )
            }
          />
        )}
      />
    </article>
  );
}

import { useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, CircleX, SquareTerminal, TriangleAlert } from 'lucide-react';
import { api, type ProgramBlock, type ProgramMessage, type ScheduledTaskRun } from '../lib/api';
import { ConversationMarkdown } from './ConversationMarkdown';
import { useConversationPreviewActive } from './ConversationImagePreview';
import { Dialog } from './Dialog';
import './ProgramResults.css';

export const programLabels = {
  running: '运行中',
  success: '执行成功',
  failed: '执行失败',
  skipped: '已跳过',
  unknown: '结果待确认',
  stopped: '已停止',
  queued: '已排队',
};
const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

export function useProgramMessages(session: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['scheduled-task-runs', 'feed', session],
    queryFn: ({ pageParam, signal }) => api.scheduledTasks.results(session, pageParam, signal),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.before,
    enabled,
    retry: false,
  });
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
        <div className="overflow-auto">
          <table>
            <thead>
              <tr>
                {block.columns.map((c, i) => (
                  <th key={i}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => (
                    <td key={j}>{String(v ?? '—')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
export function ProgramHistory({ taskId, manage = true }: { taskId: string; manage?: boolean }) {
  const [offset, setOffset] = useState(0);
  const run = useMutation({
    mutationFn: () => api.scheduledTasks.run(taskId, true),
    onSuccess: () => {
      setOffset(0);
      void history.refetch();
    },
  });
  const history = useQuery({
    queryKey: ['scheduled-task-runs', taskId, 'page', offset],
    queryFn: () => api.scheduledTasks.runs(taskId, offset),
  });
  const runs = history.data?.runs;
  return (
    <section className="program-history" aria-label="程序运行历史">
      {manage && (
        <button
          type="button"
          disabled={run.isPending || runs?.some((r) => r.status === 'running')}
          onClick={() => run.mutate()}
        >
          立即执行
        </button>
      )}
      {run.error && <p role="alert">{run.error.message}</p>}
      {history.isError && (
        <button type="button" onClick={() => void history.refetch()}>
          读取失败，重试
        </button>
      )}
      {history.isLoading
        ? '加载中…'
        : runs?.length === 0
          ? '暂无记录'
          : runs?.map((row) => <HistoryRow key={row.id} row={row} manage={manage} />)}
      {!!offset && (
        <button type="button" onClick={() => setOffset(offset - 50)}>
          上一页
        </button>
      )}
      {runs?.length === 50 && (
        <button type="button" onClick={() => setOffset(offset + 50)}>
          下一页
        </button>
      )}
    </section>
  );
}
function HistoryRow({ row, manage }: { row: ScheduledTaskRun; manage: boolean }) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const stop = useMutation({
    mutationFn: () => api.scheduledTasks.stop(row.task_id, row.id),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['scheduled-task-runs', row.task_id] }),
  });
  return (
    <div>
      <button type="button" disabled={!row.finished} aria-expanded={open} onClick={() => setOpen(!open)}>
        {time(row.started_at)} · {programLabels[row.status]} · {row.summary || row.error || row.id}
      </button>
      {manage && row.status === 'running' && (
        <button type="button" disabled={stop.isPending} onClick={() => stop.mutate()}>
          停止运行
        </button>
      )}
      {stop.error && <span role="alert">{stop.error.message}</span>}
      {open && <ProgramDetail taskId={row.task_id} id={row.id} />}
    </div>
  );
}
function ProgramDetail({ taskId, id }: { taskId: string; id: string }) {
  const [raw, setRaw] = useState(false);
  const detail = useQuery({
    queryKey: ['scheduled-task-runs', taskId, id],
    retry: false,
    queryFn: () => api.scheduledTasks.result(taskId, id),
  });
  const row = detail.data?.runs[0];
  if (detail.isLoading) return <>加载中…</>;
  if (detail.isError)
    return (
      <button type="button" onClick={() => void detail.refetch()}>
        读取失败，重试
      </button>
    );
  if (!row?.result) return <>记录已过期</>;
  const { result } = row;
  const success = row.status === 'success';
  const alert = result.level === 'warning' || result.level === 'error';
  const statusColor = success ? 'var(--success)' : row.status === 'failed' ? 'var(--error)' : 'var(--text-secondary)';
  const StatusIcon = success ? CircleCheck : row.status === 'failed' ? CircleX : TriangleAlert;
  return (
    <div className="program-result program-detail">
      <div className="program-run-state">
        <strong>
          <StatusIcon size={16} color={statusColor} />
          {programLabels[row.status]}
        </strong>
        {success && alert && (
          <span><TriangleAlert size={15} color="var(--warning)" />发现异常</span>
        )}
        <span>耗时 {result.duration_ms} ms</span>
        <span>退出码 {result.exit_code ?? '—'}</span>
      </div>
      <div className="program-run-times">
        <span>开始 {time(row.started_at)}</span>
        <span>结束 {row.finished ? time(row.finished) : '—'}</span>
      </div>
      {row.analysis && <div>{row.analysis}</div>}
      {row.stderr && (
        <section>
          <strong>标准错误</strong>
          <pre tabIndex={0}>{row.stderr}</pre>
        </section>
      )}
      <div className="program-output-switch" role="group" aria-label="输出视图">
        <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>执行结果</button>
        <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>原始输出</button>
      </div>
      {raw ? (
        <pre tabIndex={0} aria-label="标准输出">{row.stdout || '（空）'}</pre>
      ) : (
        <ResultBody run={{ id: row.id, task_id: row.task_id, result }} />
      )}
    </div>
  );
}

function ResultBody({ run }: { run: ResultRun }) {
  return (
    <>
      <div>{run.result.summary}</div>
      {run.result.content.map((block, i) => (
        <Block key={i} index={i} block={block} run={run} />
      ))}
    </>
  );
}

export function ProgramCard({
  run,
  onQuote,
  manage,
}: {
  run: ProgramMessage;
  onQuote?: (value: string) => void;
  manage: boolean;
}) {
  const active = useConversationPreviewActive();
  const client = useQueryClient();
  const again = useMutation({
    mutationFn: () => api.scheduledTasks.run(run.task_id, true),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['scheduled-task-runs'] });
    },
  });
  const r = run.result,
    warning = r.level === 'warning' || r.level === 'error';
  const state =
    run.status !== 'success' ? programLabels[run.status] : r.recovery ? '已恢复' : warning ? '发现异常' : '执行成功';
  function quote(analyze: boolean) {
    const ref = '程序结果「' + run.name + '」 task_id=' + run.task_id + ' run_id=' + run.id + '\n' + r.summary;
    onQuote?.((analyze ? '请分析以下程序结果，如需详情请按运行 ID 读取记录。\n' : '') + ref + '\n');
  }
  return (
    <article className="program-result" aria-label={'程序结果 ' + run.name}>
      <header>
        <SquareTerminal size={15} />
        <strong>{run.name}</strong>
        <span
          style={{
            color:
              run.status === 'failed' ? 'var(--error)' : warning ? 'var(--warning, #b45309)' : 'var(--text-secondary)',
          }}
        >
          {r.digest ? '定期汇总' : state}
        </span>
        <time dateTime={run.published_at}>{time(run.published_at)}</time>
        {!r.digest && <span>{r.duration_ms} ms</span>}
        {run.analysis && <span>{run.analysis}</span>}
      </header>
      {r.channel && <small>{r.channel}</small>}
      {r.totals && (
        <div>
          {r.digest ? '本期' : '连续检查'} {r.totals.count} 次 · 正常 {r.totals.count - r.totals.alerts} 次 · 异常{' '}
          {r.totals.alerts} 次
        </div>
      )}
      {r.digest ? (
        <details>
          <summary>最近一次 · {state}</summary>
          <ResultBody run={run} />
        </details>
      ) : (
        <ResultBody run={run} />
      )}
      <footer>
        {active && <ProgramLogButton run={run} />}
        {onQuote && (
          <>
            <button type="button" onClick={() => quote(false)}>
              引用结果
            </button>
            <button type="button" title="填入输入框，确认发送后调用模型" onClick={() => quote(true)}>
              交给 AI 分析
            </button>
          </>
        )}
        {manage && (
          <button
            type="button"
            disabled={again.isPending}
            onClick={() => {
              if (window.confirm('按当前任务配置重新执行一次？')) again.mutate();
            }}
          >
            重新执行
          </button>
        )}
      </footer>
      {again.error && <p role="alert">{again.error.message}</p>}
    </article>
  );
}

function ProgramLogButton({ run }: { run: ProgramMessage }) {
  // A cached report can contain a chart slider far below the start of the log.
  const start = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        查看日志
      </button>
      {open && (
        <Dialog
          title={'执行日志 · ' + run.name}
          className="conversation-detail-dialog"
          size="image"
          width={960}
          maxHeight="88dvh"
          initialFocus={start}
          onClose={() => setOpen(false)}
        >
          <div ref={start} tabIndex={-1} className="outline-none">
            <ProgramDetail taskId={run.task_id} id={run.id} />
          </div>
        </Dialog>
      )}
    </>
  );
}

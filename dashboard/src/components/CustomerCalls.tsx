import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { formatCallPayload, type PayloadFold } from '../lib/call-snapshot';
import { Dialog } from './Dialog';
import { copyConversationText } from '../lib/conversation-clipboard';
import { TableFrame, TableHeaders } from './table/DataTable';
import {
  type Call,
  callHeaders,
  clientAgent,
  upstreamResult,
  labels,
  useCallTable,
  cacheRate,
  streamLabel,
  protocolLabel,
  sessionSource,
  actionLabel,
} from './CustomerCallTable';
import './CustomerCalls.css';

type Page = { calls: Call[]; can_view_content: boolean };
type RequestInfo = { method: string; url: string | null; headers: [string, string][] };
type Content = {
  request: string;
  incoming?: RequestInfo;
  forwarded?: (RequestInfo & { payload: string }) | null;
  truncated: boolean;
};
const number = (n: number | null, metric: 'tokens' | 'output' | 'speed' = 'tokens') =>
  n == null ? '—' : metricText(n.toLocaleString(), metricColor(metric, n));
const duration = (ms: number | null | undefined) =>
  ms == null ? '—' : metricText(ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s', metricColor('durationMs', ms));

type Sections = {
  headers: boolean;
  payload: boolean;
  expandAll?: boolean;
  toggled: ReadonlySet<number>;
};
const initialSections: Sections = { headers: true, payload: true, toggled: new Set() };

function PayloadText({ text, folds, state, change }: {
  text: string;
  folds: PayloadFold[];
  state: Sections;
  change: (next: Sections) => void;
}) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const { start, value, end, name, items, kind } of folds) {
    if (start < cursor) continue; // Hidden inside an already collapsed parent.
    const expanded = (state.expandAll ?? kind !== '"') !== state.toggled.has(start);
    const label = (expanded ? '收起 ' : '展开 ') + name;
    const preview = kind === '"'
      ? <><span className="ck-json-preview">{text.slice(value + 1, value + 65)}…</span>"</>
      : <span>… {items} 项{kind === '[' ? ']' : '}'}</span>;
    parts.push(text.slice(cursor, start));
    parts.push(
      <button
        key={start}
        className="ck-json-fold"
        type="button"
        aria-expanded={expanded}
        aria-label={label}
        title={label}
        onClick={() => {
          const toggled = new Set(state.toggled);
          if (!toggled.delete(start)) toggled.add(start);
          change({ ...state, toggled });
        }}
      >
        <ChevronDown size={14} />
        {text.slice(start, value + 1)}
        {!expanded && preview}
      </button>,
    );
    cursor = expanded ? value + 1 : end;
  }
  return <pre>{parts}{text.slice(cursor)}</pre>;
}

function RequestView({ data, outbound, state, change }: {
  data: Content;
  outbound: boolean;
  state: Sections;
  change: (next: Sections) => void;
}) {
  const info = outbound ? data.forwarded : data.incoming;
  const payload = outbound ? data.forwarded?.payload : data.request;
  const formatted = useMemo(() => formatCallPayload(payload ?? ''), [payload]);
  const [copy, setCopy] = useState('复制');
  if (outbound && !info)
    return <p role="status">{data.incoming ? '未记录上游请求。' : '旧记录未保存转发内容。'}</p>;
  return (
    <>
      {!info ? (
        <p role="status">{data.truncated ? '旧记录有截断，仅显示已保存的请求正文。' : '旧记录未保存请求地址和请求头。'}</p>
      ) : info.method === 'SDK' ? (
        <p role="status">SDK 调用参数 · SDK 内部的请求地址和请求头不可见</p>
      ) : (
        <>
          <div className="ck-request-line"><b>{info.method}</b> {info.url}</div>
          <button className="ck-section-toggle" type="button" aria-expanded={state.headers}
            aria-label={state.headers ? '收起请求头' : '展开请求头'}
            onClick={() => change({ ...state, headers: !state.headers })}>
            <ChevronDown size={14} />请求头
          </button>
          {state.headers && <div className="ck-headers" aria-label="请求头" role="group">
            {info.headers.map(([name, value], i) => (
              <div key={i}><span>{name}:</span> {value}</div>
            ))}
          </div>}
        </>
      )}
      <div className="ck-payload-label">
        <button className="ck-section-toggle" type="button" aria-expanded={state.payload}
          aria-label={state.payload ? '收起 Payload' : '展开 Payload'}
          onClick={() => change({ ...state, payload: !state.payload })}>
          <ChevronDown size={14} />Payload
        </button>
        {!!formatted.folds.length && [true, false].map(expandAll => (
          <button type="button" className="ck-link" key={String(expandAll)}
            onClick={() => change({ ...state, payload: true, expandAll, toggled: new Set() })}>
            {expandAll ? '全部展开' : '全部收起'}
          </button>
        ))}
        <button type="button" className="ck-link" aria-live="polite" onClick={async () => {
          try {
            await copyConversationText(payload ?? '');
            setCopy('已复制');
          } catch {
            setCopy('复制失败，请手动选择');
          }
        }}>{copy}</button>
      </div>
      {state.payload && <PayloadText {...formatted} state={state} change={change} />}
    </>
  );
}

function CallTiming({ row }: { row: Call }) {
  const [open, setOpen] = useState(true);
  const {
    gateway_ms: gateway,
    upstream_headers_ms: wait,
    pool_wait_ms: pool,
    first_event_ms: event,
    first_token_ms: first,
  } = row;
  const headers = gateway != null && wait != null ? gateway + wait : null;
  const stages = [
    ['网关准备', gateway],
    ...(pool == null
      ? [['请求至响应头（含可能的排队）', wait]] as const
      : [['订阅连接池排队', pool], ['连接及等待上游响应头', wait == null ? null : wait - pool]] as const),
    ...(row.stream
      ? ([
          ['响应头 → 首个事件', headers != null && event != null ? event - headers : null],
          ['首个事件 → 首字', event != null && first != null ? first - event : null],
        ] as const)
      : []),
  ] as const;
  return (
    <section className="ck-timing" aria-label="分段耗时">
      <div className="ck-call-stats">
        {row.stream && (
          <span>
            首字 <b>{duration(first)}</b>
          </span>
        )}
        <span>
          总耗时 <b>{duration(row.duration_ms)}</b>
        </span>
        <span>
          缓存率 <b>{cacheRate(row)}</b>
        </span>
        <h3>
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronDown size={14} />
            分段耗时
          </button>
        </h3>
      </div>
      {open && (
        <div className="ck-breakdown">
          <div className="ck-call-extra">
            {first != null && gateway != null && <span>转发至首字 {duration(first - gateway)}</span>}
          </div>
          {row.admission_ms == null ? (
            <p>此记录未采集分段耗时。</p>
          ) : (
            <>
              <dl>
                {stages.map(([label, ms]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{duration(ms)}</dd>
                  </div>
                ))}
              </dl>
              <p>
                受理前校验 {duration(row.admission_ms)}
                ，另计。网关准备含订阅授权，等待响应头含网络传输和上游处理。
                {row.stream && '首个事件可能只含状态，首字按正文或工具调用等有效输出计。'}
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function CallDetail({ row, url, close }: { row: Call; url?: string; close: () => void }) {
  const [tab, setTab] = useState(0);
  const [incoming, setIncoming] = useState(initialSections);
  const [forwarded, setForwarded] = useState(initialSections);
  const id = useId();
  const result = useQuery({
    queryKey: ['customer-call-content', url, row.id],
    enabled: !!url,
    queryFn: ({ signal }) => fetchJSON<Content>(url + '/' + row.id, { signal }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return (
    <Dialog
      appearance="manager"
      size="report"
      width={1440}
      title={url ? '调用详情' : '耗时明细'}
      hideTitle={!!url}
      className={url ? 'ck-request' : 'ck-dialog'}
      onClose={close}
      actions={url && (
        <div role="tablist" className="ck-request-tabs" aria-label="请求方向">
          {['原始请求', '转发内容'].map((name, i) => (
            <button
              type="button" key={name} id={id + i} role="tab"
              aria-selected={tab === i} aria-controls={id} tabIndex={tab === i ? 0 : -1}
              onClick={() => setTab(i)}
              onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - i;
                setTab(next);
                document.getElementById(id + next)?.focus();
              }}
            >{name}</button>
          ))}
        </div>
      )}
    >
      {!url ? (
        <div className="ck-transcript"><CallTiming row={row} /></div>
      ) : (
        <div key={tab} id={id} role="tabpanel" aria-labelledby={id + tab} tabIndex={0}>
          {result.isPending ? (
            <p role="status">正在读取…</p>
          ) : result.isError ? (
            <p role="alert">
              正文读取失败或已清理。
              <button className="ck-link" onClick={() => void result.refetch()}>重试</button>
            </p>
          ) : (
            <RequestView
              data={result.data}
              outbound={tab === 1}
              state={tab ? forwarded : incoming}
              change={tab ? setForwarded : setIncoming}
            />
          )}
        </div>
      )}
    </Dialog>
  );
}

function Records({ url }: { url: string }) {
  const [selected, setSelected] = useState<Call>();
  const query = useQuery({
    queryKey: ['customer-calls', url, 'table'],
    queryFn: ({ signal }) => fetchJSON<Page>(url + '?view=table', { signal }),
    retry: false,
    gcTime: 0,
  });
  const { controls, model, rows, focusSession, page, setIndex, hasNext, filtered, total } = useCallTable(
    query.data?.calls,
    query.data?.can_view_content,
  );
  return (
    <>
      <div className="ck-call-toolbar">
        {controls}
        <div className="ck-call-pages">
          <span>
            {total} / {query.data?.calls.length ?? 0} 条 · 第 {page + 1} 页
          </span>
          <button
            aria-label="上一页记录"
            className="ck-copy"
            disabled={!page || query.isFetching}
            onClick={() => setIndex(page - 1)}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            aria-label="下一页记录"
            className="ck-copy"
            disabled={!hasNext || query.isFetching}
            onClick={() => setIndex(page + 1)}
          >
            <ChevronRight size={16} />
          </button>
          <button
            aria-label="刷新调用记录"
            title="保留筛选和排序，刷新并回到第一页"
            className="ck-copy"
            disabled={query.isFetching}
            onClick={() => {
              setIndex(0);
              void query.refetch();
            }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>
      {query.isError && query.data && <span role="alert">刷新失败，当前显示上次读取的记录。</span>}
      <div className="ck-call-frame">
        <TableFrame
          label="逐次调用记录"
          tableClassName="ck-call-table"
          pagination={false}
          loading={query.isPending}
          header={<TableHeaders model={model} groups={callHeaders} />}
        >
          {rows.map((r) => (
            <tr key={r.id}>
              <td>
                {formatDisplayTimestamp(r.started_at).split(' ')[1]}
                <small>{formatDisplayTimestamp(r.started_at).split(' ')[0]}</small>
              </td>
              <td>{r.ip === 'unknown' ? '未知' : r.ip}</td>
              <td className="ck-call-agent">{clientAgent(r)}</td>
              <td className="ck-call-session">
                {r.cache_session ? (
                  <>
                    <button
                      className="ck-link"
                      aria-label={'筛选会话 ' + r.cache_session}
                      onClick={() => focusSession(r.cache_session!)}
                    >
                      {r.cache_session}
                    </button>
                    <small>{sessionSource(r)}</small>
                  </>
                ) : (
                  <span className="ck-muted">未记录</span>
                )}
              </td>
              <td>{r.model}</td>
              <td>
                {protocolLabel(r)}
                <small>{streamLabel(r)}</small>
              </td>
              <td>
                <span
                  className="ck-state"
                  data-state={r.status === 'success' ? '有效' : r.status === 'failed' ? '已撤销' : ''}
                >
                  {labels[r.status]}
                </span>
                {upstreamResult(r) && <small>{upstreamResult(r)}</small>}
              </td>
              <td data-label="输入">{number(r.input_tokens)}</td>
              <td data-label="缓存 / 缓存率">
                {number(r.cached_tokens)}
                <small>{cacheRate(r)}</small>
              </td>
              <td data-label="输出">{number(r.output_tokens, 'output')}</td>
              <td data-label="首字">{duration(r.first_token_ms)}</td>
              <td data-label="耗时">{duration(r.duration_ms)}</td>
              <td data-label="Token/s">{number(r.tokens_per_second, 'speed')}</td>
              <td>
                {r.admission_ms == null && (!r.has_content || !query.data?.can_view_content) ? (
                  <span className="ck-muted">{actionLabel(r, !!query.data?.can_view_content)}</span>
                ) : (
                  <button className="ck-link" onClick={() => setSelected(r)}>
                    {actionLabel(r, !!query.data?.can_view_content)}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </TableFrame>
        {!rows.length && (
          <div className="ck-empty">
            {query.isPending
              ? '正在读取…'
              : query.isError
                ? '读取失败，请刷新重试'
                : filtered
                  ? '没有匹配的调用记录'
                  : '暂无调用记录'}
          </div>
        )}
      </div>
      <p className="ck-muted">
        Agent
        由客户端标识或开场指令推断。点击会话标识可筛选。客户端未提供会话标识时按前缀分组，相同开场可能同组。仅统计推理请求。生成速度根据流式输出估算，无法测量时显示
        —。每把 Key 最多保留 1,000 条记录及 100 条正文。
      </p>
      {selected && (
        <CallDetail
          row={selected}
          url={selected.has_content && query.data?.can_view_content ? url : undefined}
          close={() => setSelected(undefined)}
        />
      )}
    </>
  );
}
export function CustomerCalls({
  name,
  url,
  onClose,
  children,
}: {
  name: string;
  url: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const [sources, setSources] = useState(false);
  return (
    <Dialog
      appearance="manager"
      title={'调用记录 · ' + name} hideTitle
      onClose={onClose}
      size="report"
      width={1440}
      className="ck-dialog"
      actions={
        <nav className="ck-call-tabs" aria-label="用量视图">
          <button aria-pressed={!sources} onClick={() => setSources(false)}>
            调用记录
          </button>
          <button aria-pressed={sources} onClick={() => setSources(true)}>
            按 IP 汇总
          </button>
        </nav>
      }
    >
      <section className="customer-keys ck-calls">
        {sources ? children : <Records url={url} />}
      </section>
    </Dialog>
  );
}

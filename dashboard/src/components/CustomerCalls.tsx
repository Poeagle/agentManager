import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { Dialog } from './Dialog';
import { MarkdownContent } from './MarkdownContent';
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
type Content = { request: string; response: string; truncated: boolean };
const number = (n: number | null) => (n == null ? '—' : n.toLocaleString());
const duration = (ms: number | null | undefined) =>
  ms == null ? '—' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s';
const role: Record<string, string> = {
  user: '用户',
  assistant: '模型',
  system: '系统',
  developer: '开发者',
  tool: '工具',
  function_call: '工具调用',
  function_call_output: '工具结果',
};
const parse = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};
function TextBlock({ text }: { text: string }) {
  return (
    <div className="markdown-preview conversation-markdown">
      <MarkdownContent
        components={{
          img: ({ alt }) => <span>{alt || '图片'}</span>,
          a: ({ children }) => <span>{children}</span>,
          pre: ({ children }) => <pre>{children}</pre>,
          code: ({ children }) => <code>{children}</code>,
        }}
      >
        {text}
      </MarkdownContent>
    </div>
  );
}
function Rendered({ source, request = false, raw }: { source: string; request?: boolean; raw: boolean }) {
  const data = parse(source);
  if (raw) return <pre>{typeof data === 'string' ? source : JSON.stringify(data, null, 2)}</pre>;
  const input = request ? (data?.messages ?? data?.input ?? data) : data;
  const messages = Array.isArray(input) ? input : [input];
  const instructions = request && typeof data?.instructions === 'string' ? data.instructions : '';
  return (
    <>
      {instructions && (
        <div>
          <small>指令</small>
          <TextBlock text={instructions} />
        </div>
      )}
      {!messages.length && <span className="ck-muted">未收到输出内容</span>}
      {messages.map((m, i) => {
        const msg = m?.message ?? m;
        const parts = Array.isArray(msg?.content) ? msg.content : [msg?.content ?? msg?.output ?? msg];
        const who = msg?.role ?? msg?.type;
        return (
          <div key={i}>
            {typeof who === 'string' && (request || who !== 'assistant') && (
              <small>{Object.hasOwn(role, who) ? role[who] : String(who)}</small>
            )}
            {parts.map((p: unknown, j: number) => {
              const item = p as { text?: string; refusal?: string } | null;
              const text = typeof p === 'string' ? p : (item?.text ?? item?.refusal);
              return typeof text === 'string' ? (
                text ? (
                  <TextBlock key={j} text={text} />
                ) : (
                  !msg?.tool_calls && (
                    <span key={j} className="ck-muted">
                      未收到输出内容
                    </span>
                  )
                )
              ) : (
                <pre key={j}>{JSON.stringify(p, null, 2)}</pre>
              );
            })}
            {!!msg?.tool_calls && msg.content != null && (
              <pre>
                {typeof msg.tool_calls === 'string'
                  ? msg.tool_calls
                  : JSON.stringify(msg.tool_calls, null, 2)}
              </pre>
            )}
          </div>
        );
      })}
      {request && Array.isArray(data?.tools) && (
        <details>
          <summary>工具定义 · {data.tools.length}</summary>
          <pre>{JSON.stringify(data.tools, null, 2)}</pre>
        </details>
      )}
    </>
  );
}

function CallTiming({ row }: { row: Call }) {
  const {
    gateway_ms: gateway,
    upstream_headers_ms: wait,
    first_event_ms: event,
    first_token_ms: first,
  } = row;
  const headers = gateway != null && wait != null ? gateway + wait : null;
  const stages = [
    ['网关准备', gateway],
    ['等待上游响应头', wait],
    ...(row.stream
      ? ([
          ['响应头 → 首个事件', headers != null && event != null ? event - headers : null],
          ['首个事件 → 首字', event != null && first != null ? first - event : null],
        ] as const)
      : []),
  ] as const;
  return (
    <section className="ck-timing" aria-label="分段耗时">
      <h3>
        分段耗时
        {row.stream && <span>首字 {duration(first)}</span>}
        {first != null && gateway != null && <span>转发至首字 {duration(first - gateway)}</span>}
        <span>总耗时 {duration(row.duration_ms)}</span>
      </h3>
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
    </section>
  );
}

function CallDetail({ row, url, close }: { row: Call; url?: string; close: () => void }) {
  const [raw, setRaw] = useState(false);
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
      size="image"
      width={1320}
      maxHeight="80dvh"
      title="调用详情"
      className="ck-dialog"
      onClose={close}
      actions={
        url && (
          <button className="ck-link" aria-pressed={raw} onClick={() => setRaw(!raw)}>
            {raw ? '渲染预览' : '查看原文'}
          </button>
        )
      }
    >
      <div className="ck-transcript">
        <header>
          <strong>{row.model}</strong>
          <span>Agent {clientAgent(row)}</span>
          <span>{formatDisplayTimestamp(row.started_at)}</span>
          <span>{row.ip}</span>
          <span>
            缓存会话 {row.cache_session ?? '未记录'} {row.cache_session && '· ' + sessionSource(row)}
          </span>
          <span>{row.protocol}</span>
          <span>
            {labels[row.status]} {upstreamResult(row) && '· ' + upstreamResult(row)}
          </span>
          <span>缓存率 {cacheRate(row)}</span>
          <span>推理 Token {number(row.reasoning_tokens)}</span>
        </header>
        <CallTiming row={row} />
        {!url ? null : result.isPending ? (
          <p role="status">正在读取…</p>
        ) : result.isError ? (
          <p role="alert">
            正文读取失败或已清理。
            <button className="ck-link" onClick={() => void result.refetch()}>
              重试
            </button>
          </p>
        ) : (
          <>
            {result.data.truncated && <p role="status">内容超出保存上限，仅展示已记录的部分。</p>}
            <section>
              <h3>原始请求</h3>
              <Rendered request source={result.data.request} raw={raw} />
            </section>
            <section>
              <h3>模型输出</h3>
              <Rendered source={result.data.response} raw={raw} />
            </section>
          </>
        )}
      </div>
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
              <td data-label="输出">{number(r.output_tokens)}</td>
              <td data-label="首字">{duration(r.first_token_ms)}</td>
              <td data-label="耗时">{duration(r.duration_ms)}</td>
              <td data-label="Token/s">{number(r.tokens_per_second)}</td>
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
        Agent 由客户端标识或开场指令推断。点击会话标识可筛选。客户端未提供会话标识时按前缀分组，相同开场可能同组。仅统计推理请求。生成速度根据流式输出估算，无法测量时显示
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
      title={'调用记录 · ' + name}
      onClose={onClose}
      size="image"
      width={1320}
      className="ck-dialog"
    >
      <section className="customer-keys ck-calls">
        <nav aria-label="用量视图">
          <button aria-pressed={!sources} onClick={() => setSources(false)}>
            调用记录
          </button>
          <button aria-pressed={sources} onClick={() => setSources(true)}>
            按 IP 汇总
          </button>
        </nav>
        {sources ? children : <Records url={url} />}
      </section>
    </Dialog>
  );
}

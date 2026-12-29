import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { Dialog } from './Dialog';
import { MarkdownContent } from './MarkdownContent';
import './CustomerCalls.css';

type Call = {
  id: number;
  started_at: number;
  ip: string;
  model: string;
  protocol: string;
  stream: boolean;
  status: string;
  http_status: number | null;
  duration_ms: number | null;
  first_token_ms: number | null;
  tokens_per_second: number | null;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  has_content: boolean;
};
type Page = { calls: Call[]; next_cursor: number | null; can_view_content: boolean };
type Content = { request: string; response: string; truncated: boolean };
const labels: Record<string, string> = {
  success: '成功',
  failed: '失败',
  running: '进行中',
  interrupted: '已中断',
  incomplete: '未完成',
  unknown: '未知',
};
const number = (n: number | null) => (n == null ? '—' : n.toLocaleString());
export function cacheRate(row: { input_tokens: number | null; cached_tokens: number | null }) {
  const { input_tokens: input, cached_tokens: cached } = row;
  return input != null && input > 0 && cached != null && cached >= 0 && cached <= input
    ? ((100 * cached) / input).toFixed(2) + '%'
    : '—';
}
const duration = (ms: number | null) =>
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

function CallDetail({ row, url, close }: { row: Call; url: string; close: () => void }) {
  const [raw, setRaw] = useState(false);
  const result = useQuery({
    queryKey: ['customer-call-content', url, row.id],
    queryFn: ({ signal }) => fetchJSON<Content>(url + '/' + row.id, { signal }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return (
    <Dialog
      appearance="manager"
      size="image"
      width={1110}
      maxHeight="80dvh"
      title="调用详情"
      className="ck-dialog"
      onClose={close}
      actions={
        <button className="ck-link" aria-pressed={raw} onClick={() => setRaw(!raw)}>
          {raw ? '渲染预览' : '查看原文'}
        </button>
      }
    >
      <div className="ck-transcript">
        <header>
          <strong>{row.model}</strong>
          <span>{formatDisplayTimestamp(row.started_at)}</span>
          <span>{row.ip}</span>
          <span>{row.protocol}</span>
          <span>
            {labels[row.status]} {row.http_status && `· 上游 HTTP ${row.http_status}`}
          </span>
          <span>缓存率 {cacheRate(row)}</span>
          <span>推理 Token {number(row.reasoning_tokens)}</span>
        </header>
        {result.isPending ? (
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
  const [history, setHistory] = useState<number[]>([]);
  const before = history.at(-1);
  const [selected, setSelected] = useState<Call>();
  const query = useQuery({
    queryKey: ['customer-calls', url, before],
    queryFn: ({ signal }) => fetchJSON<Page>(url + (before ? '?before=' + before : ''), { signal }),
    retry: false,
    gcTime: 0,
  });
  const rows = query.data?.calls ?? [];
  const next = query.data?.next_cursor;
  return (
    <>
      <div className="ck-call-frame">
        <table aria-label="逐次调用记录">
          <thead>
            <tr>
              <th aria-sort="descending">请求时间 ↓</th>
              <th>来源 IP</th>
              <th>模型 / 协议</th>
              <th>状态</th>
              <th title="输入 Token，含缓存命中">输入</th>
              <th title="缓存命中 Token ÷ 输入 Token">
                缓存<small>缓存率</small>
              </th>
              <th>输出</th>
              <th>首字</th>
              <th>耗时</th>
              <th>
                生成速度<small>Token/s</small>
              </th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  {formatDisplayTimestamp(r.started_at).split(' ')[1]}
                  <small>{formatDisplayTimestamp(r.started_at).split(' ')[0]}</small>
                </td>
                <td>{r.ip === 'unknown' ? '未知' : r.ip}</td>
                <td>
                  {r.model}
                  <small>
                    {r.protocol === 'responses' ? 'Responses' : 'Chat'}
                    {r.stream
                      ? ' · 流式'
                      : r.status === 'failed' && r.input_tokens == null
                        ? ''
                        : ' · 非流式'}
                  </small>
                </td>
                <td>
                  <span
                    className="ck-state"
                    data-state={r.status === 'success' ? '有效' : r.status === 'failed' ? '已撤销' : ''}
                  >
                    {labels[r.status]}
                  </span>
                  {r.status === 'failed' && r.http_status && <small>上游 HTTP {r.http_status}</small>}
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
                  {!r.has_content || !query.data?.can_view_content ? (
                    <span className="ck-muted">{!r.has_content ? '—' : '仅签发人'}</span>
                  ) : (
                    <button className="ck-link" onClick={() => setSelected(r)}>
                      详情
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <div className="ck-empty">
            {query.isPending ? '正在读取…' : query.isError ? '读取失败，请刷新重试' : '暂无调用记录'}
          </div>
        )}
        <footer>
          <span>第 {history.length + 1} 页</span>
          <button
            aria-label="上一页记录"
            className="ck-copy"
            disabled={!history.length || query.isFetching}
            onClick={() => setHistory(history.slice(0, -1))}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            aria-label="下一页记录"
            className="ck-copy"
            disabled={!next || query.isFetching}
            onClick={() => next && setHistory([...history, next])}
          >
            <ChevronRight size={16} />
          </button>
          <button
            aria-label="刷新调用记录"
            title="回到最新记录"
            className="ck-copy"
            disabled={query.isFetching}
            onClick={() => (before ? setHistory([]) : void query.refetch())}
          >
            <RefreshCw size={14} />
          </button>
        </footer>
      </div>
      <p className="ck-muted">
        按受理时间倒序 · 仅统计推理请求。生成速度根据流式输出估算，无法测量时显示 —。每把 Key 最多保留 1,000
        条记录及 100 条正文。
      </p>
      {selected && <CallDetail row={selected} url={url} close={() => setSelected(undefined)} />}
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
      width={1110}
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

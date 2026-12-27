import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, type ProgramLogEntry } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { watchProgramLogs, useStreamStore } from '../lib/websocket';

const LogChunk = memo(function LogChunk({ entry }: { entry: ProgramLogEntry }) {
  return (
    <div className="program-log-entry" data-stream={entry.stream}>
      <time>{formatDisplayTimestamp(entry.at).slice(-8)}</time>
      <span>{entry.stream}</span>
      <code>{entry.text.replace(/\r?\n$/, '')}</code>
    </div>
  );
});

export function ProgramLog({ task, run, stage, live }: {
  task: string; run: string; stage: number; live: boolean;
}) {
  const [rows, setRows] = useState<ProgramLogEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [retry, setRetry] = useState(0);
  const [follow, setFollow] = useState(true);
  const [loading, setLoading] = useState(true);
  const connected = useStreamStore(state => state.connected);
  const box = useRef<HTMLDivElement>(null);
  const cursor = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let reading = false, dirty = false;
    // A wakeup during a read must trigger one more pass, never concurrent reads.
    async function read() {
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        do {
          dirty = false;
          const page = await api.scheduledTasks.logs(task, run, stage, cursor.current, signal);
          if (signal.aborted) return;
          cursor.current = page.next;
          if (page.entries.length) setCopyStatus('');
          setRows(previous => (page.reset ? [] : previous.filter(e => e.seq >= page.first)).concat(page.entries));
          setTruncated(page.truncated);
          setError('');
          dirty ||= page.more;
        } while (dirty);
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          setRows([]);
          cursor.current = 0;
        }
        setError(cause instanceof Error ? cause.message : '日志读取失败');
      } finally {
        if (!signal.aborted) setLoading(false);
        reading = false;
      }
    }
    const stop = live && watchProgramLogs((id, index) => {
      if (!id || (id === run && index === stage)) void read();
    });
    void read();
    return () => {
      if (stop) stop();
      controller.abort();
    };
  }, [task, run, stage, live, retry]);

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [rows, follow]);

  const text = () => rows.map(e =>
    formatDisplayTimestamp(e.at) + ' [' + e.stream + '] ' + e.text.replace(/\r?\n$/, '') + '\n'
  ).join('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text());
      setCopyStatus('已复制');
    } catch { setCopyStatus('复制失败，请下载'); }
  }
  function download() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text()], { type: 'text/plain;charset=utf-8' }));
    link.download = run + (stage ? '-stage-' + stage : '') + '.log';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <section className="program-log">
      <div className="program-log-tools">
        <span role="status">{loading ? '读取中…' : live ? connected ? '实时接收中' : '连接中断，等待重连' : '已结束'}</span>
        {copyStatus && <span role="status">{copyStatus}</span>}
        <button type="button" onClick={() => setFollow(!follow)}>{follow ? '暂停滚动' : '跳到最新'}</button>
        <button type="button" disabled={!rows.length || loading} onClick={copy}>复制日志</button>
        <button type="button" disabled={!rows.length || loading} onClick={download}>下载日志</button>
      </div>
      {error && <div role="alert">{error} <button type="button" onClick={() => setRetry(retry + 1)}>重试</button></div>}
      {truncated && <small>较早的日志已超出保留范围，复制和下载仅包含保留的部分。</small>}
      <div data-preview-interactive role="log" aria-label="程序输出日志" aria-live="off" tabIndex={0} ref={box}
        onScroll={({currentTarget: el}) => {
          if (el.scrollTop + el.clientHeight < el.scrollHeight - 8) setFollow(false);
        }}>
        {rows.map(entry => <LogChunk key={entry.seq} entry={entry} />)}
        {!rows.length && !loading && !error && (live ? '等待程序输出…' : '没有输出')}
      </div>
    </section>
  );
}

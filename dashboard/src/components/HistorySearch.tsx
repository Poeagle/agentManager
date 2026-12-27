import { useEffect, useRef, useState } from 'react';
import { api, type Session, type Project } from '../lib/api';
import type { ReadingScope } from '../lib/reading-pages';
import type { ReadingItem } from './ReadingDialog';
import {
  parseSearch,
  readingMatch,
  type SearchCursor,
  type SearchRow,
} from '../../../server/src/shared/history-search';
import { Dialog } from './Dialog';
import { formatDisplayTimestamp } from '../lib/display-clock';

const emptyRows: ReadingItem[] = [];

export function useHistorySearch(scope: ReadingScope | undefined, draft: string) {
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<{
    key: string;
    rows: ReadingItem[];
    pending: boolean;
    problem: string;
    more?: () => void;
  }>();
  const id = scope?.id,
    native = scope?.native,
    generation = scope?.generation;
  const key = JSON.stringify([id, native, generation, draft, attempt]);
  const enabled = !!id && !!draft.trim();
  useEffect(() => {
    if (!enabled || !id) return;
    const controller = new AbortController();
    let cursor: SearchCursor | undefined,
      problem = '',
      busy = false;
    const rows: ReadingItem[] = [];
    async function advance() {
      if (!id || busy || controller.signal.aborted) return;
      busy = true;
      setState({ key, pending: true, problem, rows: [...rows] });
      try {
        for (let i = 0; i < 32; i++) {
          const page = await api.agent.searchHistory(id, draft, cursor, false, controller.signal);
          if (controller.signal.aborted) return;
          if (native && native !== page.native) throw Error('对话已切换，请重新搜索');
          if (page.partial) problem = page.partial;
          for (const hit of page.rows)
            rows.push({
              id: hit.id,
              message: hit.id,
              name: hit.text,
              match: hit.match,
              kind: hit.kind,
              timestamp: hit.timestamp,
              category: hit.kind === 'user' ? '提问' : '回复',
              meta: hit.kind === 'progress' ? '进展' : '',
              window:
                hit.cursor && page.native
                  ? { id, native: page.native, around: hit.id, cursor: hit.cursor, query: draft }
                  : undefined,
            });
          cursor = page.next ?? undefined;
          if (!cursor || rows.length >= 1000) break;
          if (i % 4 === 0) setState({ key, pending: true, problem, rows: [...rows] });
        }
        if (!controller.signal.aborted)
          setState({
            key,
            rows: [...rows],
            pending: false,
            problem: problem || (cursor ? '还有历史未查' : ''),
            more: cursor ? advance : undefined,
          });
      } catch (error) {
        if (!controller.signal.aborted)
          setState({
            key,
            rows: [...rows],
            pending: false,
            problem: error instanceof Error ? error.message : '搜索失败',
          });
      } finally {
        busy = false;
      }
    }
    const timer = setTimeout(advance, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, draft, id, enabled, native]);
  return {
    ...(state?.key === key ? state : { rows: emptyRows, pending: enabled, problem: '', more: undefined }),
    retry: () => retry((n) => n + 1),
  };
}

function WindowText({ text, query }: { text: string; query: string }) {
  const parsed = parseSearch(query);
  const match = readingMatch(text, parsed.terms, parsed.quoted);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'center' });
  }, [text]);
  if (!match?.hits.length) return text;
  const nodes = [];
  let at = 0;
  for (const [start, end] of match.hits) {
    if (start < at) continue;
    nodes.push(
      text.slice(at, start),
      <mark ref={nodes.length ? undefined : ref} key={start}>
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  return (
    <>
      {nodes}
      {text.slice(at)}
    </>
  );
}

export function HistoryWindow({ target, close }: { target: NonNullable<ReadingItem['window']>; close: () => void }) {
  const [rows, setRows] = useState<SearchRow[]>([]);
  const [error, setError] = useState('');
  const anchor = useRef<HTMLElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    // Let effect cleanup cancel a superseded mount before dispatching the read.
    queueMicrotask(async () => {
      if (controller.signal.aborted) return;
      try {
        const result = await api.agent.historyWindow(target, controller.signal);
        if (!controller.signal.aborted) setRows(result.rows);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '读取失败');
      }
    });
    return () => controller.abort();
  }, [target]);
  useEffect(() => {
    if (!anchor.current?.querySelector('mark')) anchor.current?.scrollIntoView({ block: 'center' });
  }, [rows]);
  return (
    <Dialog title="原消息与上下文" size="lg" width={706} onClose={close}>
      <div className="history-window">
        {error ||
          (!rows.length
            ? '读取中…'
            : rows.map((row) => (
                <article
                  key={row.id}
                  ref={row.id === target.around ? anchor : null}
                  data-target={row.id === target.around}
                >
                  <small>
                    {row.kind === 'user' ? '提问' : row.kind === 'progress' ? '进展' : '答复'} ·{' '}
                    {row.timestamp && formatDisplayTimestamp(row.timestamp)}
                  </small>
                  <div>{row.id === target.around ? <WindowText text={row.text} query={target.query} /> : row.text}</div>
                </article>
              )))}
      </div>
    </Dialog>
  );
}

export function HistoryAccess({ scope, close }: { scope: ReadingScope; close: () => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState(scope.project ?? '');
  const [agents, setAgents] = useState<Session[]>([]);
  const [target, setTarget] = useState('');
  const [until, setUntil] = useState(0);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(true);
  useEffect(() => {
    api.projects
      .list()
      .then((r) => setProjects(r.projects))
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    api.sessions
      .list(undefined, project, controller.signal, 'summary')
      .then((result) => {
        if (!controller.signal.aborted)
          setAgents(
            result.sessions.filter(
              (s) =>
                s.id !== scope.id &&
                s.project_id === project &&
                s.mode === 'session' &&
                s.created_by_user_id === scope.user,
            ),
          );
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setPending(false);
      });
    return () => controller.abort();
  }, [scope.id, scope.user, project]);
  async function update(action: 'grant' | 'check' | 'revoke', id = target) {
    setPending(true);
    setError('');
    try {
      setUntil((await api.agent.historyAccess(scope.id, id, action)).expires);
    } catch (e) {
      setError(e instanceof Error ? e.message : '授权失败');
    } finally {
      setPending(false);
    }
  }
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => setUntil(0), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);
  return (
    <Dialog title="授权当前 agent 回查" width={480} onClose={close}>
      <div className="history-permission">
        <p>允许当前 agent 在 30 分钟内搜索并读取所选 agent 的全部公开归档。切换原生会话或服务重启后失效。</p>
        <select
          aria-label="目标项目"
          value={project}
          disabled={pending}
          onChange={(e) => {
            setTarget('');
            setUntil(0);
            setAgents([]);
            setError('');
            setProject(e.target.value);
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          aria-label="目标 agent"
          value={target}
          disabled={pending}
          onChange={(e) => {
            const id = e.target.value;
            setTarget(id);
            setUntil(0);
            setError('');
            if (id) void update('check', id);
          }}
        >
          <option value="">{agents.length ? '请选择 agent' : '暂无可选 agent'}</option>
          {agents.map((s) => (
            <option key={s.id} value={s.id}>
              {s.tab_name || s.native_title || s.task?.slice(0, 50) || s.id} · {s.id}
            </option>
          ))}
        </select>
        {project !== scope.project && <strong>此次授权跨项目</strong>}
        <span role="status">
          {error ||
            (pending
              ? '处理中…'
              : until
                ? '已授权至 ' +
                  formatDisplayTimestamp(new Date(until).toISOString()) +
                  '，回查时指定 target_tab_id 为 ' +
                  target
                : '未授权')}
        </span>
        <button type="button" disabled={!target || pending} onClick={() => void update(until ? 'revoke' : 'grant')}>
          {until ? '撤销授权' : '授权读取 30 分钟'}
        </button>
      </div>
    </Dialog>
  );
}

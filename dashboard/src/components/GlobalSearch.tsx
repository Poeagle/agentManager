import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type Session, type Project } from '../lib/api';
import { agentNativeId, agentSupports } from '../lib/agents';
import { type ChannelTab, platformAiApi } from '../lib/platform-ai';
import { filePages, type ReadingScope } from '../lib/reading-pages';
import { plain, readingMatch } from '../lib/reading-index';
import { ConversationImagePreviewRoot, useConversationFilePreview } from './ConversationImagePreview';
import { linkedFiles } from './reading-links';
import { parseSearch, matchesFilter, type SearchCursor } from '../../../server/src/shared/history-search';
import { ReadingPalette, type ReadingItem } from './ReadingDialog';

export type Destination = {
  project?: Project;
  session?: string;
  tab?: string;
  chat?: string;
  native?: string | null;
  message?: string;
};
type Source = Destination & {
  scope: ReadingScope;
  name: string;
  parent: string;
  time?: string | null;
  history: boolean;
};
type Props = {
  projects: Project[];
  sessions: Session[];
  tabs?: ChannelTab[];
  user: string;
  initial: string;
  onClose: () => void;
  go: (target: Destination) => void;
};

function sources({ projects, sessions, tabs, user }: Props) {
  const allowed = new Map(projects.map((p) => [p.id, p]));
  const result: Source[] = [];
  for (const s of sessions) {
    const project = s.project_id && allowed.get(s.project_id);
    if (!project || s.record_deletion === 'pending') continue;
    const native = agentNativeId(s);
    result.push({
      project,
      session: s.id,
      parent: project.name,
      name: s.tab_name || s.native_title || s.task?.slice(0, 100) || s.id,
      scope: { id: s.id, owner: s.created_by_user_id === user, project: project.id, root: project.path, native },
      time: s.last_activity_at || s.updated_at || s.created_at,
      history: s.mode !== 'terminal' && agentSupports(s, 'history'),
    });
  }
  for (const tab of tabs ?? [])
    for (const chat of tab.conversations) {
      result.push({
        tab: tab.id,
        chat: chat.id,
        session: chat.session_id ?? undefined,
        name: chat.title,
        parent: tab.name,
        time: chat.updated_at,
        scope: { id: chat.session_id ?? '', project: null, owner: !!chat.session_id },
        history: !!chat.session_id,
      });
    }
  return result.sort((a, b) => (b.time || '').localeCompare(a.time || ''));
}

export function GlobalSearch(props: Props) {
  // The workspace summary contains only the latest 50 ended sessions.
  // Use fresh permission-filtered lists even for projects without an open tab.
  const ids = JSON.stringify(props.projects.map((p) => p.id).sort());
  const [inventory, setInventory] = useState<{ key: string; sessions: Session[]; failures: number }>();
  const [revision, reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const queue: string[] = JSON.parse(ids),
      sessions: Session[] = [];
    let failures = 0;
    async function collect() {
      while (queue.length && !controller.signal.aborted) {
        const id = queue.shift()!;
        try {
          const page = await api.sessions.list(undefined, id, controller.signal, 'summary');
          sessions.push(...page.sessions.filter((s) => s.project_id === id));
        } catch {
          failures++;
        }
      }
    }
    void Promise.all([collect(), collect(), collect()]).then(() => {
      if (!controller.signal.aborted) setInventory({ key: ids, sessions, failures });
    });
    return () => controller.abort();
  }, [ids, revision]);
  const current = inventory?.key === ids ? inventory : undefined;
  return (
    <div className="fixed size-0">
      <ConversationImagePreviewRoot>
        <SearchResults
          {...props}
          sessions={current?.sessions ?? props.sessions}
          loading={!current}
          failures={current?.failures ?? 0}
          refresh={() => {
            setInventory(undefined);
            reload((i) => i + 1);
          }}
        />
      </ConversationImagePreviewRoot>
    </div>
  );
}

function SearchResults(props: Props & { loading: boolean; failures: number; refresh: () => void }) {
  const [query, setQuery] = useState(props.initial),
    [attempt, retry] = useState(0);
  const preview = useConversationFilePreview();
  const [category, setCategory] = useState('全部');
  const metadataOnly = category === '项目' || category === 'agent';
  const [state, setState] = useState<{
    key: string;
    rows: ReadingItem[];
    busy: boolean;
    problem: string;
    coverage?: string;
    more?: () => void;
  }>({ key: '', rows: [], busy: false, problem: '' });
  const all = useMemo(() => sources(props), [props.projects, props.sessions, props.tabs, props.user]);
  const snapshot = useRef(all);
  snapshot.current = all;
  const identity = JSON.stringify(
    all.map((s) => [s.scope.id, s.scope.native, s.scope.project, s.scope.owner, s.chat]).sort(),
  );
  const navigate = useRef(props.go);
  navigate.current = props.go;
  const parsed = useMemo(() => parseSearch(query), [query]);
  const terms = parsed.terms;
  const searching = !!query.trim();
  const dialogueOnly = !!parsed.role || parsed.after !== undefined;
  const key = JSON.stringify([identity, query, attempt, category]);
  // A completed all-category scan already contains the filtered rows. Keep
  // keyboard selection responsive while narrowing the same authorized query.
  const covered =
    category !== '全部' &&
    state.key === JSON.stringify([identity, query, attempt, '全部']) &&
    !state.busy &&
    !state.more &&
    !state.problem;
  useEffect(() => {
    if (!searching || props.loading || metadataOnly || covered) return;
    const controller = new AbortController(),
      signal = controller.signal;
    // Round-robin across agents and page types. Keep only matching excerpts
    // and pause long searches until the user asks to scan the next batch.
    const rows: ReadingItem[] = [];
    const seen = new Set<string>();
    const visited = new Set<Source>();
    let failures = 0,
      requests = 0;
    async function* search(s: Source, kind: 'history' | 'files' | 'receipts') {
      visited.add(s);
      const meta = s.parent + ' › ' + s.name;
      function add(message: string, name: string, time?: string | null, native?: string | null) {
        const match = readingMatch(name, terms, parsed.quoted);
        if (!match || !name) return;
        const id = (s.scope.id || s.chat) + ':' + message;
        if (seen.has(id)) return;
        seen.add(id);
        const start = Math.max(0, match.start - 25);
        rows.push({
          id,
          category: '对话',
          name: name.slice(start, start + 250),
          timestamp: time,
          meta,
          group: s.chat ?? s.session,
          match: { ...match, start: match.start - start, hits: match.hits.map(([i, j]) => [i - start, j - start]) },
          open: () => navigate.current({ ...s, message, native }),
        });
      }
      if (kind === 'files') {
        for await (const files of filePages(s.scope, signal)) {
          for (const f of files) {
            if (!readingMatch(f.name, terms, parsed.quoted) || seen.has(f.path)) continue;
            seen.add(f.path);
            rows.push({
              name: f.name,
              id: f.path,
              meta,
              category: '交付物',
              path: f.path,
              timestamp: f.modified,
              open: () =>
                preview?.({
                  path: f.path,
                  name: f.name,
                  rootPath: f.path.slice(0, f.path.lastIndexOf('/')),
                  projectId: s.scope.project,
                  fileOnly: true,
                }),
            });
          }
          yield;
        }
      } else if (kind === 'receipts' && s.chat) {
        const data = await platformAiApi.conversation(s.chat, signal);
        for (const m of data.messages)
          if (matchesFilter(parsed, m.role, m.created_at))
            add(m.id, plain(m.report?.delivered_content || m.content), m.created_at);
      } else {
        let cursor: SearchCursor | undefined;
        do {
          const page = await api.agent.searchHistory(
            s.scope.id,
            query,
            cursor,
            category !== '对话' && !dialogueOnly,
            signal,
          );
          if (signal.aborted) return;
          if (page.partial) failures++;
          cursor = page.next ?? undefined;
          if (category !== '交付物')
            for (const hit of page.rows) {
              const id = s.scope.id + ':' + hit.id;
              if (seen.has(id)) continue;
              seen.add(id);
              rows.push({
                id,
                group: s.chat ?? s.session,
                category: '对话',
                name: hit.text,
                timestamp: hit.timestamp,
                kind: hit.kind,
                match: hit.match,
                meta: meta + ' · ' + (hit.kind === 'user' ? '提问' : hit.kind === 'progress' ? '进展' : '答复'),
                window:
                  hit.cursor && page.native
                    ? { id: s.scope.id, native: page.native, around: hit.id, cursor: hit.cursor, query }
                    : undefined,
                open: () => navigate.current({ ...s, message: hit.id, native: page.native }),
              });
            }
          const scope = { ...s.scope, artifacts: page.artifacts, root: s.scope.root ?? page.artifacts };
          const references = page.links.map((path, i) => ({
            id: String(i),
            text: '](' + path + ')',
            role: 'assistant' as const,
            timestamp: null,
          }));
          for (const file of linkedFiles(references, scope)) {
            if (signal.aborted) return;
            if (!readingMatch(file.name, terms, parsed.quoted) || seen.has(file.path)) continue;
            const { available, path, directory } = await file.read(signal);
            if (available && !seen.has(path)) {
              seen.add(path);
              rows.push({
                id: path,
                path,
                name: file.name,
                meta,
                category: '交付物',
                timestamp: file.message.timestamp,
                open: () =>
                  preview?.({
                    path,
                    name: file.name,
                    rootPath: path.slice(0, path.lastIndexOf('/')),
                    projectId: file.project,
                    position: file.position,
                    fileOnly: !directory,
                  }),
              });
            }
            yield;
          }
          yield;
        } while (cursor && !signal.aborted);
      }
    }
    const targets = snapshot.current;
    const queue = targets.flatMap((s) => [
      ...(s.scope.owner && !dialogueOnly && category !== '对话' ? [search(s, 'files')] : []),
      ...(s.history && category !== '交付物' ? [search(s, 'history')] : []),
      ...(s.chat && category !== '交付物' ? [search(s, 'receipts')] : []),
    ]);
    // Finish directory enumeration before inspecting legacy Markdown links.
    const links =
      category === '交付物' && !dialogueOnly ? targets.filter((s) => s.history).map((s) => search(s, 'history')) : [];
    let last = 0;
    function publish(busy: boolean, more?: () => void) {
      if (signal.aborted) return;
      last = Date.now();
      const problem = rows.length >= 2000 ? '匹配较多，请缩小搜索范围' : failures ? failures + ' 处内容暂不可读' : '';
      setState({
        key,
        coverage:
          '已访问 ' +
          visited.size +
          '/' +
          targets.length +
          ' 个 agent' +
          (busy ? ' · 搜索中' : more ? ' · 还有历史未查' : ''),
        rows: [...rows].sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || '')),
        busy,
        problem,
        more,
      });
    }
    async function worker() {
      while (!signal.aborted && queue.length && requests < 180 && rows.length < 2000) {
        requests++;
        const source = queue.shift()!;
        try {
          if (!(await source.next()).done) queue.push(source);
        } catch {
          failures++;
        }
        if (Date.now() - last > 130) publish(true);
      }
    }
    async function batch() {
      requests = 0;
      publish(true);
      await Promise.all([worker(), worker(), worker()]);
      if (!queue.length && links.length && rows.length < 2000) {
        queue.push(...links.splice(0));
        await Promise.all([worker(), worker(), worker()]);
      }
      publish(false, queue.length && rows.length < 2000 ? batch : undefined);
    }
    const timer = setTimeout(batch, 280);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, terms, parsed, query, searching, dialogueOnly, preview, props.loading, covered]);
  const active = covered || state.key === key ? state : undefined;
  const rows: ReadingItem[] = [
    ...props.projects.map((project) => ({
      id: 'project:' + project.id,
      category: '项目',
      name: project.name,
      meta: project.path,
      open: () => props.go({ project }),
    })),
    ...all.map((s) => ({
      id: 'agent:' + (s.chat ?? s.session),
      name: s.name,
      timestamp: s.time,
      category: 'agent',
      meta: s.parent,
      open: () => props.go(s),
    })),
    ...(active?.rows ?? []),
  ];
  return (
    <ReadingPalette
      panel="global"
      onFilter={setCategory}
      coverage={active?.coverage}
      rows={rows}
      draft={query}
      setDraft={setQuery}
      onClose={props.onClose}
      pending={props.loading || (!metadataOnly && searching && (!active || active.busy))}
      problem={props.failures ? '部分项目未加载' : (active?.problem ?? '')}
      retry={props.failures ? props.refresh : () => retry((i) => i + 1)}
      more={active?.more}
    />
  );
}

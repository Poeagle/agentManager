import { useTouchPhone } from '../lib/phone-workspace';
import { HistoryWindow, useHistorySearch } from './HistorySearch';
import { parseSearch, matchesFilter, weightedRank, type SearchRow } from '../../../server/src/shared/history-search';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Search,
  FolderOpen,
  FileText,
  Image,
  Table2,
  MessageSquare,
  MessagesSquare,
  Heading,
  Bot,
  File,
  ChartNoAxesCombined,
  X,
  LoaderCircle,
} from 'lucide-react';
import { type AgentArtifact, type ConversationMessage } from '../lib/api';
import { WorkspaceSearch, plain, readableText, sentMessageText, readingMatch, type Match } from '../lib/reading-index';
import { ConversationFilePreview, type ConversationPreviewFile } from './ConversationFilePreview';
import { conversationFileLocation } from './ConversationMarkdown';
import { linkedFiles } from './reading-links';
import { useConversationLocalFiles } from './ConversationImagePreview';
import { Dialog } from './Dialog';
import './ReadingDialog.css';

export type ReadingPanel = 'outline' | 'artifacts' | 'search';
import { type ReadingScope, filePages, messagePages } from '../lib/reading-pages';
export type { ReadingScope } from '../lib/reading-pages';
export type ReadingItem = Item;
type Item = {
  match?: Match;
  group?: string;
  kind?: SearchRow['kind'];
  window?: import('../../../server/src/shared/history-search').HistoryTarget;
  id: string;
  name: string;
  meta: string;
  category: string;
  timestamp?: string | null;
  message?: string;
  node?: HTMLElement;
  path?: string;
  heading?: string;
  open?: () => void;
};
const labels = { global: '全局搜索', search: '搜索对话', outline: '章节目录', artifacts: '交付物索引' };
const hints = {
  global: '搜索项目、agent、对话与交付物',
  search: '搜索这个 agent 的对话',
  outline: '查找问题、回答或章节',
  artifacts: '查找文件或图表',
};
const icons: Record<string, typeof File> = {
  项目: FolderOpen,
  agent: Bot,
  对话: MessagesSquare,
  交付物: FileText,
  表格: Table2,
  文档: FileText,
  图片: Image,
  图表: ChartNoAxesCombined,
  提问: MessageSquare,
  回复: MessagesSquare,
  章节: Heading,
  目录: FolderOpen,
};
function category(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return /^(csv|xls[xm]?|tsv)$/.test(ext)
    ? '表格'
    : /^(jpg|jpeg|gif|webp|png|svg|avif)$/.test(ext)
      ? '图片'
      : /^(pdf|md|txt|docx?|pptx?|html?)$/.test(ext)
        ? '文档'
        : '其他';
}
function size(bytes: number) {
  return bytes < 1024
    ? bytes + ' B'
    : bytes < 1048576
      ? Math.ceil(bytes / 1024) + ' KB'
      : (bytes / 1048576).toFixed(1) + ' MB';
}
function date(time?: string | null) {
  if (!time || !Number.isFinite(Date.parse(time))) return '';
  return formatDisplayTimestamp(time).slice(0, 16);
}

// Read older pages without rendering an entire agent transcript behind the dialog.
function useIndex(scope: ReadingScope | undefined, files: boolean) {
  const initial = useRef(scope);
  const [history, setHistory] = useState<ConversationMessage[]>([]);
  const [stored, setStored] = useState<AgentArtifact[]>([]);
  const [pending, setPending] = useState(true);
  const [problem, setProblem] = useState('');
  const [more, setMore] = useState<() => void>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const target = initial.current;
    if (!target) {
      setPending(false);
      return;
    }
    const controller = new AbortController(),
      signal = controller.signal;
    const directories = files && target.owner ? filePages(target, signal) : undefined;
    const pages = messagePages(target, signal);
    let fileDone = !directories,
      historyDone = false,
      busy = false;
    async function collectFiles() {
      if (!directories || fileDone) return;
      const rows: AgentArtifact[] = [];
      for (let i = 0; i < 512 && rows.length < 20000; i++) {
        const page = await directories.next();
        if (signal.aborted) return;
        if (page.done) {
          fileDone = true;
          break;
        }
        rows.push(...page.value);
        if (i % 10 === 0) setStored([...rows]);
      }
      if (rows.length) setStored(rows);
    }
    async function collectMessages() {
      if (historyDone) return;
      const rows: ConversationMessage[] = [];
      let chars = 0;
      for (let i = 0; i < 300 && chars < 24000000; i++) {
        const page = await pages.next();
        if (signal.aborted) return;
        if (page.done) {
          historyDone = true;
          break;
        }
        const { messages } = page.value;
        rows.unshift(...messages);
        chars += messages.reduce((sum, m) => sum + m.text.length, 0);
        if (i % 5 === 0) setHistory([...rows]);
      }
      if (rows.length) setHistory(rows);
    }
    async function advance() {
      if (busy || signal.aborted) return;
      busy = true;
      setPending(true);
      setMore(undefined);
      setProblem('');
      const result = await Promise.allSettled([collectFiles(), collectMessages()]);
      if (signal.aborted) return;
      const error = result
        .flatMap((r) => (r.status === 'rejected' ? [r.reason?.message || '部分结果未加载'] : []))
        .join(' · ');
      const partial = !fileDone || !historyDone;
      if (!error && partial) setMore(() => advance);
      setProblem(error || (partial ? '仅显示当前批次，继续可读取更早内容' : ''));
      busy = false;
      setPending(false);
    }
    setHistory([]);
    setStored([]);
    void advance();
    return () => controller.abort();
  }, [attempt, files]);
  return { history, stored, pending, problem, more, retry: () => setAttempt((i) => i + 1) };
}

function highlighted(text: string, match: Match) {
  const start = Math.max(0, match.start - 22),
    end = start + 175;
  const result = [];
  let pos = start;
  for (const [i, j] of match.hits) {
    if (i < pos || i > end) continue;
    result.push(text.slice(pos, i), <mark key={i}>{text.slice(i, j)}</mark>);
    pos = j;
  }
  return (
    <>
      {start > 0 ? '…' : ''}
      {result}
      {text.slice(pos, end)}
      {end < text.length ? '…' : ''}
    </>
  );
}

export function ReadingDialog({
  panel,
  messagesOnly = false,
  scope,
  messages,
  scroll,
  revision,
  onClose,
  jump,
}: {
  panel: ReadingPanel;
  messagesOnly?: boolean;
  scope?: ReadingScope;
  messages: ConversationMessage[];
  scroll: RefObject<HTMLDivElement | null>;
  revision: number;
  onClose: () => void;
  jump: (id: string, node?: HTMLElement, heading?: string) => Promise<boolean>;
}) {
  const { stored, history, pending, problem, more, retry } = useIndex(
    panel === 'search' ? undefined : scope,
    panel === 'artifacts',
  );
  const [draft, setDraft] = useState('');
  const remote = useHistorySearch(panel === 'search' ? scope : undefined, draft);
  // An index preview stays above the results, independent of any docked conversation file.
  const [selected, preview] = useState<ConversationPreviewFile | null>(null);
  const allowLinks = useConversationLocalFiles();
  const [linkMore, setLinkMore] = useState<() => void>();
  const [links, setLinks] = useState<Item[]>([]);
  useEffect(() => {
    if (!allowLinks || !scope || panel !== 'artifacts' || pending) return;
    const controller = new AbortController(),
      visited = new Set<string>();
    const linked: Item[] = [];
    const candidates = linkedFiles(history, scope);
    setLinks([]);
    async function collect() {
      while (!controller.signal.aborted && visited.size < 500) {
        const next = candidates.next();
        if (next.done) break;
        const f = next.value;
        if (visited.has(f.path)) continue;
        visited.add(f.path);
        const { available, path, directory } = await f.read(controller.signal);
        if (!available || controller.signal.aborted) continue;
        const name = f.name;
        linked.push({
          id: path,
          path,
          name,
          category: category(name),
          meta: '历史对话',
          timestamp: f.message.timestamp,
          open: () =>
            preview({ path, name, projectId: f.project, rootPath: path, fileOnly: !directory, position: f.position }),
        });
        if (linked.length % 10 === 1) setLinks([...linked]);
      }
    }
    async function nextLinks() {
      setLinkMore(undefined);
      visited.clear();
      linked.length = 0;
      await Promise.all([collect(), collect()]);
      if (controller.signal.aborted) return;
      setLinks([...linked]);
      if (visited.size >= 500) setLinkMore(() => nextLinks);
    }
    void nextLinks();
    return () => controller.abort();
  }, [allowLinks, scope?.id, panel, pending, history, preview]);
  const rows = useMemo(() => {
    const unique = new Map<string, ConversationMessage>();
    for (const message of [...history, ...messages]) unique.set(message.id, message);
    const items: Item[] = [];
    if (panel === 'artifacts') {
      const files = new Map<string, Item>();
      for (const f of stored) {
        const directory = f.path.slice(0, f.path.lastIndexOf('/')).split('/').at(-1);
        files.set(f.path, {
          id: f.path,
          name: f.name,
          path: f.path,
          category: category(f.name),
          timestamp: f.modified,
          meta: [size(f.size), directory === 'artifacts' ? '交付目录' : directory].join(' · '),
          open: () =>
            preview({
              path: f.path,
              name: f.name,
              rootPath: f.path,
              projectId: scope?.project ?? null,
              fileOnly: true,
            }),
        });
      }
      for (const link of links) if (!files.has(link.id)) files.set(link.id, link);
      for (const node of scroll.current?.querySelectorAll<HTMLElement>(
        'article.assistant[data-chat-message-id] [data-chat-artifact]',
      ) ?? []) {
        const path = node.dataset.chatArtifact!,
          name = node.dataset.chatArtifactName || path;
        const message = node.closest<HTMLElement>('[data-chat-message-id]')?.dataset.chatMessageId;
        const key = path || 'diagram:' + message + ':' + files.size;
        const file = files.get(key);
        const meta = path?.startsWith('/') ? path.slice(0, path.lastIndexOf('/')).split('/').at(-1) : undefined;
        if (node instanceof HTMLButtonElement && node.disabled) continue;
        const anchor = node instanceof HTMLAnchorElement;
        const position = anchor
          ? conversationFileLocation(node.getAttribute('href') ?? undefined, scope?.root)?.position
          : undefined;
        files.set(key, {
          id: key,
          name: file?.name ?? name,
          path,
          // Only a rendered diagram offers a separate shortcut to its source.
          message: path ? undefined : message,
          node: path ? undefined : node,
          category: file?.category ?? (path ? category(name) : '图表'),
          meta: file?.meta ?? (meta || '对话中生成'),
          timestamp: file?.timestamp ?? unique.get(message ?? '')?.timestamp,
          open: anchor
            ? () =>
                preview({ path, name, rootPath: path, projectId: node.dataset.chatArtifactProject ?? null, position })
            : () => node.click(),
        });
      }
      return [...files.values()].sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
    }
    if (messagesOnly) {
      for (const message of unique.values()) {
        const name = sentMessageText(message);
        if (name) items.push({id: message.id, message: message.id, name, timestamp: message.timestamp, category: '提问', meta: ''});
      }
      return items.reverse();
    }
    const groups: Item[][] = [];
    let turn: Item | undefined;
    for (const m of unique.values()) {
      const body = readableText(m);
      if (!body) continue;
      const name = plain(body);
      if (!name) continue;
      const user = m.role === 'user';
      const item: Item = {
        id: m.id,
        kind: user ? 'user' : m.phase === 'commentary' ? 'progress' : 'final',
        message: m.id,
        name,
        meta: user ? (m.input_source?.label ?? '') : m.phase === 'commentary' ? '进展' : '',
        timestamp: m.timestamp,
        category: user ? '提问' : '回复',
      };
      if (panel === 'search') {
        items.push(item);
        continue;
      }
      if (user) {
        groups.push([item]);
        turn = item;
        continue;
      }
      if (turn && m.phase !== 'commentary') turn.meta = name.slice(0, 100);
      if (!turn && m.phase !== 'commentary') groups.push([item]);
      const headings = body.replace(/\x60{3}[\s\S]*?\x60{3}/g, '').matchAll(/^#{1,6}\s+(.+)$/gm);
      for (const h of headings) {
        const heading = plain(h[1]);
        if (heading)
          groups.at(-1)?.push({
            ...item,
            id: m.id + '-' + h.index,
            category: '章节',
            heading,
            name: heading,
            meta: turn?.name.slice(0, 100) ?? '',
          });
      }
    }
    if (panel === 'outline') return groups.reverse().flat();
    const results = new Map(remote.rows.map((r) => [r.id, r]));
    for (const item of items.reverse()) if (!results.has(item.id)) results.set(item.id, item);
    return [...results.values()];
  }, [history, messages, stored, links, revision, scroll, panel, messagesOnly, preview, scope?.project, scope?.root, remote.rows]);
  return (
    <>
      {panel === 'search' ? (
        <ReadingPalette
          {...{ panel, jump, onClose, draft, setDraft, rows }}
          pending={remote.pending}
          retry={remote.retry}
          problem={remote.problem}
          more={remote.more}
        />
      ) : (
        <ReadingPalette
          {...{ panel, jump, onClose, draft, setDraft, rows, pending, retry, messagesOnly }}
          more={pending ? undefined : (linkMore ?? more)}
          problem={linkMore ? '仅显示当前批次，可继续查找历史链接' : problem}
        />
      )}
      {selected && <ConversationFilePreview file={selected} onClose={() => preview(null)} />}
    </>
  );
}

export function ReadingPalette({
  panel,
  messagesOnly = false,
  rows,
  jump,
  onClose,
  draft,
  setDraft,
  pending,
  problem,
  retry,
  more,
  onFilter,
  coverage,
}: {
  panel: ReadingPanel | 'global';
  messagesOnly?: boolean;
  rows: Item[];
  jump?: (id: string, node?: HTMLElement, heading?: string) => Promise<boolean>;
  draft: string;
  setDraft: (text: string) => void;
  onClose: () => void;
  pending: boolean;
  problem: string;
  retry: () => void;
  more?: () => void;
  onFilter?: (value: string) => void;
  coverage?: string;
}) {
  const globalSearch = useContext(WorkspaceSearch);
  const [filter, setFilter] = useState('全部'),
    [index, setIndex] = useState(0);
  const [limit, setLimit] = useState(60),
    [locating, setLocating] = useState(false),
    [error, setError] = useState('');
  // Browsing chapters on a phone should not open the software keyboard.
  const phoneOutline = (useTouchPhone() && panel === 'outline') || messagesOnly;
  const title = messagesOnly ? '我的消息' : labels[panel];
  const closeButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null);
  const [windowTarget, showWindow] = useState<Item['window']>();
  const [expanded, expand] = useState<Set<string>>(new Set());
  const query = useMemo(() => parseSearch(draft), [draft]);
  const terms = query.terms;
  const matches = useMemo(
    () =>
      rows
        .flatMap((item) => {
          if (
            (panel === 'global' || panel === 'search') &&
            !item.match &&
            !matchesFilter(query, item.kind === 'user' ? 'user' : item.kind ? 'assistant' : undefined, item.timestamp)
          )
            return [];
          const match = item.match ?? readingMatch(item.name, terms, query.quoted);
          if (!match) return [];
          const weight = item.category === 'agent' ? 5 : item.kind === 'user' ? 4 : item.kind === 'progress' ? 1 : 3;
          const score =
            terms.length && (panel === 'global' || panel === 'search') ? weightedRank(match, weight) : match.rank;
          return [{ item, match, score }];
        })
        .sort((a, b) => a.score - b.score),
    [rows, terms, query, panel],
  );
  const filters =
    panel === 'global'
      ? ['全部', '项目', 'agent', '对话', '交付物']
      : ['全部', ...new Set(rows.map((r) => r.category))];
  const filtered = matches.filter((r) => filter === '全部' || r.item.category === filter);
  const groups = new Map<string, typeof filtered>();
  const shown: typeof filtered = [];
  for (const result of filtered) {
    const group = result.item.group;
    if (!group) {
      shown.push(result);
      continue;
    }
    const members = groups.get(group);
    if (members) members.push(result);
    else {
      groups.set(group, [result]);
      shown.push(result);
    }
  }
  if (expanded.size) {
    for (let i = shown.length - 1; i >= 0; i--) {
      const group = shown[i].item.group;
      if (group && expanded.has(group)) shown.splice(i + 1, 0, ...groups.get(group)!.slice(1));
    }
  }
  const active = Math.min(index, Math.max(0, shown.length - 1));
  useEffect(() => {
    list.current?.querySelector('[data-current=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active, filter, draft]);
  function reset() {
    expand(new Set());
    setLimit(60);
    setIndex(0);
    setError('');
    if (list.current) list.current.scrollTop = 0;
  }
  async function choose(item: Item, source = false) {
    if (locating) return;
    if (!source && item.window) {
      showWindow(item.window);
      return;
    }
    if (!source && item.open) {
      item.open();
      return;
    }
    if (!item.message || (panel === 'artifacts' && !source)) return;
    setLocating(true);
    if (await jump?.(item.message, item.node, item.heading)) onClose();
    else {
      setError('原消息暂时无法定位，请刷新后重试');
      setLocating(false);
    }
  }
  const Icon = panel === 'artifacts' ? FolderOpen : panel === 'outline' ? MessagesSquare : Search;
  return (
    <>
      <Dialog
        size="image"
        width={706}
        title={title}
        hideTitle
        initialFocus={phoneOutline ? closeButton : input}
        onClose={onClose}
        className={'reading-dialog reading-' + panel}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.target !== input.current) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = Math.max(0, Math.min(shown.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)));
            if (next >= limit) setLimit((n) => n + 60);
            setIndex(next);
          }
          if (e.key === 'Enter' && shown[active]) {
            e.preventDefault();
            void choose(shown[active].item);
          }
        }}
      >
        <div className="reading-query">
          <Icon size={23} aria-hidden />
          <input
            ref={input}
            type="search"
            aria-label={panel === 'global' ? '全局关键词' : '对话关键词'}
            maxLength={160}
            autoCorrect="off"
            spellCheck={false}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              reset();
            }}
            placeholder={messagesOnly ? '查找我发的消息' : hints[panel]}
            title={
              panel === 'global' || panel === 'search'
                ? '用双引号精确匹配，支持 from:me、from:ai、after:2026-12-20'
                : undefined
            }
            autoComplete="off"
          />
          {panel === 'search' && globalSearch && (
            <button
              className="reading-switch"
              type="button"
              onClick={() => {
                onClose();
                globalSearch(draft);
              }}
            >
              全局搜索
            </button>
          )}
          <button ref={closeButton} type="button" aria-label={'关闭' + title} onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        {!messagesOnly && <div className="reading-filter">
          {filters.map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={f === filter}
              onClick={() => {
                setFilter(f);
                onFilter?.(f);
                reset();
                if (!phoneOutline) input.current?.focus();
              }}
            >
              {f}
            </button>
          ))}
        </div>}
        <div
          className="reading-results"
          ref={list}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (limit < shown.length && el.scrollHeight - el.scrollTop - el.clientHeight < 180) setLimit((n) => n + 60);
          }}
        >
          {shown.slice(0, limit).map(({ item, match }, i) => {
            const members = item.group ? groups.get(item.group) : undefined;
            const Glyph = icons[item.category] ?? File;
            const detail = messagesOnly ? date(item.timestamp) : [item.category, date(item.timestamp), item.meta].filter(Boolean).join(' · ');
            return (
              <div key={item.id} className="reading-result" data-current={active === i} data-kind={item.category}>
                <button
                  type="button"
                  aria-current={i === active ? 'true' : undefined}
                  title={item.path || item.name.slice(0, 1000)}
                  aria-haspopup={panel === 'artifacts' ? 'dialog' : undefined}
                  aria-label={item.name.slice(0, 200)}
                  onFocus={() => setIndex(i)}
                  onClick={() => void choose(item)}
                >
                  <span className="reading-glyph">
                    <Glyph size={20} strokeWidth={1.7} />
                  </span>
                  <span className="reading-info">
                    <strong>{highlighted(item.name, match)}</strong>
                    {detail && item.category !== '章节' && <small>{detail}</small>}
                  </span>
                </button>
                {members && members.length > 1 && members[0].item === item && (
                  <button
                    type="button"
                    className="history-group"
                    aria-expanded={expanded.has(item.group!)}
                    onClick={() => {
                      const copy = new Set(expanded);
                      if (!copy.delete(item.group!)) copy.add(item.group!);
                      expand(copy);
                      setIndex(i);
                      input.current?.focus();
                    }}
                  >
                    {expanded.has(item.group!) ? '收起' : members.length + ' 条'}
                  </button>
                )}
                {panel === 'artifacts' && item.node && item.message && (
                  <button
                    className="reading-source"
                    type="button"
                    aria-label={'定位 ' + item.name + '出处'}
                    title="定位图表出处"
                    onClick={() => void choose(item, true)}
                  >
                    <MessageSquare size={17} />
                  </button>
                )}
              </div>
            );
          })}
          {!shown.length && (
            <div className="reading-empty">
              {pending
                ? '正在查找…'
                : draft
                  ? '没有匹配项，试试更短的关键词'
                  : panel === 'artifacts'
                    ? '暂无交付物'
                    : messagesOnly ? '暂无已发送的消息' : '暂无对话'}
            </div>
          )}
          {limit < shown.length && (
            <button type="button" className="reading-next" onClick={() => setLimit((n) => n + 60)}>
              显示更多
            </button>
          )}
        </div>
        <footer>
          <span role="status">
            {(pending || locating) && <LoaderCircle size={13} className="animate-spin" />}
            {locating
              ? '正在定位原消息…'
              : error ||
                problem ||
                (draft ? '找到 ' : '共 ') +
                  shown.length +
                  ' 项' +
                  (coverage ? ' · ' + coverage : pending ? ' · 正在读取历史' : '')}
          </span>
          {more ? (
            <button type="button" onClick={more}>
              继续搜索
            </button>
          ) : problem ? (
            <button type="button" onClick={retry}>
              重试
            </button>
          ) : (
            <span>↑ ↓ 选择　↵ {panel === 'artifacts' ? '打开' : '定位'}　Esc 关闭</span>
          )}
        </footer>
      </Dialog>
      {windowTarget && <HistoryWindow target={windowTarget} close={() => showWindow(undefined)} />}
    </>
  );
}

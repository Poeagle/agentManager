import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronDown, ChevronRight, Maximize2, Minimize2, Plus, RefreshCw, Search, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { knowledgeApi, knowledgeItemsKey, type KnowledgeChange, type KnowledgeEntry, type KnowledgeKind, type KnowledgeScope } from '../lib/shared-knowledge';
import { conversationClientId } from '../lib/conversation-timeline';
import { KnowledgeFilePath } from './KnowledgeFilePath';
import { formatDisplayTimestamp } from '../lib/display-clock';

type Draft = {
  operation: 'write' | 'archive' | 'restore';
  id: string; kind: KnowledgeKind; base: number; title: string; description: string; keywords: string;
  content: string; startup: boolean; reason: string; requestId: string; revision?: number; promotion?: KnowledgeEntry;
};

const fieldClass = 'w-full min-w-0 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5';
const buttonClass = 'rounded border border-[var(--border)] px-2 py-1 text-xs whitespace-nowrap hover:bg-[var(--bg-tertiary)] disabled:opacity-50';
const muted = 'text-[var(--text-secondary)]';
export type KnowledgeSelection = { scope: KnowledgeScope; kind: KnowledgeKind; id?: string };

function makeDraft(kind: KnowledgeKind, entry?: KnowledgeEntry, content?: string | null, requestId = conversationClientId()): Draft {
  return { operation: 'write', kind, id: entry?.id ?? '', base: entry?.revision ?? 0, title: entry?.title ?? '',
    description: entry?.description ?? '', keywords: entry?.keywords.join(', ') ?? '', startup: entry?.startup ?? false,
    content: content ?? '', reason: '', requestId };
}

export function ProjectKnowledgePanel({ projectId, projectName, onBack, initialSelection }: {
  projectId: string; projectName?: string; onBack: () => void; initialSelection?: KnowledgeSelection;
}) {
  const client = useQueryClient();
  const [scope, setScope] = useState<KnowledgeScope>(initialSelection?.scope ?? 'project');
  const [kind, setKind] = useState<KnowledgeKind>(initialSelection?.kind ?? 'memory');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<string | undefined>(initialSelection?.id);
  const [version, setVersion] = useState<number>();
  const [legacyDraftId, setLegacyDraftId] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [editRequestId, setEditRequestId] = useState<string>();
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState(false);
  const detailPanel = useRef<HTMLElement>(null);
  const listId = `knowledge-items-${projectId}`;
  const prefix = ['shared-knowledge'] as const;
  const key = [...prefix, projectId, scope];
  const items = useQuery({ queryKey: knowledgeItemsKey(scope, projectId, kind, query, true),
    queryFn: () => knowledgeApi.list(scope, projectId, kind, query, true) });
  const canWrite = items.data?.can_write ?? false;
  const canRecover = items.data?.can_recover_drafts ?? false;
  const legacyDrafts = useQuery({ queryKey: [...key, 'drafts'], queryFn: () => knowledgeApi.legacyDrafts(scope, projectId), enabled: canRecover });
  const detail = useQuery({ queryKey: [...key, 'item', kind, selection, version], enabled: !!selection && !draft,
    queryFn: () => knowledgeApi.read(scope, projectId, kind, selection!, version) });
  const legacy = useQuery({ queryKey: [...key, 'draft', legacyDraftId], enabled: !!legacyDraftId && canRecover,
    queryFn: () => knowledgeApi.legacyDraft(scope, projectId, legacyDraftId!) });
  const refresh = () => client.invalidateQueries({ queryKey: prefix });
  const submit = useMutation({
    mutationFn: (value: Draft) => {
      const base = { request_id: value.requestId, kind: value.kind, item_id: value.id,
        base_revision: value.base, reason: value.reason };
      const change: KnowledgeChange = value.operation === 'write'
        ? { ...base, operation: 'write', title: value.title, description: value.description, content: value.content,
            keywords: value.keywords.split(/[,，]/).map(word => word.trim()).filter(Boolean), startup: value.startup }
        : value.operation === 'restore' ? { ...base, operation: 'restore', revision: value.revision! }
        : { ...base, operation: 'archive' };
      return value.promotion
        ? knowledgeApi.promote(projectId, value.promotion, change)
        : knowledgeApi.write(scope, projectId, change);
    },
    onSuccess: ({ item }, value) => {
      setDraft(undefined);
      setEditRequestId(undefined);
      setVersion(undefined);
      setSelection(value.promotion ? undefined : item.id);
      setNotice(value.promotion ? '平台版本已生效。' : item.archived ? '已归档。' : '已保存并生效。');
      void refresh();
    },
  });
  const saveLegacy = useMutation({
    mutationFn: (id: string) => knowledgeApi.saveLegacyDraft(scope, projectId, id),
    onSuccess: ({ item }) => {
      setLegacyDraftId(undefined); setKind(item.kind); setSelection(item.id);
      setNotice(item.archived ? '已归档。' : '已保存并生效。'); void refresh();
    },
  });
  const resetSelection = () => {
    setSelection(undefined); setVersion(undefined); setLegacyDraftId(undefined); setDraft(undefined);
    setEditRequestId(undefined); setExpanded(false); setNotice(''); submit.reset(); saveLegacy.reset();
  };
  const start = (value: Draft) => { submit.reset(); setNotice(''); setLegacyDraftId(undefined); setDraft(value); };
  const error = items.error ?? legacyDrafts.error ?? detail.error ?? legacy.error ?? submit.error ?? saveLegacy.error;
  const entry = detail.data?.item;
  const latest = detail.data?.history?.[0] ?? entry;
  const editor = draft ?? (editRequestId && entry ? makeDraft(kind, entry, detail.data?.content, editRequestId) : undefined);
  const detailVisible = !!(selection || legacyDraftId || editor);
  useEffect(() => {
    if (detailVisible) detailPanel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [detailVisible, selection, legacyDraftId]);

  return <section className="h-full min-h-0 flex flex-col bg-[var(--bg-primary)] text-[var(--text-primary)]" aria-label="共享知识">
    <header className="border-b border-[var(--border)]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-2.5 pb-1.5">
        <button type="button" className="inline-flex h-8 shrink-0 items-center gap-1 rounded px-1 text-xs hover:bg-[var(--bg-tertiary)]" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />返回 Skills
        </button>
        <h2 className="flex-1 whitespace-nowrap text-sm font-semibold">共享知识</h2>
        {detailVisible && <button type="button" aria-controls={listId} aria-pressed={expanded} title={expanded ? '恢复列表与详情' : '放大知识详情'}
          aria-label={expanded ? '恢复列表与详情' : '放大知识详情'} className={buttonClass + ' inline-flex size-8 shrink-0 items-center justify-center px-0'}
          onClick={() => setExpanded(!expanded)}>
          {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
        </button>}
        {canWrite && <button type="button" className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--accent)] px-2.5 text-xs font-medium text-white" onClick={() => start(makeDraft(kind))}>
          <Plus size={14} aria-hidden="true" />{kind === 'memory' ? '新建记忆' : '新建 Skill'}
        </button>}
      </div>
      <div className="flex flex-wrap items-center gap-2 px-3 pt-1 pb-2.5">
        <div role="group" aria-label="知识类型" className="inline-flex shrink-0 rounded-md bg-[var(--bg-secondary)] p-0.5">
          {([{ value: 'memory', label: '记忆' }, { value: 'skill', label: 'Skills' }] as const).map(({ value, label }) =>
            <button key={value} type="button" aria-pressed={kind === value} onClick={() => { if (kind !== value) { resetSelection(); setKind(value); } }}
              className="rounded px-2.5 py-1 text-xs whitespace-nowrap aria-pressed:bg-[var(--bg-primary)] aria-pressed:font-semibold aria-pressed:shadow-sm">{label}</button>)}
        </div>
        <select aria-label="知识作用域" className={buttonClass + ' h-8 shrink-0 bg-[var(--bg-primary)]'} value={scope} onChange={event => {
          resetSelection(); setScope(event.target.value as KnowledgeScope);
        }}><option value="project">当前项目</option><option value="platform">全平台</option></select>
        <form role="search" className="flex h-8 min-w-[140px] flex-1 max-w-md items-center rounded-md border border-[var(--border)] focus-within:ring-1 focus-within:ring-[var(--accent)]"
          onSubmit={event => { event.preventDefault(); resetSelection(); setQuery(search.trim()); }}>
          <input aria-label="搜索共享知识" placeholder="搜索标题或关键词" className="w-full min-w-0 bg-transparent px-2 text-xs outline-none" maxLength={160} value={search} onChange={event => setSearch(event.target.value)} />
          {!!(search || query) && <button type="button" className="shrink-0 rounded p-1 hover:bg-[var(--bg-tertiary)]" aria-label="清除共享知识搜索"
            onClick={() => { resetSelection(); setSearch(''); setQuery(''); }}><X size={13} aria-hidden="true" /></button>}
          <button type="submit" className="mr-0.5 shrink-0 rounded p-1 hover:bg-[var(--bg-tertiary)]" aria-label="搜索"><Search size={15} aria-hidden="true" /></button>
        </form>
        <button className={buttonClass + ' h-8 shrink-0'} type="button" aria-label="刷新共享知识" title="刷新共享知识" onClick={() => { void refresh(); }}>
          <RefreshCw size={14} aria-hidden="true" className={items.isFetching ? 'animate-spin' : ''} />
        </button>
      </div>
    </header>
    {notice && <p role="status" className="px-3 py-1.5 text-xs">{notice}</p>}
    {error && <p role="alert" className="px-3 py-1.5 text-xs text-[var(--error)]">{error.message}</p>}
    <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-secondary)] p-3 sm:p-5">
      <div id={listId} hidden={expanded} className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg-primary)]">
        {items.isLoading && <p role="status" className="p-4 text-xs">正在读取共享知识…</p>}
        {items.data?.items.length === 0 && <p className={'p-4 text-sm ' + muted}>暂无匹配条目</p>}
        {!!items.data?.items.length && <div className="overflow-x-auto" tabIndex={0} aria-label="共享知识条目">
          <table aria-label={kind === 'memory' ? '共享记忆' : '共享 Skills'} className="w-full min-w-[690px] table-fixed text-left text-xs">
            <thead className="bg-[var(--bg-secondary)] text-[var(--text-secondary)]">
              <tr className="border-b border-[var(--border)]">
                <th scope="col" className="w-28 px-3 py-2.5 font-medium">所属项目</th>
                <th scope="col" className="w-[21%] px-3 py-2.5 font-medium">标题</th>
                <th scope="col" className="px-3 py-2.5 font-medium">内容</th>
                <th scope="col" className="w-36 px-3 py-2.5 font-medium">更新时间</th>
                <th scope="col" className="w-20 px-3 py-2.5 font-medium">当前版本</th>
                <th scope="col" className="w-36 px-3 py-2.5 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>{items.data.items.map(item => {
              const current = selection === item.id && !legacyDraftId;
              return <tr key={item.id} data-selected={current} className="border-b border-[var(--border)] last:border-b-0 hover:bg-[var(--bg-secondary)] data-[selected=true]:bg-[var(--bg-secondary)]">
                <td className="px-3 py-2.5 text-[var(--text-secondary)]"><span className="block truncate" title={projectName}>{scope === 'platform' ? '全平台' : projectName ?? '当前项目'}</span></td>
                <th scope="row" className="break-words px-3 py-2.5 font-semibold">{item.title}{item.archived && <span className="ml-1 font-normal text-[var(--text-secondary)]">已归档</span>}</th>
                <td className="px-3 py-2.5 text-[var(--text-secondary)]"><span className="line-clamp-2 break-words leading-relaxed" title={item.preview}>{item.preview || (item.archived ? '—' : item.description)}</span></td>
                <td className="whitespace-nowrap px-3 py-2.5 text-[var(--text-secondary)]"><time dateTime={item.published_at}>{formatDisplayTimestamp(item.published_at)}</time></td>
                <td className="px-3 py-2.5 tabular-nums">v{item.revision}</td>
                <td className="px-2 py-2 text-right">
                  <div className="inline-flex gap-1 whitespace-nowrap">
                    <button type="button" aria-expanded={current} aria-controls={`${listId}-detail`} className="inline-flex items-center gap-0.5 rounded px-1 py-1.5 text-[var(--accent)] hover:bg-[var(--bg-tertiary)]"
                      onClick={() => { resetSelection(); if (!current || editor) setSelection(item.id); }}>
                      {current ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}详情
                    </button>
                    {canWrite && !item.archived && <>
                      <button type="button" className="rounded px-1 py-1.5 hover:bg-[var(--bg-tertiary)]" onClick={() => {
                        resetSelection(); setSelection(item.id); setEditRequestId(conversationClientId());
                      }}>编辑</button>
                      <button type="button" title="归档条目，可从历史版本恢复" className="rounded px-1 py-1.5 text-[var(--error)] hover:bg-[var(--bg-tertiary)]"
                        onClick={() => { resetSelection(); setSelection(item.id); start({ ...makeDraft(kind, item), operation: 'archive' }); }}>删除</button>
                    </>}
                  </div>
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>}
        {canRecover && !!legacyDrafts.data?.drafts.length && <div className="mt-3 border-t border-[var(--border)] pt-2">
          <h3 className="px-2 pb-1 text-xs font-semibold">旧版草稿</h3>
          {legacyDrafts.data.drafts.map(item => <button key={item.id} type="button" aria-current={legacyDraftId === item.id}
            className="w-full rounded px-2 py-2 text-left text-xs hover:bg-[var(--bg-tertiary)] aria-[current=true]:bg-[var(--bg-tertiary)]"
            onClick={() => { resetSelection(); setLegacyDraftId(item.id); }}>{item.title} · {item.kind === 'skill' ? 'Skill' : '记忆'}</button>)}
        </div>}
      </div>
      {detailVisible && <section ref={detailPanel} id={`${listId}-detail`} aria-label="知识详情" className={`${expanded ? '' : 'mt-3'} min-w-0 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-4 sm:p-6`}>
        <div className="mb-2 flex justify-end"><button type="button" aria-label="关闭知识详情" title="关闭知识详情" className="rounded p-1 hover:bg-[var(--bg-tertiary)]" onClick={resetSelection}><X size={15} aria-hidden="true" /></button></div>
        {editor ? <KnowledgeDraft draft={editor} onChange={setDraft} disabled={submit.isPending}
          onSubmit={event => { event.preventDefault(); submit.mutate(editor); }} onCancel={() => { setDraft(undefined); setEditRequestId(undefined); }} />
          : legacy.data ? <div>
            <h3 className="font-semibold text-sm">{legacy.data.draft.title}</h3>
            <p className="my-2 whitespace-pre-wrap text-sm">{legacy.data.draft.reason}</p>
            <p className={'text-xs ' + muted}>基线 v{legacy.data.draft.base_revision}</p>
            <div className="my-3 grid gap-2 lg:grid-cols-2">
              <div><h4 className="text-xs font-semibold">原版本</h4><KnowledgeText content={legacy.data.before} /></div>
              <div><h4 className="text-xs font-semibold">草稿正文</h4><KnowledgeText content={legacy.data.after} /></div>
            </div>
            <button type="button" className={buttonClass} disabled={saveLegacy.isPending} onClick={() => saveLegacy.mutate(legacyDraftId!)}>保存为现行版本</button>
          </div> : entry && latest ? <article className={`mx-auto w-full ${expanded ? 'max-w-6xl' : 'max-w-4xl'}`}>
            <header className="mb-4 border-b border-[var(--border)] pb-3">
              <h3 className="break-words text-base font-semibold">{entry.title} <span className="whitespace-nowrap text-xs font-medium text-[var(--text-secondary)]">· v{entry.revision}</span></h3>
              <p className={'mt-1 text-xs leading-relaxed ' + muted}>{entry.description}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
              {canWrite && entry.revision < latest.revision && !entry.archived && <button type="button" className={buttonClass}
                onClick={() => start({ ...makeDraft(kind, latest), operation: 'restore', revision: entry.revision })}>恢复此版本</button>}
              {items.data?.can_promote && entry.revision === latest.revision && !entry.archived && <button type="button" className={buttonClass}
                onClick={() => start({ ...makeDraft(kind, entry, detail.data?.content), base: 0, promotion: entry })}>推广到平台</button>}
                {detail.data?.history && detail.data.history.length > 1 && <select aria-label="历史版本" className={buttonClass} value={version ?? ''} onChange={event => setVersion(event.target.value ? Number(event.target.value) : undefined)}>
                  <option value="">当前版本</option>
                  {detail.data.history.slice(1).map(item => <option value={item.revision} key={item.revision}>v{item.revision}{item.archived ? ' · 已归档' : ''}</option>)}
                </select>}
              </div>
            </header>
            <div className="markdown-preview min-w-0 break-words [&_pre]:max-w-full [&_pre]:overflow-auto">
              {detail.data?.content ? <ReactMarkdown skipHtml disallowedElements={['img']} remarkPlugins={[remarkGfm]}>
                {kind === 'skill' ? detail.data.content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '') : detail.data.content}
              </ReactMarkdown> : <p className={muted}>无正文</p>}
            </div>
            <footer className="mt-5 border-t border-[var(--border)] pt-3">
              {detail.data?.body_path && <KnowledgeFilePath path={detail.data.body_path} />}
              {(entry.reason || entry.source?.tab_id || entry.source?.item_id || entry.source?.message_id) && <details className={'mt-2 text-xs ' + muted}>
                <summary className="cursor-pointer">保存依据与来源</summary>
                {entry.reason && <p className="mt-2 whitespace-pre-wrap break-words">{entry.reason}</p>}
                <p className="mt-1 break-words">
                  {entry.source?.tab_id && `来源标签 ${entry.source.tab_id} `}
                  {entry.source?.item_id && `来源 ${entry.source.item_id} v${entry.source.item_revision} `}
                  {entry.source?.message_id && `归档消息 ${entry.source.message_id}`}
                </p>
              </details>}
            </footer>
          </article> : (detail.isFetching || legacy.isFetching) ? <p role="status" className="text-xs">正在读取条目…</p> : null}
      </section>}
    </div>
  </section>;
}

function KnowledgeText({ content }: { content: string | null }) {
  return <pre className="mt-1 max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] p-2 text-sm">
    {content ?? '无正文'}
  </pre>;
}

function KnowledgeDraft({ draft, onChange, onSubmit, onCancel, disabled }: {
  draft: Draft; onChange: (value: Draft) => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void; disabled: boolean;
}) {
  const write = draft.operation === 'write';
  const fields = [{ key: 'id', label: '条目 ID', max: 64, required: true }, { key: 'title', label: '标题', max: 120, required: true },
    { key: 'description', label: '用途', max: 300, required: true }, { key: 'keywords', label: '关键词（逗号分隔）', max: 300, required: false }] as const;
  return <form onSubmit={onSubmit} className="flex flex-col gap-2">
    <h3 className="font-semibold text-sm">{draft.promotion ? '推广到平台' : write ? '编辑共享知识' : draft.operation === 'archive' ? '归档条目' : '恢复版本'}</h3>
    {write && <>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{fields.map(({ key, label, max, required }) =>
        <label key={key} className="text-xs">{label}
          <input className={fieldClass} maxLength={max} required={required} value={draft[key]} readOnly={key === 'id' && draft.base > 0}
            pattern={key === 'id' ? '[a-z0-9][a-z0-9_\\-]{0,63}' : undefined}
            onChange={event => onChange({ ...draft, [key]: event.target.value })} />
        </label>)}</div>
      {draft.kind === 'memory' && <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" checked={draft.startup} onChange={event => onChange({ ...draft, startup: event.target.checked })} />纳入新会话常用记忆
      </label>}
      <label className="text-xs">Markdown 正文
        <textarea className={fieldClass} required rows={8} value={draft.content} maxLength={draft.kind === 'memory' ? 2400 : 48000}
          onChange={event => onChange({ ...draft, content: event.target.value })} />
      </label>
    </>}
    <label className="text-xs">变更原因与验证依据
      <textarea className={fieldClass} required rows={2} maxLength={600} value={draft.reason}
        onChange={event => onChange({ ...draft, reason: event.target.value })} />
    </label>
    <div className="flex flex-wrap gap-2">
      <button className={buttonClass} type="submit" disabled={disabled}>
        {draft.promotion ? '保存到平台' : draft.operation === 'archive' ? '确认归档' : draft.operation === 'restore' ? '确认恢复' : '保存'}
      </button>
      <button className={buttonClass} type="button" onClick={onCancel} disabled={disabled}>取消</button>
    </div>
  </form>;
}

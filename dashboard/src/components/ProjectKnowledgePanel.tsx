import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BookOpen, RefreshCw } from 'lucide-react';
import { knowledgeApi, type KnowledgeChange, type KnowledgeEntry, type KnowledgeKind, type KnowledgeScope } from '../lib/shared-knowledge';
import { conversationClientId } from '../lib/conversation-timeline';
import { KnowledgeFilePath } from './KnowledgeFilePath';

type Draft = {
  operation: 'write' | 'archive' | 'restore';
  id: string; kind: KnowledgeKind; base: number; title: string; description: string; keywords: string;
  content: string; startup: boolean; reason: string; requestId: string; revision?: number; promotion?: KnowledgeEntry;
};

const fieldClass = 'w-full min-w-0 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5';
const buttonClass = 'rounded border border-[var(--border)] px-2 py-1 text-xs hover:bg-[var(--bg-tertiary)] disabled:opacity-50';
const muted = 'text-[var(--text-secondary)]';

function makeDraft(kind: KnowledgeKind, entry?: KnowledgeEntry, content?: string | null): Draft {
  return { operation: 'write', kind, id: entry?.id ?? '', base: entry?.revision ?? 0, title: entry?.title ?? '',
    description: entry?.description ?? '', keywords: entry?.keywords.join(', ') ?? '', startup: entry?.startup ?? false,
    content: content ?? '', reason: '', requestId: conversationClientId() };
}

export function ProjectKnowledgePanel({ projectId, onBack }: { projectId: string; onBack: () => void }) {
  const client = useQueryClient();
  const [scope, setScope] = useState<KnowledgeScope>('project');
  const [kind, setKind] = useState<KnowledgeKind>('memory');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<string>();
  const [version, setVersion] = useState<number>();
  const [legacyDraftId, setLegacyDraftId] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState('');
  const prefix = ['shared-knowledge'] as const;
  const key = [...prefix, projectId, scope];
  const items = useQuery({ queryKey: [...key, 'items', kind, query],
    queryFn: () => knowledgeApi.list(scope, projectId, kind, query) });
  const canWrite = items.data?.can_write ?? false;
  const canRecover = items.data?.can_recover_drafts ?? false;
  const legacyDrafts = useQuery({ queryKey: [...key, 'drafts'], queryFn: () => knowledgeApi.legacyDrafts(scope, projectId), enabled: canRecover });
  const detail = useQuery({ queryKey: [...key, 'item', kind, selection, version], enabled: !!selection,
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
    setNotice(''); submit.reset(); saveLegacy.reset();
  };
  const start = (value: Draft) => { submit.reset(); setNotice(''); setLegacyDraftId(undefined); setDraft(value); };
  const error = items.error ?? legacyDrafts.error ?? detail.error ?? legacy.error ?? submit.error ?? saveLegacy.error;
  const entry = detail.data?.item;
  const latest = detail.data?.history?.[0] ?? entry;

  return <section className="h-full min-h-0 flex flex-col bg-[var(--bg-primary)] text-[var(--text-primary)]" aria-label="共享知识">
    <header className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-3 py-2">
      <button type="button" className={buttonClass} onClick={onBack}><ArrowLeft size={13} className="inline mr-1" />返回 Skills</button>
      <h2 className="font-semibold text-sm">共享知识</h2>
      <select aria-label="知识作用域" className={buttonClass} value={scope} onChange={event => {
        resetSelection(); setScope(event.target.value as KnowledgeScope);
      }}><option value="project">当前项目</option><option value="platform">全平台</option></select>
      <select aria-label="知识类型" className={buttonClass} value={kind} onChange={event => {
        resetSelection(); setKind(event.target.value as KnowledgeKind);
      }}><option value="memory">记忆</option><option value="skill">Skill</option></select>
      <form className="flex min-w-0 items-center gap-1" onSubmit={event => { event.preventDefault(); resetSelection(); setQuery(search.trim()); }}>
        <input aria-label="搜索共享知识" placeholder="搜索标题或关键词" className={fieldClass + ' text-xs'} maxLength={160} value={search} onChange={event => setSearch(event.target.value)} />
        <button className={buttonClass} type="submit">搜索</button>
      </form>
      <button className={buttonClass} type="button" aria-label="刷新共享知识" onClick={() => { void refresh(); }}><RefreshCw size={13} /></button>
      {canWrite && <button type="button" className={buttonClass} onClick={() => start(makeDraft(kind))}>{kind === 'memory' ? '新建记忆' : '新建 Skill'}</button>}
    </header>
    {notice && <p role="status" className="px-3 py-1.5 text-xs">{notice}</p>}
    {error && <p role="alert" className="px-3 py-1.5 text-xs text-[var(--error)]">{error.message}</p>}
    <div className="grid min-h-0 flex-1 overflow-auto grid-cols-1 md:grid-cols-[minmax(155px,240px)_minmax(0,1fr)]">
      <aside className="border-b md:border-b-0 md:border-r border-[var(--border)] p-2">
        {items.isLoading && <p role="status" className="text-xs">正在读取共享知识…</p>}
        {items.data?.items.length === 0 && <p className={'text-xs px-1 py-2 ' + muted}>暂无匹配条目</p>}
        {items.data?.items.map(item => <button key={item.id} type="button" aria-current={selection === item.id}
          className="w-full rounded px-2 py-2 text-left hover:bg-[var(--bg-tertiary)] aria-[current=true]:bg-[var(--bg-tertiary)]"
          onClick={() => { resetSelection(); setSelection(item.id); }}>
          <span className="block text-sm break-words">{item.title}</span>
          <span className={'text-xs ' + muted}>v{item.revision}{item.archived ? ' · 已归档' : ''} · {item.description}</span>
        </button>)}
        {canRecover && !!legacyDrafts.data?.drafts.length && <div className="mt-3 border-t border-[var(--border)] pt-2">
          <h3 className="px-2 pb-1 text-xs font-semibold">旧版草稿</h3>
          {legacyDrafts.data.drafts.map(item => <button key={item.id} type="button" aria-current={legacyDraftId === item.id}
            className="w-full rounded px-2 py-2 text-left text-xs hover:bg-[var(--bg-tertiary)] aria-[current=true]:bg-[var(--bg-tertiary)]"
            onClick={() => { resetSelection(); setLegacyDraftId(item.id); }}>{item.title} · {item.kind === 'skill' ? 'Skill' : '记忆'}</button>)}
        </div>}
      </aside>
      <div className="min-w-0 p-3">
        {draft ? <KnowledgeDraft draft={draft} onChange={setDraft} disabled={submit.isPending}
          onSubmit={event => { event.preventDefault(); submit.mutate(draft); }} onCancel={() => setDraft(undefined)} />
          : legacy.data ? <div>
            <h3 className="font-semibold text-sm">{legacy.data.draft.title}</h3>
            <p className="my-2 whitespace-pre-wrap text-sm">{legacy.data.draft.reason}</p>
            <p className={'text-xs ' + muted}>基线 v{legacy.data.draft.base_revision}</p>
            <div className="my-3 grid gap-2 lg:grid-cols-2">
              <div><h4 className="text-xs font-semibold">原版本</h4><KnowledgeText content={legacy.data.before} /></div>
              <div><h4 className="text-xs font-semibold">草稿正文</h4><KnowledgeText content={legacy.data.after} /></div>
            </div>
            <button type="button" className={buttonClass} disabled={saveLegacy.isPending} onClick={() => saveLegacy.mutate(legacyDraftId!)}>保存为现行版本</button>
          </div> : entry && latest ? <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold text-sm mr-1">{entry.title} · v{entry.revision}</h3>
              {canWrite && entry.revision === latest.revision && !entry.archived && <>
                <button type="button" className={buttonClass} onClick={() => start(makeDraft(kind, entry, detail.data?.content))}>编辑</button>
                <button type="button" className={buttonClass} onClick={() => start({ ...makeDraft(kind, entry), operation: 'archive' })}>归档</button>
              </>}
              {canWrite && entry.revision < latest.revision && !entry.archived && <button type="button" className={buttonClass}
                onClick={() => start({ ...makeDraft(kind, latest), operation: 'restore', revision: entry.revision })}>恢复此版本</button>}
              {items.data?.can_promote && entry.revision === latest.revision && !entry.archived && <button type="button" className={buttonClass}
                onClick={() => start({ ...makeDraft(kind, entry, detail.data?.content), base: 0, promotion: entry })}>推广到平台</button>}
              {detail.data?.body_path && <KnowledgeFilePath path={detail.data.body_path} />}
            </div>
            <p className={'my-2 text-xs ' + muted}>{entry.description}</p>
            {detail.data?.history && detail.data.history.length > 1 && <label className="text-xs flex items-center gap-2">版本
              <select aria-label="历史版本" className={buttonClass} value={version ?? ''} onChange={event => setVersion(event.target.value ? Number(event.target.value) : undefined)}>
                <option value="">当前版本</option>
                {detail.data.history.slice(1).map(item => <option value={item.revision} key={item.revision}>v{item.revision}{item.archived ? ' · 已归档' : ''}</option>)}
              </select>
            </label>}
            {entry.reason && <p className={'my-2 text-xs whitespace-pre-wrap ' + muted}>{entry.reason}</p>}
            {(entry.source?.tab_id || entry.source?.item_id || entry.source?.message_id) && <p className={'my-2 text-xs ' + muted}>
              {entry.source.tab_id && `来源标签 ${entry.source.tab_id} `}
              {entry.source.item_id && `来源 ${entry.source.item_id} v${entry.source.item_revision} `}
              {entry.source.message_id && `归档消息 ${entry.source.message_id}`}
            </p>}
            <KnowledgeText content={detail.data?.content ?? null} />
          </div> : (detail.isFetching || legacy.isFetching) ? <p role="status" className="text-xs">正在读取条目…</p>
            : <p className={'flex items-center gap-2 text-sm ' + muted}><BookOpen size={15} />选择条目查看</p>}
      </div>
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

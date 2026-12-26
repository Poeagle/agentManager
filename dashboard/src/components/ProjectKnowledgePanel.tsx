import { KnowledgeDreams } from './KnowledgeDreams';
import type { Project } from '../lib/api';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Plus, RefreshCw, Search, X } from 'lucide-react';
import { knowledgeApi, knowledgeEntryKey, knowledgeItemsKey, knowledgeScopeLabels, type KnowledgeChange, type KnowledgeEntry, type KnowledgeKind, type KnowledgeScope } from '../lib/shared-knowledge';
import { conversationClientId } from '../lib/conversation-timeline';
import { SkillPackagePreview } from './CollaborationSkillPanel';
import { KnowledgeArchiveDialog } from './KnowledgeArchiveDialog';
import { KnowledgeFileDialog } from './KnowledgeFileDialog';
import { MarkdownFileView } from './MarkdownFileView';
import { KnowledgeMarkdown } from './KnowledgeMarkdown';
import { PersonalKnowledgeAccessDialog } from './PersonalKnowledgeAccessDialog';
import { DataTable } from './table/DataTable';
import { useTableModel, type TableColumn } from './table/use-table-model';
import { formatDisplayTimestamp, useDisplayClock } from '../lib/display-clock';

const preferenceLabels = { candidate:'待验证', stable:'已验证', disputed:'有冲突，已暂停', explicit:'本人指定', stale:'已过期，待验证' };
type Draft = {
  preference?: KnowledgeEntry['preference'];
  signal?: 'explicit' | 'clear';
  operation: 'write' | 'restore';
  restoreRevision?: number;
  id: string; kind: KnowledgeKind; base: number; title: string; description: string; keywords: string;
  content: string; reason: string; requestId: string; promotion?: KnowledgeEntry;
};

const fieldClass = 'w-full min-w-0 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5';
const buttonClass = 'rounded border border-[var(--border)] px-2 py-1 text-xs whitespace-nowrap hover:bg-[var(--bg-tertiary)] disabled:opacity-50';
const muted = 'text-[var(--text-secondary)]';

function makeDraft(kind: KnowledgeKind, entry?: KnowledgeEntry, content?: string | null, requestId = conversationClientId()): Draft {
  return { operation: 'write', kind, preference:entry?.preference, id: entry?.id ?? '', base: entry?.revision ?? 0, title: entry?.title ?? '',
    description: entry?.description ?? '', keywords: entry?.keywords.join(', ') ?? '',
    content: content ?? '', reason: '', requestId };
}

type ProjectKnowledgeEntry = KnowledgeEntry & { projectId: string; projectName: string; canWrite: boolean };

export function ProjectKnowledgePanel({ projects, currentUserId, onBack }: {
  projects: readonly Project[]; currentUserId?: string; onBack: () => void;
}) {
  useDisplayClock();
  const client = useQueryClient();
  const [range, setRange] = useState<'project' | 'platform'>('project');
  const [privateOnly, setPrivateOnly] = useState(false);
  const scope: KnowledgeScope = privateOnly ? `private-${range}` : range;
  const [dreams,setDreams] = useState(false);
  const [dreamProject,setDreamProject] = useState('');
  const [kind, setKind] = useState<KnowledgeKind>('memory');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Pick<KnowledgeEntry, 'id' | 'owner_id'>>();
  const [projectId, setProjectId] = useState('');
  const [managingAccess, setManagingAccess] = useState(false);
  const [legacyDraftId, setLegacyDraftId] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [editRequestId, setEditRequestId] = useState<string>();
  const [notice, setNotice] = useState('');
  const [archive, setArchive] = useState<{ projectId: string; item: KnowledgeEntry; permanent?: boolean }>();
  const prefix = ['shared-knowledge'] as const;
  const keyFor = (id: string) => [...prefix, id, scope, currentUserId] as const;
  const key = keyFor(projectId);
  const locations = range === 'platform' ? [{ id: '', name: '全平台' }] : projects;
  const queries = useQueries({ queries: locations.map(project => ({
    queryKey: knowledgeItemsKey(scope, project.id, kind, query, true, currentUserId),
    queryFn: ({ signal }: { signal: AbortSignal }) => knowledgeApi.list(scope, project.id, kind, query, true, signal), retry: false,
  })) });
  const results = locations.map((project, index) => ({ project, query: queries[index] }));
  const writableProjects = results.filter(result => result.query.data?.can_write).map(result => result.project);
  const selectedDream = writableProjects.find(p=>p.id===dreamProject) ?? writableProjects[0];
  const items = results.flatMap(({ project, query }): ProjectKnowledgeEntry[] => (query.data?.items ?? []).map(item => ({
    ...item, projectId: project.id, projectName: project.name, canWrite: !!query.data?.can_write,
  })));
  const access = results.find(result => result.project.id === projectId)?.query.data;
  const canWrite = !!access?.can_write;
  const canRecover = !!access?.can_recover_drafts;
  const recoveryProjects = results.filter(result => result.query.data?.can_recover_drafts).map(result => result.project);
  const legacyQueries = useQueries({ queries: recoveryProjects.map(({ id }) => ({
    queryKey: [...keyFor(id), 'drafts'], queryFn: () => knowledgeApi.legacyDrafts(scope, id), retry: false,
  })) });
  const legacyDrafts = recoveryProjects.flatMap((project, index) => (legacyQueries[index].data?.drafts ?? [])
    .map(item => ({ ...item, projectId: project.id, projectName: project.name })));
  const detail = useQuery({ queryKey: [...key, 'item', kind, selection && knowledgeEntryKey(selection)], enabled: !!selection && !draft, retry: selection?.owner_id ? false : undefined,
    queryFn: () => knowledgeApi.read(scope, projectId, kind, selection!.id, selection!.owner_id) });
  const preview = useQuery({
    queryKey: [...key, 'history', kind, draft?.id, draft?.restoreRevision],
    enabled: !!draft?.restoreRevision && canWrite, retry: false,
    queryFn: () => knowledgeApi.read(scope, projectId, kind, draft!.id, undefined, draft!.restoreRevision),
  });
  const legacy = useQuery({ queryKey: [...key, 'draft', legacyDraftId], enabled: !!legacyDraftId && canRecover,
    queryFn: () => knowledgeApi.legacyDraft(scope, projectId, legacyDraftId!) });
  const refresh = () => client.invalidateQueries({ queryKey: prefix });
  const submit = useMutation({
    mutationFn: (value: Draft) => {
      if (!canWrite) throw new Error('请选择可写入的项目');
      const base = { request_id: value.requestId, kind: value.kind, item_id: value.id,
        base_revision: value.base, reason: value.reason };
      const change: KnowledgeChange = value.operation === 'write'
        ? { ...base, operation: 'write', title: value.title, description: value.description, content: value.content,
            ...(value.signal && {preference_signal:value.signal}),
            keywords: value.keywords.split(/[,，]/).map(word => word.trim()).filter(Boolean) }
        : { ...base, operation: 'restore', revision: value.restoreRevision ?? value.base };
      return value.promotion
        ? knowledgeApi.promote(projectId, value.promotion, change)
        : knowledgeApi.write(scope, projectId, change);
    },
    onSuccess: ({ item }, value) => {
      setDraft(undefined);
      setEditRequestId(undefined);
      setSelection(value.promotion ? undefined : { id: item.id });
      setNotice(value.promotion ? '平台条目已生效。' : item.archived ? '已归档。' : '已保存并生效。');
      void refresh();
    },
  });
  const saveLegacy = useMutation({
    mutationFn: (id: string) => knowledgeApi.saveLegacyDraft(scope, projectId, id),
    onSuccess: ({ item }) => {
      setLegacyDraftId(undefined); setKind(item.kind); setSelection({ id: item.id });
      setNotice(item.archived ? '已归档。' : '已保存并生效。'); void refresh();
    },
  });
  const resetSelection = () => {
    setSelection(undefined); setLegacyDraftId(undefined); setDraft(undefined); setProjectId('');
    setManagingAccess(false);
    setEditRequestId(undefined); setNotice(''); submit.reset(); saveLegacy.reset();
  };
  const start = (value: Draft) => { submit.reset(); setNotice(''); setLegacyDraftId(undefined); setDraft(value); };
  const entry = detail.isError ? undefined : detail.data?.item;
  const grantScope = scope === 'private-project' || scope === 'private-platform' ? scope : undefined;
  const canPurge = kind === 'memory' && !!access?.can_purge_memory && !selection?.owner_id;
  const canGrant = !!grantScope && canWrite && !selection?.owner_id && !!entry;
  const editor = draft ?? (editRequestId && entry ? makeDraft(kind, entry, detail.data?.content, editRequestId) : undefined);
  const tableError = [...queries, ...legacyQueries].find(result => result.error)?.error;
  const detailError = detail.error ?? legacy.error ?? submit.error ?? saveLegacy.error;
  const detailTitle = editor ? draftTitle(editor) : entry?.title ?? legacy.data?.draft.title ?? '知识详情';
  const columns: TableColumn<ProjectKnowledgeEntry>[] = [
    { key: 'project', title: '所属项目', value: item => item.projectName, filterMode: 'enum' },
    { key: 'title', title: '标题', value: item => item.title, filterMode: 'text' },
    { key: 'preview', title: '内容', value: knowledgePreview, filterMode: 'text' },
    { key: 'reads', title: 'Agent 读取', value: item => item.agent_read_count ?? 0, kind: 'number' },
    { key: 'updated', title: '更新时间', value: item => item.published_at, kind: 'date', filterMode: 'text',
      format: value => formatDisplayTimestamp(String(value)) },
    { key: 'revision', title: '版本', value: item => item.revision, kind: 'number', format: value => `v${value}` },
  ];
  const model = useTableModel(items, columns, { key: 'updated', direction: 'desc' });

  let detailDialog: ReactNode;
  if (!managingAccess && (selection || legacyDraftId || editor)) {
    const reads = entry && <p className={'mb-2 text-xs tabular-nums ' + muted}>Agent 读取 {entry.agent_read_count ?? 0} 次
      {entry.preference && <span> · 偏好状态 {preferenceLabels[entry.preference.status]} · 支持 {entry.preference.support} 次 · 冲突 {entry.preference.conflicts} 次 · 最近依据 {formatDisplayTimestamp(entry.preference.last_evidence_at)}</span>}
    </p>;
    const versions = canWrite && !selection?.owner_id && !entry?.archived
      ? detail.data?.history?.filter(v => v.revision !== entry?.revision) ?? [] : [];
    const actions = entry && (versions.length > 0 || canPurge || canGrant || (canWrite && entry.archived) || (access?.can_promote && !entry.archived)) &&
      <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-[var(--border)] pb-2.5">
        {versions.map(v => <button key={v.revision} type="button" className={buttonClass}
          title={formatDisplayTimestamp(v.published_at)} onClick={() => start({
            ...makeDraft(kind, entry), operation: 'restore', restoreRevision: v.revision,
          })}>查看并恢复 v{v.revision}</button>)}
        {canGrant && <button type="button" className={buttonClass} aria-haspopup="dialog" onClick={() => setManagingAccess(true)}>按人授权</button>}
        {canWrite && entry.archived && <button type="button" className={buttonClass}
          onClick={() => start({ ...makeDraft(kind, entry), operation: 'restore' })}>恢复条目</button>}
        {canPurge && <button type="button" className={buttonClass + ' text-[var(--error)]'} aria-haspopup="dialog"
          onClick={() => { resetSelection(); setArchive({ projectId, item: entry, permanent: true }); }}>永久删除</button>}
        {access?.can_promote && !entry.archived && <button type="button" className={buttonClass}
          onClick={() => start({ ...makeDraft(kind, entry, detail.data?.content), base: 0, promotion: entry })}>推广到平台</button>}
      </div>;
    const provenance = entry && (entry.reason || entry.source?.tab_id || entry.source?.item_id || entry.source?.message_id) && <details className={'mt-3 border-t border-[var(--border)] pt-2 text-xs ' + muted}>
      <summary className="cursor-pointer">保存依据与来源</summary>
      {entry.reason && <p className="mt-2 conversation-text">{entry.reason}</p>}
      <p className="mt-1 break-words">
        {entry.source?.tab_id && `来源 agent ${entry.source.tab_id} `}
        {entry.source?.item_id && `来源 ${entry.source.item_id} `}
        {entry.source?.message_id && `归档消息 ${entry.source.message_id}`}
      </p>
    </details>;
    if (!editor && kind === 'skill' && entry && !entry.archived && !legacyDraftId) {
      const endpoint = knowledgeApi.skillFiles(scope, projectId, entry.id, selection?.owner_id);
      detailDialog = <SkillPackagePreview key={endpoint} endpoint={endpoint} ownerKey={String(entry.revision)} download
        renderLayout={(content, path, toolbar) => <KnowledgeFileDialog toolbar={toolbar} title={detailTitle} path={path ?? detail.data?.body_path} onClose={resetSelection} wide>
          {actions}{reads}{content}{provenance}
        </KnowledgeFileDialog>} />;
    } else {
      detailDialog = <KnowledgeFileDialog title={detailTitle} path={editor ? undefined : detail.data?.body_path}
        onClose={resetSelection} busy={submit.isPending || saveLegacy.isPending}>
        {detailError && <p role="alert" className="mb-2 text-xs text-[var(--error)]">{detailError.message}</p>}
        {editor ? <>
          {range === 'project' && !editor.base && !editor.promotion && <label className="mb-2 block text-xs">所属项目
            <select className={fieldClass} value={projectId} onChange={event => setProjectId(event.target.value)} disabled={submit.isPending}>
              <option value="">选择项目</option>
              {writableProjects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>}
          {editor.restoreRevision && <section className="mb-3 text-xs">
            <p>将 v{editor.restoreRevision} 的内容保存为新版本，当前为 v{editor.base}。</p>
            {preview.error ? <p role="alert">{preview.error.message}</p> : preview.data
              ? <><h4>{preview.data.item.title}</h4><KnowledgeText content={preview.data.content} /></>
              : <p role="status">正在读取历史版本…</p>}
          </section>}
          <KnowledgeDraft personal={privateOnly} draft={editor} onChange={setDraft}
            disabled={submit.isPending || !canWrite} previewUnavailable={!!editor.restoreRevision && (!preview.data || !!preview.error)}
          onSubmit={event => { event.preventDefault(); submit.mutate(editor); }} onCancel={() => { setDraft(undefined); setEditRequestId(undefined); submit.reset(); if (!selection) resetSelection(); }} /></>
          : legacy.data ? <div>
            <p className="my-2 conversation-text">{legacy.data.draft.reason}</p>
            <p className={'text-xs ' + muted}>基线 v{legacy.data.draft.base_revision}</p>
            <div className="my-3 grid gap-2 lg:grid-cols-2">
              <div><h4 className="text-xs font-semibold">原版本</h4><KnowledgeText content={legacy.data.before} /></div>
              <div><h4 className="text-xs font-semibold">草稿正文</h4><KnowledgeText content={legacy.data.after} /></div>
            </div>
            <button type="button" className={buttonClass} disabled={saveLegacy.isPending} onClick={() => saveLegacy.mutate(legacyDraftId!)}>保存草稿</button>
          </div> : legacyDraftId ? (legacy.isFetching && <p role="status" className="text-xs">正在读取草稿…</p>)
          : entry ? <article className="min-w-0">
            {actions}{reads}
            {detail.data?.content != null ? <KnowledgeMarkdown key={entry.id} content={detail.data.content}
              projectId={projectId} projectPath={projects.find(project => project.id === projectId)?.path} showSource /> : <KnowledgeText content={null} />}
            {provenance}
          </article> : detail.isFetching && <p role="status" className="text-xs">正在读取条目…</p>}
      </KnowledgeFileDialog>;
    }
  }

  return <section className="h-full min-h-0 min-w-0 flex flex-col bg-[var(--bg-primary)] text-[var(--text-primary)]" aria-label="共享知识">
    <header className="border-b border-[var(--border)]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-2.5 pb-1.5">
        <button type="button" className="inline-flex h-8 shrink-0 items-center gap-1 rounded px-1 text-xs hover:bg-[var(--bg-tertiary)]" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />返回 Skills
        </button>
        <h2 className="flex-1 whitespace-nowrap text-sm font-semibold">共享知识</h2>
        {!dreams && writableProjects.length > 0 && <button type="button" className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--accent)] px-2.5 text-xs font-medium text-white" title={knowledgeScopeLabels[scope]} onClick={() => { resetSelection(); setProjectId(writableProjects.length === 1 ? writableProjects[0].id : ''); start(makeDraft(kind)); }}>
          <Plus size={14} aria-hidden="true" />{kind === 'memory' ? '新建记忆' : '新建 Skill'}
        </button>}
      </div>
      <div className="flex flex-wrap items-center gap-2 px-3 pt-1 pb-2.5">
        <div role="group" aria-label="知识类型" className="inline-flex shrink-0 rounded-md bg-[var(--bg-secondary)] p-0.5">
          {([{ value: 'memory', label: '记忆' }, { value: 'skill', label: 'Skills' }, { value: 'dreams', label: '梦境' }] as const).map(({ value, label }) =>
            <button key={value} type="button" aria-pressed={(dreams ? 'dreams' : kind) === value} onClick={() => {
              resetSelection(); model.reset(); setDreams(value==='dreams');
              if (value !== 'dreams') setKind(value);
            }}
              className="rounded px-2.5 py-1 text-xs whitespace-nowrap aria-pressed:bg-[var(--bg-primary)] aria-pressed:font-semibold aria-pressed:shadow-sm">{label}</button>)}
        </div>
        <select aria-label="知识作用域" className={buttonClass + ' h-8 shrink-0 bg-[var(--bg-primary)]'} value={range} onChange={event => {
          resetSelection(); model.reset(); setRange(event.target.value === 'platform' ? 'platform' : 'project');
        }}><option value="project">{dreams ? '项目' : '所有项目'}</option><option value="platform">全平台</option></select>
        <select aria-label="知识可见性" className={buttonClass + ' h-8 shrink-0 bg-[var(--bg-primary)]'} value={privateOnly ? 'private' : 'shared'} onChange={event => {
          resetSelection(); model.reset(); setPrivateOnly(event.target.value === 'private');
        }}><option value="shared">共享</option><option value="private">个人</option></select>
        {dreams && range === 'project' && selectedDream && <select className={buttonClass+' h-8 min-w-0 max-w-full bg-[var(--bg-primary)]'}
          aria-label="梦境项目" value={selectedDream.id} onChange={e=>setDreamProject(e.target.value)}>
          {writableProjects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        </select>}
        {!dreams && <form role="search" className="flex h-8 min-w-[140px] flex-1 max-w-md items-center rounded-md border border-[var(--border)] focus-within:ring-1 focus-within:ring-[var(--accent)]"
          onSubmit={event => { event.preventDefault(); resetSelection(); setQuery(search.trim()); }}>
          <input aria-label="搜索共享知识" placeholder="搜索标题或关键词" className="w-full min-w-0 bg-transparent px-2 text-xs outline-none" maxLength={160} value={search} onChange={event => setSearch(event.target.value)} />
          {!!(search || query) && <button type="button" className="shrink-0 rounded p-1 hover:bg-[var(--bg-tertiary)]" aria-label="清除共享知识搜索"
            onClick={() => { resetSelection(); setSearch(''); setQuery(''); }}><X size={13} aria-hidden="true" /></button>}
          <button type="submit" className="mr-0.5 shrink-0 rounded p-1 hover:bg-[var(--bg-tertiary)]" aria-label="搜索"><Search size={15} aria-hidden="true" /></button>
        </form>}
        <button className={buttonClass + ' h-8 shrink-0'} type="button" aria-label="刷新共享知识" title="刷新共享知识" onClick={() => { void refresh(); }}>
          <RefreshCw size={14} aria-hidden="true" className={queries.some(result => result.isFetching) ? 'animate-spin' : ''} />
        </button>
      </div>
    </header>
    {notice && <p role="status" className="px-3 py-1.5 text-xs">{notice}</p>}
    <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-secondary)] p-3 sm:p-5">
      {dreams ? (selectedDream ? <KnowledgeDreams key={JSON.stringify([scope,selectedDream.id,currentUserId])}
        scope={scope} projectId={selectedDream.id} userId={currentUserId} /> :
        <p className="text-xs">{queries.some(q=>q.isLoading) ? '正在读取权限…' : tableError?.message ?? '请选择有知识写权限的范围。'}</p>) : <>
      {tableError && items.length > 0 && <p role="alert" className="mb-2 text-xs">部分项目知识加载失败：{tableError.message}</p>}
      <DataTable label={kind === 'memory' ? '共享记忆' : '共享 Skills'} model={model} resetPageKey={JSON.stringify([query,kind,privateOnly])} actions actionsWidth={156} minWidth={1040}
        className="bg-[var(--bg-primary)]" columnWidths={['w-[124px]', 'w-[22%]', '', 'w-36', 'w-40', 'w-[92px]']}
        loading={!items.length && queries.some(result => result.isLoading)} empty={!model.rows.length} emptyMessage="暂无匹配条目" error={!items.length ? tableError?.message : undefined}
        onRetry={() => void refresh()}>
        {model.rows.map(item => <tr key={`${item.projectId}:${knowledgeEntryKey(item)}`}>
          <td><span className="block truncate" title={item.projectName}>{item.projectName}</span></td>
          <td><span className="whitespace-normal [overflow-wrap:anywhere] font-semibold">{item.title}
            {item.archived && <span className="ml-1 font-normal text-[var(--text-secondary)]">已归档</span>}
            {item.owner_id && <span className="ml-1 text-xs font-normal text-[var(--text-secondary)]">由 {item.owner_name} 授权</span>}
          </span></td>
          <td><span className="line-clamp-2 whitespace-normal [overflow-wrap:anywhere] leading-relaxed" title={item.preview}>{knowledgePreview(item) || '—'}</span></td>
          <td className="tabular-nums">{item.agent_read_count ?? 0}</td>
          <td className="whitespace-nowrap"><time dateTime={item.published_at}>{formatDisplayTimestamp(item.published_at)}</time></td>
          <td className="tabular-nums">v{item.revision}</td>
          <td><div className="inline-flex gap-1 whitespace-nowrap">
            <button type="button" aria-haspopup="dialog" className={buttonClass + ' text-[var(--accent)]'}
              onClick={() => { resetSelection(); setProjectId(item.projectId); setSelection({ id: item.id, owner_id: item.owner_id }); }}>详情</button>
            {item.canWrite && !item.archived && !item.owner_id && <>
              <button type="button" aria-haspopup="dialog" className={buttonClass} onClick={() => {
                resetSelection(); setProjectId(item.projectId); setSelection({ id: item.id }); setEditRequestId(conversationClientId());
              }}>编辑</button>
              <button type="button" aria-haspopup="dialog" className={buttonClass + ' text-[var(--error)]'}
                onClick={() => { resetSelection(); setArchive({ projectId: item.projectId, item }); }}>{item.kind === 'memory' ? '归档' : '删除'}</button>
            </>}
          </div></td>
        </tr>)}
      </DataTable>
        {legacyDrafts.length > 0 && <div className="mt-3 border-t border-[var(--border)] pt-2">
          <h3 className="px-2 pb-1 text-xs font-semibold">旧版草稿</h3>
          {legacyDrafts.map(item => <button key={`${item.projectId}:${item.id}`} type="button" aria-current={legacyDraftId === item.id}
            className="w-full rounded px-2 py-2 text-left text-xs hover:bg-[var(--bg-tertiary)] aria-[current=true]:bg-[var(--bg-tertiary)]"
            onClick={() => { resetSelection(); setProjectId(item.projectId); setLegacyDraftId(item.id); }}>{item.projectName} · {item.title} · {item.kind === 'skill' ? 'Skill' : '记忆'}</button>)}
        </div>}
      </>}
    </div>
    {archive && <KnowledgeArchiveDialog projectId={archive.projectId} scope={scope} item={archive.item} permanent={archive.permanent}
      onArchive={() => setNotice(archive.permanent ? '记忆已永久删除。' : '已归档。')} onClose={() => setArchive(undefined)} />}
    {detailDialog}
    {managingAccess && entry && grantScope && <PersonalKnowledgeAccessDialog title={entry.title} archived={entry.archived}
      target={{ scope: grantScope, kind, id: entry.id, projectId }} onClose={() => setManagingAccess(false)} />}
  </section>;
}

function knowledgePreview(item: KnowledgeEntry) {
  return item.preview || (item.archived ? '' : item.description);
}

function draftTitle(draft: Draft) {
  if (draft.promotion) return '推广到平台';
  if (draft.operation === 'restore') return '恢复条目';
  return draft.base ? '编辑共享知识' : draft.kind === 'memory' ? '新建记忆' : '新建 Skill';
}

function KnowledgeText({ content }: { content: string | null }) {
  return content == null ? <p>无正文</p> : <div className="mt-1 max-h-[50vh] overflow-auto rounded border border-[var(--border)] p-2">
    <MarkdownFileView content={content} />
  </div>;
}

function KnowledgeDraft({ draft, onChange, onSubmit, onCancel, disabled, personal, previewUnavailable }: {
  previewUnavailable?: boolean;
  personal: boolean;
  draft: Draft; onChange: (value: Draft) => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void; disabled: boolean;
}) {
  const write = draft.operation === 'write';
  const fields = [{ key: 'id', label: '条目 ID', max: 64, required: true }, { key: 'title', label: '标题', max: 120, required: true },
    { key: 'description', label: '用途', max: 300, required: true }, { key: 'keywords', label: '关键词（逗号分隔）', max: 300, required: false }] as const;
  return <form onSubmit={onSubmit} className="flex flex-col gap-2">
    {write && <>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{fields.map(({ key, label, max, required }) =>
        <label key={key} className="text-xs">{label}
          <input className={fieldClass} maxLength={max} required={required} value={draft[key]} readOnly={key === 'id' && draft.base > 0}
            pattern={key === 'id' ? '[a-z0-9][a-z0-9_\\-]{0,63}' : undefined}
            onChange={event => onChange({ ...draft, [key]: event.target.value })} />
        </label>)}</div>
      {personal && draft.kind === 'memory' && !draft.promotion &&
        <label className="text-xs">长期偏好
          <select className={fieldClass} value={draft.signal ?? ''} disabled={disabled}
            onChange={event => onChange({...draft,signal:event.target.value as Draft['signal'] || undefined})}>
            <option value="">{draft.preference ? '沿用原状态，改标题后转为普通记忆' : '普通记忆'}</option>
            <option value="explicit">设为本人指定的偏好，标题作为摘要</option>
            {draft.preference && <option value="clear">撤销偏好，保留普通记忆</option>}
          </select>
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
      <button className={buttonClass} type="submit" disabled={disabled || previewUnavailable}>
        {draft.promotion ? '保存到平台' : draft.operation === 'restore' ? '确认恢复' : '保存'}
      </button>
      <button className={buttonClass} type="button" onClick={onCancel} disabled={disabled}>取消</button>
    </div>
  </form>;
}

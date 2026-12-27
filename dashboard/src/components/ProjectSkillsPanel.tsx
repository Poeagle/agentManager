import { useEffect, useState } from 'react';
import { type QueryClient, useQueries, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Sparkles, Plus, RefreshCw, Loader2, Search, X,
  Download, ExternalLink, PackageSearch, ShieldAlert, CheckCircle2, TrendingUp, BookOpen, List,
} from 'lucide-react';
import {
  api,
  type Project,
  type SkillGroup,
  type PlatformSkill,
  type SkillMarketplaceResult,
  type SkillMarketplaceSearchResponse,
} from '../lib/api';
import { ConfirmModal } from './ConfirmModal';
import { FileExplorer } from './FileExplorer';
import { SkillPackagePreview } from './CollaborationSkillPanel';
import { KnowledgeArchiveDialog } from './KnowledgeArchiveDialog';
import { KnowledgeFileDialog } from './KnowledgeFileDialog';
import { PersonalKnowledgeAccessDialog } from './PersonalKnowledgeAccessDialog';
import { ProjectKnowledgePanel, knowledgeListQuery } from './ProjectKnowledgePanel';
import { DataTable } from './table/DataTable';
import { useTableModel, type TableColumn } from './table/use-table-model';
import { knowledgeApi, knowledgeEntryKey, knowledgeItemsKey, knowledgeScopeLabels, type KnowledgeEntry, type KnowledgeScope } from '../lib/shared-knowledge';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { hasPermission, usePermissions } from '../lib/permissions';

type DirectorySkill = { kind: 'directory'; projectId: string; tool: string; scope: string; dirName: string; name: string; path: string; readOnly: boolean };
type LibrarySkill = { kind: 'library'; skill: PlatformSkill };
type SharedSkill = { kind: 'shared'; projectId: string; scope: KnowledgeScope; item: KnowledgeEntry };
type SkillTarget = DirectorySkill | LibrarySkill | SharedSkill;
type SkillRow = {
  id: string; type: string; name: string; description?: string; updatedAt?: string;
  readCount?: number;
  projectName: string;
  target: SkillTarget; canDelete: boolean;
};

const columns: TableColumn<SkillRow>[] = [
  { key: 'project', title: '所属项目', value: row => row.projectName, filterMode: 'enum' },
  { key: 'type', title: '类型', value: row => row.type },
  { key: 'name', title: '名称', value: row => row.name, filterMode: 'text' },
  { key: 'reads', title: 'Agent 读取', value: row => row.readCount, kind: 'number' },
  { key: 'updated', title: '更新时间', value: row => row.updatedAt, kind: 'date', filterMode: 'text',
    format: value => formatDisplayTimestamp(value == null ? undefined : String(value)) },
];
const toolbarButton = 'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 text-xs hover:bg-[var(--bg-secondary)] aria-pressed:bg-[var(--selection)] aria-pressed:font-semibold';
const rowButton = 'rounded border border-[var(--border)] px-2 py-1 text-xs whitespace-nowrap hover:bg-[var(--bg-tertiary)]';

// Start a bounded first page on hover/focus. The panel uses the same keys
// so a click during the read joins it, and explicit invalidation still wins.
const intentProjects = 8;
function skillQueries(projects: readonly Project[], userId:string) {
  const platform = { id: '', name: '全平台' };
  const locations = [
    ...(['platform', 'private-platform'] as const).map(scope => ({ scope, project: platform })),
    ...projects.flatMap(project => (['project', 'private-project'] as const).map(scope => ({ scope, project }))),
  ];
  return {
    locations,
    library: {queryKey:['skill-library', userId], queryFn:api.skills.library, staleTime:1000},
    knowledge: locations.map(({scope,project})=>({
      queryKey: knowledgeItemsKey(scope, project.id, 'skill', '', false, userId),
      queryFn: ({signal}:{signal:AbortSignal}) => knowledgeApi.list(scope, project.id, 'skill', '', false, signal),
      retry:false, staleTime:1000,
    })),
    groups: projects.map(project=>({
      queryKey:['skills',project.id,userId], queryFn:()=>api.skills.list(project.id),retry:false, staleTime:1000,
    })),
  };
}

export function prepareSkills(client:QueryClient,projects:readonly Project[],userId:string) {
  const queries=skillQueries(projects.slice(0,intentProjects),userId);
  void client.prefetchQuery(queries.library);
  for(const query of queries.groups) void client.prefetchQuery(query);
  for(const query of queries.knowledge) void client.prefetchQuery(query);
}

export function ProjectSkillsPanel({ projects, currentUserId }: { projects: readonly Project[]; currentUserId: string }) {
  const qc = useQueryClient();
  const permissions = usePermissions();
  const [view, setView] = useState<'library' | 'market' | 'knowledge'>('library');
  const [selected, setSelected] = useState<SkillTarget>();
  const [managingAccess, setManagingAccess] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<SkillRow>();
  const [creating, setCreating] = useState(false);
  const [createProjectId, setCreateProjectId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [lastInstalled, setLastInstalled] = useState<string | null>(null);
  const queries = skillQueries(projects,currentUserId);
  const {locations,library:{queryKey:libraryKey}} = queries;
  const marketKey = ['skill-marketplace', currentUserId];
  const library = useQuery(queries.library);
  const groupsQueries = useQueries({queries: queries.groups});
  const knowledgeQueries = useQueries({queries: queries.knowledge});
  const prepareMemory = () => {
    for (const project of projects.slice(0,intentProjects))
      void qc.prefetchQuery(knowledgeListQuery('project',project.id,'memory','',currentUserId));
  };
  const projectGroups = projects.map((project, index) => ({ project, groups: groupsQueries[index].data?.groups ?? [] }));
  const writableProjects = projectGroups.filter(({ project, groups }) => project.tool_access?.access_level !== 'read'
    && project.tool_access !== null && groups.some(group => !group.readOnly));
  const createProject = writableProjects.find(({ project }) => project.id === createProjectId) ?? writableProjects[0];
  const createLocations = createProject?.groups.filter(group => !group.readOnly) ?? [];
  const marketProjectId = projects[0]?.id ?? '';

  useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(searchInput.trim()), 320);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const searchReady = searchQuery.length === 0 || searchQuery.length >= 2;
  const marketSearch = useQuery({
    queryKey: [...marketKey, marketProjectId, searchQuery],
    queryFn: () => api.skills.marketplaceSearch(marketProjectId, searchQuery),
    enabled: view === 'market' && !!marketProjectId && searchReady,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const refreshLibrary = () => {
    void qc.invalidateQueries({ queryKey: libraryKey });
    void qc.invalidateQueries({ queryKey: marketKey });
  };
  const refreshRows = () => {
    void qc.invalidateQueries({ queryKey: ['skills'] });
    refreshLibrary();
    void qc.invalidateQueries({ queryKey: ['shared-knowledge'] });
  };
  const deleteMutation = useMutation({
    mutationFn: (target: DirectorySkill | LibrarySkill) => target.kind === 'library'
      ? api.skills.removePersonal(target.skill.id)
      : api.skills.remove(target.projectId, target.tool, target.scope, target.dirName),
    onSuccess: (_result, target) => {
      if (target.kind === 'library') {
        qc.removeQueries({ queryKey: ['skill-package', currentUserId, librarySkillEndpoint(target.skill)] });
        refreshLibrary();
      } else {
        void qc.invalidateQueries({ queryKey: ['skills', target.projectId] });
      }
      setConfirmDelete(undefined);
    },
  });

  const installMutation = useMutation({
    mutationFn: (skill: SkillMarketplaceResult) => api.skills.marketplaceInstall(marketProjectId, skill),
    onSuccess: ({ skill }) => {
      setError(null);
      setLastInstalled(skill.name);
      qc.setQueryData<{ skills: PlatformSkill[] }>(libraryKey, current => current
        ? { skills: [...current.skills.filter(item => item.source !== 'personal' || item.owner_id || item.id !== skill.id), skill] }
        : current);
      refreshLibrary();
    },
    onError: (e: Error) => { setError(`下载失败：${e.message}`); refreshLibrary(); },
  });

  const sharedGroups = locations.map(({ scope, project }, index) => ({ scope, project,
    label: scope === 'project' ? '项目共享 Skills' : scope === 'platform' ? '平台共享 Skills' : knowledgeScopeLabels[scope],
    data: knowledgeQueries[index].data,
  }));
  const rows: SkillRow[] = [
    ...sharedGroups.flatMap(({ scope, project, label, data }) => (data?.items ?? []).filter(skill => !skill.archived).map((skill): SkillRow => ({
      id: `${project.id}:${scope}:${knowledgeEntryKey(skill)}`, projectName: project.name, type: skill.owner_id ? `获授权 · ${skill.owner_name}` : label,
      name: skill.title, description: skill.description, updatedAt: skill.published_at,
      readCount: skill.agent_read_count ?? 0,
      target: { kind: 'shared', projectId: project.id, scope, item: skill }, canDelete: !!data?.can_write && !skill.owner_id,
    }))),
    ...(library.data?.skills ?? []).filter(skill => skill.source === 'builtin' || skill.source === 'personal').map((skill): SkillRow => ({
      id: `${skill.source}:${knowledgeEntryKey(skill)}`, projectName: '全平台', type: skill.owner_id ? `获授权 · ${skill.owner_name}` : skill.source === 'builtin' ? '平台内置' : '我的 Skills',
      name: skill.name, description: skill.description, updatedAt: skill.updated_at,
      readCount: skill.agent_read_count ?? 0,
      target: { kind: 'library', skill }, canDelete: skill.source === 'personal' && !skill.owner_id && hasPermission(permissions.data, 'agent_api', 'write'),
    })),
    ...new Map(projectGroups.flatMap(({ project, groups }) => groups.flatMap(group => group.skills.map(skill => {
      const id = `${group.tool}:${skill.path}`;
      const readOnly = group.readOnly || (group.scope === 'project' && project.tool_access?.access_level === 'read');
      const row: SkillRow = {
        id, projectName: group.scope === 'project' ? project.name : '全平台',
        type: `${group.toolLabel} · ${group.scope === 'project' ? '项目目录' : group.scope === 'system' ? '系统' : '全局'}`,
        name: skill.name, description: skill.description, updatedAt: skill.updated_at,
        target: { kind: 'directory', projectId: project.id, tool: group.tool, scope: group.scope, dirName: skill.dirName,
          name: skill.name, path: skill.path, readOnly },
        canDelete: !readOnly,
      };
      return [id, row] as const;
    })))).values(),
  ];
  const model = useTableModel(rows, columns, { key: 'updated', direction: 'desc' });
  const isLoading = groupsQueries.some(query => query.isLoading) || library.isLoading || knowledgeQueries.some(query => query.isLoading);
  const loadError = groupsQueries.find(query => query.error)?.error ?? library.error ?? knowledgeQueries.find(query => query.error)?.error;
  let accessTarget;
  if (selected?.kind === 'library' && selected.skill.source === 'personal' && !selected.skill.owner_id
    && hasPermission(permissions.data, 'agent_api', 'write')) {
    accessTarget = { projectId: '', scope: selected.skill.source, id: selected.skill.id, title: selected.skill.name };
  } else if (selected?.kind === 'shared' && !selected.item.owner_id
    && (selected.scope === 'private-project' || selected.scope === 'private-platform')
    && sharedGroups.find(group => group.scope === selected.scope && group.project.id === selected.projectId)?.data?.can_write) {
    accessTarget = { projectId: selected.projectId, scope: selected.scope, id: selected.item.id, title: selected.item.title };
  }

  if (view === 'knowledge') return <ProjectKnowledgePanel currentUserId={currentUserId} projects={projects} onBack={() => setView('library')} />;
  return <section className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--bg-primary)]" aria-label="Skills 管理">
    <header className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border)] px-4 py-3">
      <nav aria-label="Skills 导航" className="flex flex-1 flex-wrap items-center gap-1">
        <button type="button" className={toolbarButton} aria-pressed={view === 'library'} onClick={() => setView('library')}>
          <List size={14} aria-hidden="true" />技能库
        </button>
        <button type="button" className={toolbarButton} onPointerEnter={prepareMemory} onFocus={prepareMemory} onClick={() => setView('knowledge')}>
          <BookOpen size={14} aria-hidden="true" />共享知识
        </button>
        <button type="button" className={toolbarButton} aria-label="浏览 Skill 市场" aria-pressed={view === 'market'} disabled={!marketProjectId} onClick={() => setView('market')}>
          <PackageSearch size={14} aria-hidden="true" />市场
        </button>
      </nav>
      {view === 'library' && <>
        <button type="button" aria-label="刷新技能列表" title="刷新技能列表" className={toolbarButton} onClick={refreshRows}>
          <RefreshCw size={14} aria-hidden="true" className={groupsQueries.some(query => query.isFetching) || library.isFetching || knowledgeQueries.some(query => query.isFetching) ? 'animate-spin' : ''} />
        </button>
        {createLocations.length > 0 && <button type="button" className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 text-xs font-medium text-white"
          onClick={() => setCreating(true)}><Plus size={14} aria-hidden="true" />新建项目 Skill</button>}
      </>}
    </header>
    {view === 'market' ? <>
      <div className="shrink-0 border-b border-[var(--border)] bg-[var(--bg-secondary)] px-4 py-2.5">
        <div className="relative max-w-2xl">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--text-secondary)]" aria-hidden="true" />
          <input value={searchInput} onChange={event => { setSearchInput(event.target.value); setLastInstalled(null); setError(null); }}
            placeholder="搜索 React、测试、设计或自动化 Skills…" aria-label="搜索 Skill 市场"
            className="h-9 w-full rounded-md border border-[var(--border)] bg-[var(--bg-primary)] pr-9 pl-9 text-xs focus-visible:ring-1" />
          {searchInput && <button type="button" aria-label="清除搜索" className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 hover:bg-[var(--bg-tertiary)]"
            onClick={() => { setSearchInput(''); setSearchQuery(''); setLastInstalled(null); }}><X size={14} aria-hidden="true" /></button>}
        </div>
      </div>
      {error && <p role="alert" className="px-4 py-2 text-xs text-[var(--error)]">{error}</p>}
      <MarketplaceBrowser query={searchQuery} searchReady={searchReady} data={marketSearch.data}
        isLoading={marketSearch.isLoading} error={marketSearch.error}
        installingId={installMutation.isPending ? installMutation.variables?.id ?? null : null}
        installBusy={installMutation.isPending} lastInstalled={lastInstalled} onInstall={skill => installMutation.mutate(skill)} />
    </> : <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-secondary)] p-3 sm:p-5">
      {loadError && rows.length > 0 && <p role="alert" className="mb-2 text-xs text-[var(--error)]">部分 Skills 加载失败：{loadError.message}</p>}
      <DataTable label="Skills" model={model} actions actionsWidth={127} minWidth={790}
        columnWidths={['w-36', 'w-[19%]', '', 'w-[124px]', 'w-40']} className="bg-[var(--bg-primary)]"
        loading={isLoading && !rows.length} empty={!model.rows.length} emptyMessage={rows.length ? '暂无匹配条目' : '暂无可用 Skill'}
        error={!rows.length ? loadError?.message : undefined} onRetry={refreshRows}>
        {model.rows.map(row => <tr key={row.id}>
          <td><span className="block truncate" title={row.projectName}>{row.projectName}</span></td>
          <td className="break-words text-[var(--text-secondary)]">{row.type}</td>
          <td className="break-words font-semibold">
            {row.name}{row.description && <span className="mt-0.5 line-clamp-1 font-normal text-[var(--text-secondary)]" title={row.description}>{row.description}</span>}
          </td>
          <td className="tabular-nums">{row.readCount ?? '—'}</td>
          <td className="whitespace-nowrap text-[var(--text-secondary)]">{row.updatedAt ? <time dateTime={row.updatedAt}>{formatDisplayTimestamp(row.updatedAt)}</time> : '—'}</td>
          <td><div className="inline-flex gap-1">
            <button type="button" aria-label={`查看 ${row.name}`} aria-haspopup="dialog" className={rowButton + ' text-[var(--accent)]'}
              onClick={() => setSelected(row.target)}>详情</button>
            {row.canDelete && <button type="button" aria-label={`删除 ${row.name}`} aria-haspopup="dialog" className={rowButton + ' text-[var(--error)]'}
              onClick={() => { deleteMutation.reset(); setConfirmDelete(row); }}>删除</button>}
          </div></td>
        </tr>)}
      </DataTable>
    </div>}
    {selected && !managingAccess && <SkillDetails target={selected} ownerKey={currentUserId}
      onManageAccess={accessTarget ? () => setManagingAccess(true) : undefined}
      onFileSaved={() => void qc.invalidateQueries({ queryKey: ['skills'] })} onClose={() => setSelected(undefined)} />}
    {managingAccess && accessTarget && <PersonalKnowledgeAccessDialog title={accessTarget.title}
      target={{ ...accessTarget, kind: 'skill' }} onClose={() => setManagingAccess(false)} />}
    {confirmDelete?.target.kind === 'shared' && <KnowledgeArchiveDialog projectId={confirmDelete.target.projectId} scope={confirmDelete.target.scope} item={confirmDelete.target.item}
      onClose={() => setConfirmDelete(undefined)} />}
    {confirmDelete && confirmDelete.target.kind !== 'shared' && <ConfirmModal title="删除技能" variant="danger"
      message={`删除「${confirmDelete.name}」？整个技能目录及其中的文件都会被移除。`}
      confirmLabel={deleteMutation.isPending ? '删除中…' : '删除'} cancelLabel="取消" confirmDisabled={deleteMutation.isPending}
      onConfirm={() => { if (confirmDelete.target.kind !== 'shared') deleteMutation.mutate(confirmDelete.target); }}
      onCancel={() => { if (!deleteMutation.isPending) setConfirmDelete(undefined); }}>
      {deleteMutation.error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{deleteMutation.error.message}</p>}
    </ConfirmModal>}
    {creating && createProject && <NewSkillModal projectId={createProject.project.id} locations={createLocations}
      projects={writableProjects.map(({ project }) => project)} onProjectChange={setCreateProjectId}
      onClose={() => setCreating(false)} onCreated={(skill, group) => {
        setCreating(false);
        void qc.invalidateQueries({ queryKey: ['skills', createProject.project.id] });
        setSelected({ kind: 'directory', projectId: createProject.project.id, tool: group.tool, scope: group.scope, dirName: skill.dirName,
          name: skill.dirName, path: skill.path, readOnly: group.readOnly });
      }} />}
  </section>;
}

function librarySkillEndpoint(skill: PlatformSkill) {
  const path = `/skills/library/${skill.source}/${encodeURIComponent(skill.id)}`;
  return skill.owner_id ? `${path}?${new URLSearchParams({ owner_id: skill.owner_id })}` : path;
}

function SkillDetails({ target, ownerKey, onClose, onFileSaved, onManageAccess }: {
  target: SkillTarget; ownerKey: string; onClose: () => void; onFileSaved: () => void; onManageAccess?: () => void;
}) {
  if (target.kind === 'directory') {
    return <KnowledgeFileDialog title={target.name} wide onClose={onClose}>
      <div className="h-[min(66dvh,720px)] overflow-hidden rounded border border-[var(--border)]">
        <FileExplorer rootPath={target.path} instanceId={`skill-${target.projectId}-${target.tool}-${target.scope}-${target.dirName}`}
          readOnly={target.readOnly} openFileRequest={{ path: `${target.path}/SKILL.md`, key: 1 }} onFileSaved={onFileSaved} stackOnNarrow />
      </div>
    </KnowledgeFileDialog>;
  }
  const shared = target.kind === 'shared';
  const title = shared ? target.item.title : target.skill.name;
  const readCount = (shared ? target.item.agent_read_count : target.skill.agent_read_count) ?? 0;
  const endpoint = shared ? knowledgeApi.skillFiles(target.scope, target.projectId, target.item.id, target.item.owner_id) : librarySkillEndpoint(target.skill);
  return <SkillPackagePreview endpoint={endpoint} ownerKey={shared ? `${ownerKey}:${target.item.revision}` : ownerKey} download
    renderLayout={(content, path, toolbar) => <KnowledgeFileDialog toolbar={toolbar} title={title} path={path} wide onClose={onClose}>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs tabular-nums text-[var(--text-secondary)]">
        <p>Agent 读取 {readCount} 次</p>
        {onManageAccess && <button type="button" className={rowButton} aria-haspopup="dialog" onClick={onManageAccess}>按人授权</button>}
      </div>
      {content}
    </KnowledgeFileDialog>} />;
}

function formatMarketCount(value: number): string {
  return new Intl.NumberFormat('zh-CN', { notation: value >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value);
}

function MarketplaceBrowser({
  query,
  searchReady,
  data,
  isLoading,
  error,
  installingId,
  installBusy,
  lastInstalled,
  onInstall,
}: {
  query: string;
  searchReady: boolean;
  data?: SkillMarketplaceSearchResponse;
  isLoading: boolean;
  error: Error | null;
  installingId: string | null;
  installBusy: boolean;
  lastInstalled: string | null;
  onInstall: (skill: SkillMarketplaceResult) => void;
}) {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="page-content py-4 sm:py-6">
        <div className="flex flex-col gap-4 mb-5">
          <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                {query ? <Search className="w-4 h-4" style={{ color: 'var(--accent)' }} /> : <TrendingUp className="w-4 h-4" style={{ color: 'var(--accent)' }} />}
                <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {query ? `“${query}” 的搜索结果` : '热门 Skills'}
                </h2>
                {data && <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>{data.skills.length} 项</span>}
              </div>
              <p className="mt-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                下载到「我的 Skills」，该账号下的 agent 可以按需使用。
              </p>
            </div>
            {data?.providers && (
              <div className="flex items-center gap-1.5 flex-wrap" aria-label="技能市场来源">
                {data.providers.map((provider) => (
                  <span
                    key={provider.id}
                    title={provider.message}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-[10px]"
                    style={{
                      color: provider.ok ? 'var(--text-primary)' : 'var(--text-secondary)',
                      background: 'var(--bg-tertiary)',
                      border: '1px solid var(--border)',
                      opacity: provider.enabled ? 1 : 0.65,
                    }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: provider.ok ? 'var(--success)' : provider.enabled ? 'var(--warning)' : 'var(--text-secondary)' }} />
                    {provider.label}{!provider.enabled ? ' · 未配置' : !provider.ok ? ' · 暂不可用' : ''}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-start gap-2 px-3 py-2 rounded-md text-[10px]" style={{ color: 'var(--text-secondary)', background: 'rgba(234,179,8,0.07)', border: '1px solid rgba(234,179,8,0.18)' }}>
            <ShieldAlert className="w-3.5 h-3.5 mt-0.5 shrink-0" style={{ color: 'var(--warning)' }} />
            <span>社区技能可能包含脚本和外部指令。下载包会经过路径与体积校验，但仍建议先查看来源和 SKILL.md。</span>
          </div>

          {lastInstalled && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-md text-xs" style={{ color: 'var(--success)', background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.18)' }} role="status" aria-live="polite">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span><strong>{lastInstalled}</strong> 已下载到「我的 Skills」。</span>
            </div>
          )}
        </div>

        {!searchReady ? (
          <div className="py-16 text-center">
            <Search className="w-7 h-7 mx-auto mb-2" style={{ color: 'var(--text-secondary)', opacity: 0.45 }} />
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>再输入一个字符开始搜索</p>
          </div>
        ) : isLoading ? (
          <div className="py-16 flex items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
            <Loader2 className="w-4 h-4 animate-spin" /> 正在查询 Skill 市场…
          </div>
        ) : error ? (
          <div className="py-16 text-center">
            <ShieldAlert className="w-7 h-7 mx-auto mb-2" style={{ color: 'var(--error)', opacity: 0.8 }} />
            <p className="text-xs" style={{ color: 'var(--error)' }}>市场查询失败：{error.message}</p>
          </div>
        ) : !data || data.skills.length === 0 ? (
          <div className="py-16 text-center">
            <PackageSearch className="w-8 h-8 mx-auto mb-2" style={{ color: 'var(--text-secondary)', opacity: 0.4 }} />
            <p className="text-sm" style={{ color: 'var(--text-primary)' }}>没有找到匹配的 Skill</p>
            <p className="text-[11px] mt-1" style={{ color: 'var(--text-secondary)' }}>试试更短的关键词或英文术语</p>
          </div>
        ) : (
          <ul className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
            {data.skills.map((skill) => {
              const isInstalling = installingId === skill.id;
              return (
                <li key={skill.id} className="flex flex-col md:flex-row md:items-center gap-3 px-4 py-3 border-b last:border-b-0" style={{ borderColor: 'var(--border)' }}>
                  <div className="w-9 h-9 rounded-md flex items-center justify-center shrink-0" style={{ color: 'var(--accent)', background: 'var(--bg-tertiary)', border: '1px solid var(--border)' }}>
                    <Sparkles className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <a href={skill.url} target="_blank" rel="noopener noreferrer" className="text-xs font-semibold hover:underline focus-visible:outline-none focus-visible:ring-1 rounded" style={{ color: 'var(--text-primary)' }}>
                        {skill.name}
                      </a>
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-medium" style={{ color: 'var(--text-secondary)', background: 'var(--bg-tertiary)' }}>{skill.providerLabel}</span>
                      {skill.official && <span className="px-1.5 py-0.5 rounded text-[9px] font-medium" style={{ color: 'var(--success)', background: 'rgba(34,197,94,0.08)' }}>官方</span>}
                      {skill.featured && <span className="px-1.5 py-0.5 rounded text-[9px] font-medium" style={{ color: 'var(--warning)', background: 'rgba(234,179,8,0.08)' }}>精选</span>}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1 text-[10px] font-mono min-w-0" style={{ color: 'var(--text-secondary)' }}>
                      <span className="truncate">{skill.author ? `${skill.author}/` : ''}{skill.slug}</span>
                      <a href={skill.url} target="_blank" rel="noopener noreferrer" className="p-0.5 rounded hover:bg-white/10 shrink-0" aria-label={`打开 ${skill.name} 的市场页面`}><ExternalLink className="w-2.5 h-2.5" /></a>
                    </div>
                    {skill.description && <p className="mt-1 text-[11px] leading-relaxed line-clamp-2" style={{ color: 'var(--text-secondary)' }}>{skill.description}</p>}
                    <div className="mt-1.5 flex items-center gap-3 flex-wrap text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                      <span className="inline-flex items-center gap-1"><Download className="w-3 h-3" /> {formatMarketCount(skill.downloads)} 次下载</span>
                      {skill.version && <span>v{skill.version}</span>}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onInstall(skill)}
                    disabled={installBusy || skill.installed}
                    className="self-stretch md:self-auto min-w-28 flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-[11px] font-semibold disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 shrink-0"
                    style={{
                      color: skill.installed ? 'var(--success)' : '#fff',
                      background: skill.installed ? 'var(--bg-tertiary)' : 'var(--accent)',
                      border: `1px solid ${skill.installed ? 'var(--border)' : 'transparent'}`,
                    }}
                  >
                    {isInstalling ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : skill.installed ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
                    {isInstalling ? '下载中…' : skill.installed ? '已下载' : '下载到我的 Skills'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function NewSkillModal({ projectId, projects, locations, onProjectChange, onClose, onCreated }: {
  projectId: string;
  locations: SkillGroup[];
  projects: readonly Project[];
  onProjectChange: (id: string) => void;
  onClose: () => void;
  onCreated: (skill: { dirName: string; path: string }, group: SkillGroup) => void;
}) {
  const [locationKey, setLocationKey] = useState(locations[0].key);
  const group = locations.find(location => location.key === locationKey) ?? locations[0];
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);

  const createMutation = useMutation({
    mutationFn: (target: SkillGroup) => api.skills.create(projectId, target.tool, target.scope, { name: name.trim(), description: description.trim() || undefined }),
    onSuccess: (res, target) => onCreated({ dirName: res.dirName, path: res.path }, target),
    onError: (e: Error) => setError(e.message),
  });
  const nameValid = /^[A-Za-z0-9._-]+$/.test(name.trim()) && name.trim().length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="flex flex-col rounded-lg shadow-2xl overflow-hidden w-full" style={{ maxWidth: 440, background: 'var(--bg-primary)', border: '1px solid var(--border)' }} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-5 pt-5 pb-1">
          <Plus className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>新建技能</h3>
        </div>
        <div className="px-5 py-3 space-y-3">
          <label className="block text-[11px]">所属项目
            <select value={projectId} onChange={event => onProjectChange(event.target.value)} disabled={createMutation.isPending}
              className="mt-1 block w-full rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1.5">
              {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
          <label className="block text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            目录
            <select value={group.key} onChange={event => setLocationKey(event.target.value)} disabled={createMutation.isPending}
              className="mt-1 block w-full rounded-md border px-2 py-1.5 text-xs"
              style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}>
              {locations.map(location => <option key={location.key} value={location.key}>{location.toolLabel} · {location.label}</option>)}
            </select>
          </label>
          <div>
            <label className="block text-[11px] font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>技能名（目录名）</label>
            <input autoFocus value={name} onChange={(e) => { setName(e.target.value); setError(null); }} placeholder="my-skill"
              className="w-full px-2.5 py-1.5 rounded-md text-xs outline-none font-mono" style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }} />
            <p className="text-[10px] mt-1" style={{ color: 'var(--text-secondary)', opacity: 0.7 }}>只能用字母、数字、. _ - ；会生成一个含 SKILL.md 的目录</p>
          </div>
          <div>
            <label className="block text-[11px] font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>描述（可选）</label>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="什么时候用这个技能…" rows={2}
              className="w-full px-2.5 py-1.5 rounded-md text-xs outline-none resize-none" style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }} />
          </div>
          {error && <p className="text-[11px]" style={{ color: 'var(--error)' }}>{error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 px-5 py-3" style={{ borderTop: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
          <button onClick={onClose} className="px-3 py-1.5 rounded-md text-xs font-medium" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', border: '1px solid var(--border)' }}>取消</button>
          <button onClick={() => createMutation.mutate(group)} disabled={!nameValid || createMutation.isPending} className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium disabled:opacity-50" style={{ background: 'var(--accent)', color: '#fff' }}>
            {createMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} 创建
          </button>
        </div>
      </div>
    </div>
  );
}

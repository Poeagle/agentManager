import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Sparkles, Plus, Trash2, Lock, RefreshCw, Loader2, Search, X,
  Download, ExternalLink, PackageSearch, ShieldAlert, CheckCircle2, TrendingUp, BookOpen, PanelLeftClose, PanelLeftOpen, List,
} from 'lucide-react';
import {
  api,
  type SkillGroup,
  type PlatformSkill,
  type SkillMarketplaceResult,
  type SkillMarketplaceSearchResponse,
} from '../lib/api';
import { ConfirmModal } from './ConfirmModal';
import { FileExplorer } from './FileExplorer';
import { SkillPackagePreview } from './CollaborationSkillPanel';
import { KnowledgeFilePath } from './KnowledgeFilePath';
import { NavigationResizeHandle } from './WorkspaceNavigationResizeHandle';
import { ProjectKnowledgePanel, type KnowledgeSelection } from './ProjectKnowledgePanel';
import { knowledgeApi, knowledgeItemsKey } from '../lib/shared-knowledge';
import { formatDisplayTimestamp } from '../lib/display-clock';

interface Selected {
  groupKey: string; tool: string; scope: string;
  dirName: string; name: string; path: string; readOnly: boolean;
}

/**
 * Browse the platform library alongside existing project and global skills.
 * Project skill files continue to use the shared FileExplorer.
 */
export function ProjectSkillsPanel({ projectId, projectName, currentUserId }: { projectId: string; projectName?: string; currentUserId: string }) {
  const qc = useQueryClient();
  const [knowledgeView, setKnowledgeView] = useState<KnowledgeSelection>();
  const [selected, setSelected] = useState<Selected | null>(null);
  const [platformSkill, setPlatformSkill] = useState<PlatformSkill | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [creating, setCreating] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [marketVisible, setMarketVisible] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [lastInstalled, setLastInstalled] = useState<string | null>(null);
  const libraryKey = ['skill-library', currentUserId];
  const marketKey = ['skill-marketplace', currentUserId];
  const library = useQuery({ queryKey: libraryKey, queryFn: api.skills.library });
  const projectSkills = useQuery({ queryKey: knowledgeItemsKey('project', projectId, 'skill'),
    queryFn: () => knowledgeApi.list('project', projectId, 'skill', ''), retry: false });
  const sharedPlatformSkills = useQuery({ queryKey: knowledgeItemsKey('platform', projectId, 'skill'),
    queryFn: () => knowledgeApi.list('platform', projectId, 'skill', ''), retry: false });

  const groupsQuery = useQuery({ queryKey: ['skills', projectId], queryFn: () => api.skills.list(projectId) });
  const groups = groupsQuery.data?.groups ?? [];
  const createLocations = groups.filter(group => !group.readOnly);
  const navigationId = `skills-navigation-${projectId}`;

  useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(searchInput.trim()), 320);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const searchReady = searchQuery.length === 0 || searchQuery.length >= 2;
  const marketSearch = useQuery({
    queryKey: [...marketKey, projectId, searchQuery],
    queryFn: () => api.skills.marketplaceSearch(projectId, searchQuery),
    enabled: marketVisible && searchReady && !knowledgeView,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  // Keep selection valid as the list refreshes (e.g. after create/delete).
  useEffect(() => {
    if (!selected) return;
    const stillThere = groups
      .find((g) => g.key === selected.groupKey)?.skills
      .some((s) => s.dirName === selected.dirName);
    // A refresh can remove the directory outside this component (delete, git change).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (groups.length > 0 && !stillThere) setSelected(null);
  }, [groups]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshLibrary = () => {
    void qc.invalidateQueries({ queryKey: libraryKey });
    void qc.invalidateQueries({ queryKey: marketKey });
  };

  const deleteMutation = useMutation({
    mutationFn: (target: PlatformSkill | Selected) => 'source' in target
      ? api.skills.removePersonal(target.id)
      : api.skills.remove(projectId, target.tool, target.scope, target.dirName),
    onSuccess: (_result, target) => {
      if ('source' in target) {
        qc.removeQueries({ queryKey: ['skill-package', currentUserId, `/skills/library/personal/${encodeURIComponent(target.id)}`] });
        refreshLibrary();
      } else {
        void qc.invalidateQueries({ queryKey: ['skills', projectId] });
      }
      setConfirmDelete(false);
      setSelected(null);
      setPlatformSkill(null);
      setMarketVisible(true);
    },
    onError: (e: Error) => { setConfirmDelete(false); setError(e.message); },
  });

  const installMutation = useMutation({
    mutationFn: (skill: SkillMarketplaceResult) => api.skills.marketplaceInstall(projectId, skill),
    onSuccess: ({ skill }) => {
      setError(null);
      setLastInstalled(skill.name);
      qc.setQueryData<{ skills: PlatformSkill[] }>(libraryKey, current => current
        ? { skills: [...current.skills.filter(item => item.source !== 'personal' || item.id !== skill.id), skill] }
        : current);
      refreshLibrary();
    },
    onError: (e: Error) => { setError(`下载失败：${e.message}`); refreshLibrary(); },
  });

  const selectSkill = (local: Selected | null, platform: PlatformSkill | null = null) => {
    setSelected(local);
    setPlatformSkill(platform);
    setMarketVisible(false);
    setSearchInput('');
    setSearchQuery('');
    setLastInstalled(null);
    setError(null);
  };

  if (knowledgeView) return <ProjectKnowledgePanel key={projectId} projectId={projectId} projectName={projectName} initialSelection={knowledgeView} onBack={() => setKnowledgeView(undefined)} />;
  const sharedGroups = [{ scope: 'project', label: '项目共享 Skills', data: projectSkills.data },
    { scope: 'platform', label: '平台共享 Skills', data: sharedPlatformSkills.data }] as const;
  const rows = [
    ...sharedGroups.flatMap(({ scope, label, data }) => (data?.items ?? []).filter(skill => !skill.archived).map(skill => ({
      id: `${scope}:${skill.id}`, type: label, name: skill.title, description: skill.description, updatedAt: skill.published_at,
      open: () => setKnowledgeView({ scope, kind: 'skill', id: skill.id }),
    }))),
    ...(library.data?.skills ?? []).map(skill => ({
      id: `${skill.source}:${skill.id}`, type: skill.source === 'builtin' ? '平台内置' : '我的 Skills',
      name: skill.name, description: skill.description, updatedAt: skill.updated_at, open: () => selectSkill(null, skill),
    })),
    ...groups.flatMap(group => group.skills.map(skill => ({
      id: `${group.key}:${skill.dirName}`, type: `${group.toolLabel} · ${group.scope === 'project' ? '项目目录' : group.scope === 'system' ? '系统' : '全局'}`,
      name: skill.name, description: skill.description, updatedAt: skill.updated_at,
      open: () => selectSkill({ groupKey: group.key, tool: group.tool, scope: group.scope, dirName: skill.dirName,
        name: skill.name, path: skill.path, readOnly: group.readOnly }),
    }))),
  ];
  const navigationLabel = sidebarCollapsed ? '展开 Skills 目录' : '折叠 Skills 目录';
  const navigationToggle = <button type="button" aria-expanded={!sidebarCollapsed} aria-controls={navigationId} title={navigationLabel}
    aria-label={navigationLabel} onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
    className="inline-flex size-8 shrink-0 items-center justify-center rounded border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-tertiary)]">
    {sidebarCollapsed ? <PanelLeftOpen size={15} aria-hidden="true" /> : <PanelLeftClose size={15} aria-hidden="true" />}
  </button>;
  return (
    <div ref={layout} className="h-full flex" style={{ background: 'var(--bg-primary)' }}>
      {/* ---- Left: grouped skill tree ---- */}
      <aside id={navigationId} aria-label="Skills 目录" className={`${sidebarCollapsed ? 'hidden' : 'flex'} w-[var(--skills-navigation-width,144px)] shrink-0 flex-col overflow-hidden bg-[var(--bg-secondary)]`}>
        <div className="flex items-center justify-between px-3 py-2.5 border-b shrink-0" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center gap-1.5">
            <Sparkles className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>Skills</span>
          </div>
          <div className="flex items-center gap-0.5">
            {createLocations.length > 0 && (
              <button type="button" onClick={() => setCreating(true)} title="新建项目 Skill" aria-label="新建项目 Skill"
                className="p-1 rounded hover:bg-white/10 focus-visible:outline-none focus-visible:ring-1" style={{ color: 'var(--text-secondary)' }}>
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
            <button type="button" onClick={() => { void groupsQuery.refetch(); refreshLibrary(); void qc.invalidateQueries({ queryKey: ['shared-knowledge', projectId] }); }} className="p-1 rounded hover:bg-[var(--bg-tertiary)] focus-visible:outline-none focus-visible:ring-1" style={{ color: 'var(--text-secondary)' }} title="刷新" aria-label="刷新技能列表">
              <RefreshCw className={`w-3.5 h-3.5 ${(groupsQuery.isFetching || library.isFetching || projectSkills.isFetching || sharedPlatformSkills.isFetching) ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <nav aria-label="Skills 导航" className="flex shrink-0 flex-wrap gap-1 border-b border-[var(--border)] p-2">
          <button type="button" aria-pressed={!marketVisible && !platformSkill && !selected} onClick={() => selectSkill(null)}
            className="flex min-w-fit flex-1 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-tertiary)] aria-pressed:bg-[var(--bg-tertiary)] aria-pressed:text-[var(--accent)]">
            <List size={14} aria-hidden="true" />技能库
          </button>
          <button type="button" onClick={() => setKnowledgeView({ scope: 'project', kind: 'memory' })}
            className="flex min-w-fit flex-1 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-tertiary)]">
            <BookOpen size={14} aria-hidden="true" />共享知识
          </button>
          <button type="button" aria-label="浏览 Skill 市场" aria-pressed={marketVisible}
            onClick={() => { setMarketVisible(true); setSearchInput(''); setSearchQuery(''); setLastInstalled(null); setError(null); }}
            className="flex min-w-fit flex-1 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-tertiary)] aria-pressed:bg-[var(--bg-tertiary)] aria-pressed:text-[var(--accent)]">
            <PackageSearch size={14} aria-hidden="true" />市场
          </button>
        </nav>

        <div className="flex-1 overflow-y-auto py-1">
          {groupsQuery.isLoading && <div className="flex items-center gap-2 px-3 py-4 text-xs" style={{ color: 'var(--text-secondary)' }}><Loader2 className="w-3.5 h-3.5 animate-spin" /> 加载中…</div>}
          {groupsQuery.isError && <div className="px-3 py-4 text-xs" style={{ color: 'var(--error)' }}>加载失败：{(groupsQuery.error as Error)?.message}</div>}
          {library.isError && <div role="alert" className="px-3 py-2 text-xs" style={{ color: 'var(--error)' }}>Skill 库加载失败</div>}
          {sharedGroups.map(({ scope, label, data }) => {
            const skills = data?.items?.filter(skill => !skill.archived);
            if (!skills?.length) return null;
            return <div key={scope} className="mb-1">
              <h2 className="px-3 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">{label}</h2>
              {skills.map(skill => <button type="button" key={skill.id} title={skill.title}
                onClick={() => setKnowledgeView({ scope, kind: 'skill', id: skill.id })}
                className="flex w-full items-center gap-2 py-1.5 pr-3 pl-5 text-left text-xs hover:bg-[var(--bg-tertiary)]">
                <Sparkles size={14} className="shrink-0 text-[var(--accent)]" aria-hidden="true" />
                <span className="truncate font-medium">{skill.title}</span>
              </button>)}
            </div>;
          })}
          {([{ source: 'builtin', label: '平台内置' }, { source: 'personal', label: '我的 Skills' }] as const).map(({ source, label }) => {
            const skills = library.data?.skills.filter(skill => skill.source === source);
            if (!skills?.length) return null;
            return <div key={source} className="mb-1">
              <h2 className="px-3 py-1.5 text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>{label}</h2>
              {skills.map(skill => (
                <button type="button" key={skill.id} onClick={() => selectSkill(null, skill)} aria-label={skill.name}
                  aria-current={!marketVisible && platformSkill?.source === source && platformSkill.id === skill.id}
                  className="w-full text-left flex items-start gap-2 pl-5 pr-3 py-1.5"
                  style={{ background: !marketVisible && platformSkill?.source === source && platformSkill.id === skill.id ? 'var(--bg-tertiary)' : 'transparent' }}>
                  <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium truncate">{skill.name}</span>
                    {skill.description && <span className="block text-[10px] truncate" style={{ color: 'var(--text-secondary)' }}>{skill.description}</span>}
                  </span>
                </button>
              ))}
            </div>;
          })}
          {groups.filter(group => group.skills.length > 0).map((g) => (
            <div key={g.key} className="mb-1">
              <div className="flex items-center gap-1.5 px-3 py-1.5" title={`${g.toolLabel} · ${g.label}`}>
                <span className="truncate text-[11px] font-semibold text-[var(--text-secondary)]">{g.toolLabel} · {g.scope === 'project' ? '项目目录' : g.scope === 'system' ? '系统' : '全局'}</span>
                {g.readOnly && <Lock className="w-3 h-3 shrink-0" style={{ color: 'var(--text-secondary)', opacity: 0.7 }} />}
              </div>
              {g.skills.map((s) => {
                  const isSel = selected?.groupKey === g.key && selected?.dirName === s.dirName;
                  return (
                    <button
                      key={s.dirName}
                      onClick={() => selectSkill({ groupKey: g.key, tool: g.tool, scope: g.scope, dirName: s.dirName, name: s.name, path: s.path, readOnly: g.readOnly })}
                      className="w-full text-left flex items-start gap-2 pl-5 pr-3 py-1.5 transition-colors"
                      style={{ background: isSel ? 'var(--bg-tertiary)' : 'transparent' }}
                    >
                      <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0" style={{ color: isSel ? 'var(--accent)' : 'var(--text-secondary)' }} />
                      <span className="min-w-0">
                        <span className="block text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>{s.name}</span>
                        {s.description && <span className="block text-[10px] truncate" style={{ color: 'var(--text-secondary)' }}>{s.description}</span>}
                      </span>
                    </button>
                  );
              })}
            </div>
          ))}
        </div>
      </aside>
      {!sidebarCollapsed && <NavigationResizeHandle layout={layout} storageKey={`agentmanager-skills-width:${currentUserId}`}
        controls={navigationId} label="调整 Skills 目录宽度" widthProperty="--skills-navigation-width" minimum={140}
        className="workspace-navigation-resize skills-navigation-resize" />}

      {/* ---- Right: marketplace browser or selected local skill ---- */}
      <section className="flex-1 min-w-0 flex flex-col">
        {marketVisible && <div className="flex items-center gap-3 px-4 py-3 border-b shrink-0" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
          {navigationToggle}
          <h2 className="hidden shrink-0 items-center gap-1.5 text-xs font-semibold sm:flex">
            <PackageSearch className="w-4 h-4" aria-hidden="true" /> Skill 市场
          </h2>
          <div className="relative flex-1 max-w-2xl">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: 'var(--text-secondary)' }} />
            <input
              value={searchInput}
              onFocus={() => setMarketVisible(true)}
              onChange={(event) => { setSearchInput(event.target.value); setMarketVisible(true); setLastInstalled(null); setError(null); }}
              placeholder="搜索 React、测试、设计或自动化 Skills…"
              aria-label="搜索 Skill 市场"
              className="w-full h-9 pl-9 pr-9 rounded-md text-xs outline-none focus-visible:ring-1"
              style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => { setSearchInput(''); setSearchQuery(''); setMarketVisible(true); setLastInstalled(null); }}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded hover:bg-white/10 focus-visible:outline-none focus-visible:ring-1"
                style={{ color: 'var(--text-secondary)' }}
                aria-label="清除搜索"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>}

        {error && (
          <div className="flex items-center gap-2 px-5 py-2 text-xs shrink-0" style={{ color: 'var(--error)', background: 'rgba(239,68,68,0.08)' }}>
            <span className="flex-1">{error}</span>
            <button type="button" onClick={() => setError(null)} className="p-0.5 rounded hover:bg-white/10" aria-label="关闭错误提示"><X className="w-3.5 h-3.5" /></button>
          </div>
        )}

        {marketVisible ? (
          <MarketplaceBrowser
            query={searchQuery}
            searchReady={searchReady}
            data={marketSearch.data}
            isLoading={marketSearch.isLoading}
            error={marketSearch.error as Error | null}
            installingId={installMutation.isPending ? installMutation.variables?.id || null : null}
            installBusy={installMutation.isPending}
            lastInstalled={lastInstalled}
            onInstall={(skill) => installMutation.mutate(skill)}
          />
        ) : platformSkill ? (
          <div className="flex-1 min-h-0 overflow-auto">
            <div className="flex items-center gap-3 border-b px-4 py-2.5" style={{ borderColor: 'var(--border)' }}>
              {navigationToggle}
              <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{platformSkill.name}</h2>
              {platformSkill.source === 'personal' && <button type="button"
                className="flex items-center gap-1.5 rounded px-2 py-1 text-xs" style={{ color: 'var(--error)' }}
                onClick={() => { setConfirmDelete(true); setError(null); }}>
                <Trash2 className="w-3.5 h-3.5" /> 移除 Skill
              </button>}
            </div>
            <SkillPackagePreview key={`${currentUserId}:${platformSkill.source}:${platformSkill.id}`}
              endpoint={`/skills/library/${platformSkill.source}/${encodeURIComponent(platformSkill.id)}`}
              ownerKey={currentUserId} download />
          </div>
        ) : !selected ? (
          <>
            <div className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] px-4 py-2.5">
              {navigationToggle}<h2 className="text-sm font-semibold">技能库</h2>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-secondary)] p-3 sm:p-5">
              <div className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--bg-primary)]" tabIndex={0} aria-label="技能列表">
                <table aria-label="Skills" className="w-full min-w-[470px] text-left text-xs">
                  <thead className="border-b border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]"><tr>
                    <th scope="col" className="w-[24%] px-3 py-2.5 font-medium">类型</th>
                    <th scope="col" className="px-3 py-2.5 font-medium">名称</th>
                    <th scope="col" className="w-36 px-3 py-2.5 font-medium">更新时间</th>
                    <th scope="col" className="w-16 px-3 py-2.5 text-right font-medium">操作</th>
                  </tr></thead>
                  <tbody>{rows.map(row => <tr key={row.id} className="border-b border-[var(--border)] last:border-b-0 hover:bg-[var(--bg-secondary)]">
                    <td className="px-3 py-2.5 text-[var(--text-secondary)]">{row.type}</td>
                    <th scope="row" className="max-w-xs px-3 py-2.5 font-semibold"><span className="break-words">{row.name}</span>
                      {row.description && <span className="mt-0.5 line-clamp-1 break-words font-normal text-[var(--text-secondary)]" title={row.description}>{row.description}</span>}</th>
                    <td className="whitespace-nowrap px-3 py-2.5 text-[var(--text-secondary)]">{row.updatedAt ? <time dateTime={row.updatedAt}>{formatDisplayTimestamp(row.updatedAt)}</time> : '—'}</td>
                    <td className="px-3 py-2.5 text-right"><button type="button" aria-label={`查看 ${row.name}`} className="whitespace-nowrap rounded px-1 py-1 text-[var(--accent)] hover:bg-[var(--bg-tertiary)]" onClick={row.open}>详情</button></td>
                  </tr>)}</tbody>
                </table>
                {!rows.length && <p className="p-4 text-xs text-[var(--text-secondary)]">{groupsQuery.isLoading || library.isLoading || projectSkills.isLoading || sharedPlatformSkills.isLoading ? '正在读取 Skills…' : '暂无可用 Skill'}</p>}
              </div>
            </div>
          </>
        ) : (
          <>
            {/* Skill header */}
            <div className="flex flex-wrap items-center gap-3 px-4 py-2.5 border-b shrink-0" style={{ borderColor: 'var(--border)' }}>
              {navigationToggle}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>{selected.name}</h2>
                  {selected.readOnly && (
                    <span className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>
                      <Lock className="w-2.5 h-2.5" /> 全局 · 只读
                    </span>
                  )}
                </div>
              </div>
              <KnowledgeFilePath path={`${selected.path}/SKILL.md`} />
              {!selected.readOnly && (
                <button onClick={() => { setConfirmDelete(true); setError(null); }} className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors shrink-0" style={{ background: 'transparent', color: 'var(--error)', border: '1px solid var(--border)' }} title="删除整个技能">
                  <Trash2 className="w-3.5 h-3.5" /> 删除技能
                </button>
              )}
            </div>

            {/* The skill's files — reuse the app's FileExplorer (read-only for global skills). */}
            <div className="flex-1 min-h-0">
              <FileExplorer
                key={selected.path}
                rootPath={selected.path}
                instanceId={`skill-${projectId}-${selected.tool}-${selected.scope}-${selected.dirName}`}
                readOnly={selected.readOnly}
              />
            </div>
          </>
        )}
      </section>

      {confirmDelete && (selected || platformSkill) && (
        <ConfirmModal
          title="删除技能"
          message={`确定删除技能 "${(platformSkill ?? selected)?.name}"？这会移除整个技能目录（含全部文件），且不可撤销。`}
          confirmLabel={deleteMutation.isPending ? '删除中…' : '删除'}
          variant="danger"
          onConfirm={() => deleteMutation.mutate((platformSkill ?? selected)!)}
          onCancel={() => setConfirmDelete(false)}
        />
      )}

      {creating && createLocations.length > 0 && (
        <NewSkillModal
          projectId={projectId}
          locations={createLocations}
          onClose={() => setCreating(false)}
          onCreated={(skill, group) => {
            setCreating(false);
            qc.invalidateQueries({ queryKey: ['skills', projectId] });
            selectSkill({ groupKey: group.key, tool: group.tool, scope: group.scope, dirName: skill.dirName, name: skill.dirName, path: skill.path, readOnly: group.readOnly });
            setMarketVisible(false);
          }}
        />
      )}
    </div>
  );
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
                下载到「我的 Skills」，该账号下的标签页可以按需使用。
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

function NewSkillModal({ projectId, locations, onClose, onCreated }: {
  projectId: string;
  locations: SkillGroup[];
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

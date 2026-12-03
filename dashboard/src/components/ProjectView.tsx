import { useWorkspaceState } from '../lib/workspace-state';
import { useWorkspaceSessionList } from '../lib/workspace-session-list';
import {AgentIcon} from './AgentIcon';
import {sessionAgent,agentNativeId,agentSupports} from '../lib/agents';
import { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { Monitor, FolderTree, GitBranch, X, Download, TerminalSquare, History, Sparkles, CalendarClock, Globe, Trash2, Loader2, List, Search, CornerDownRight, ChevronRight, Users, Link2 } from 'lucide-react';
import { Terminal } from './Terminal';
import { SessionWorkspacePane } from './SessionWorkspacePane';
import { SessionTabSwitcher } from './SessionTabSwitcher';
import { FileExplorer, type FileRefreshRequest } from './FileExplorer';
import { droppedFiles, isFileDrag, type FileUploadRequest } from '../lib/file-upload';
import { GitPanel } from './GitPanel';
import { DeepSeekHarnessFrame } from './DeepSeekHarnessFrame';
import type { HarnessModelSelection } from '../lib/deepseek-harness';
import { ApiError, api, type NativeAgentChild, type ScheduledTask, type Session } from '../lib/api';
import { Dialog } from './Dialog';
import {TabAccessDialog} from './TabAccessDialog';
import {TabShareDialog} from './TabShareDialog';
import {ProjectAccessDialog} from './ProjectAccessDialog';
import {hasPermission,usePermissions} from '../lib/permissions';
import { CloseTabModal } from './CloseTabModal';
import { ConfirmModal } from './ConfirmModal';
import { SessionHistoryPanel } from './SessionHistoryPanel';
import { HistoryViewer } from './HistoryViewer';
import { SessionResumeFeedback } from './SessionResumeFeedback';
import { useSessionResume } from '../lib/use-session-resume';
import { ProjectSkillsPanel } from './ProjectSkillsPanel';
import { ScheduledTasksPanel } from './ScheduledTasksPanel';
import { isSessionEnded, sessionSignal } from '../lib/session-signal-model';
import { mergeSessionSnapshots } from '../lib/session-runtime-cache';
import { LiveSessionSignalDot, SessionSignalDot } from '../lib/session-signal';
import { SessionScheduleButton, SessionTabBadges, SessionTabLabel, type SessionScheduleAction } from '../lib/session-activity';
import { sessionActivityMs } from '../lib/session-activity-model';
import { sessionTabTree } from '../lib/session-tab-tree';
import { useStreamStore } from '../lib/websocket';
import { promoteWarmTerminal, TERMINAL_COLD_DELAY_MS } from '../lib/warm-terminal-pool';
import {
  reconcileHydratedTerminalInstances, uniqueTabName, nextDefaultTabName, automaticSessionTabName, applySessionTabTasks,
  type TerminalInstance,
} from '../lib/project-session-state';
import { moveItemByKey, orderItemsByKeys } from '../lib/reorder';
import type {ConversationFocus} from '../lib/notifications';

interface ProjectViewProps {
  currentUserId: string;
  projectId: string;
  projectPath: string;
  projectName: string;
  active?: boolean;
  /** When true, disconnect terminal WebSockets while a global monitor is visible. */
  terminalsSuspended?: boolean;
  /** When set, switch to this terminal session ID and clear it */
  focusSessionId?: string | null;
  onFocusSessionHandled?: () => void;
  configuredHarnessUrl?: string;
  configuredHarnessModel?: HarnessModelSelection;
  focusHarness?: boolean;
  onFocusHarnessHandled?: () => void;
  conversationTarget?:{sessionId:string;focus:ConversationFocus}|null;
  notificationUnread?:Record<string,number>;
  toolbarHost?: HTMLElement | null;
  sessionNavigationHost?: HTMLElement | null;
  sessionNavigationExpanded?: boolean;
  onActivateProject?: (projectId: string) => void;
}

const NATIVE_CHILD_STATUS = {
  running: '运行中', completed: '已完成', failed: '失败', interrupted: '已中断', idle: '空闲', unknown: '状态未知',
} satisfies Record<NativeAgentChild['status'], string>;
const SESSION_PREVIEW_LIMIT = 5;
const SESSION_ORDER_REFRESH_MS = 60_000;
/** A restored tab can load independently of expensive list/history enrichment. */
function RestoreSessionRecord({sessionId,projectId,onRestore}:{sessionId:string;projectId:string;onRestore:(session:Session)=>void}) {
  const query=useQuery({queryKey:['session-record',sessionId],queryFn:()=>api.sessions.get(sessionId),retry:false});
  useEffect(()=>{
    const session=query.data?.session;
    if(!session||session.project_id!==projectId)return;
    onRestore(session);
  },[query.data,onRestore,projectId]);
  const failed=query.isError||query.isSuccess;
  return <div role={failed?'alert':'status'} className="flex h-full items-center justify-center gap-2 p-3 text-xs" style={{color:'var(--text-secondary)'}}>
    {failed?<><span>会话暂不可用</span><button type="button" disabled={query.isFetching} onClick={()=>void query.refetch()}>重试</button></>:<><Loader2 size={16} className="animate-spin"/>Loading session…</>}
  </div>;
}

interface ExplorerInstance {
  id: string;
  label: string;
}

type SessionMode = 'terminal' | 'harness';

type ActiveMode = SessionMode | 'explorer' | 'events' | 'git' | 'history' | 'skills' | 'scheduled';

const HARNESS_TAB = { id: 'deepseek-harness', label: 'DeepSeek Harness' };

interface HarnessTabState {
  customLabel?: string;
  followingSessionIds?: string[];
}

interface PersistedState {
  activeMode: ActiveMode;
  lastSessionMode?: SessionMode;
  showAllSessions?: boolean;
  collapsedSessionBranches?: string[];
  harnessOpen?: boolean;
  harnessTab?: HarnessTabState;
  explorerInstances: ExplorerInstance[];
  activeExplorerId: string | null;
  terminalInstances: TerminalInstance[];
  activeTerminalId: string | null;
  pendingSelection?: boolean;
  /** Running sessions whose tabs the user explicitly hid without killing. */
  hiddenSessionIds?: string[];
}

let nextExplorerSeq = 1;

function storageKey(userId: string, projectId: string) {
  return `agentmanager-project-${userId}-${projectId}`;
}

function ownsExplorerTab(userId: string, projectId: string, id: string) {
  return id.startsWith(`${userId}-${projectId}-explorer-`);
}

function sessionTabKind(session: Session): 'session' | 'terminal' {
  if (session.mode === 'terminal' || session.task === 'Terminal') return 'terminal';
  return 'session';
}

function nextSessionTabLabel(session: Session, tabs: TerminalInstance[]): string {
  if(session.native_title?.trim())return uniqueTabName(session.native_title.trim(),tabs,session.id);
  const kind = sessionTabKind(session);
  const taskName = kind === 'session' ? automaticSessionTabName(session.task,tabs,session.id) : null;
  if (taskName) return taskName;
  const prefix = kind === 'terminal' ? 'Terminal' : 'Session';
  return nextDefaultTabName(prefix, tabs);
}

function loadPersistedState(userId: string, projectId: string): PersistedState | null {
  try {
    const raw = localStorage.getItem(storageKey(userId, projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.activeMode && Array.isArray(parsed.explorerInstances)) {
      return parsed;
    }
  } catch {
    // Ignore corrupt or unavailable local storage and use defaults.
  }
  return null;
}

function persistState(userId: string, projectId: string, state: PersistedState) {
  try {
    localStorage.setItem(storageKey(userId, projectId), JSON.stringify(state));
  } catch {
    // Persistence is best effort (for example, private browsing may reject it).
  }
}

function isLiveSessionStatus(status: string) {
  return status === 'running'
    || status === 'detached'
    || status === 'pending'
    || status === 'launching';
}

const projectToolButtons = [
  { id: 'terminal' as const, icon: Monitor, title: 'Terminal' },
  { id: 'explorer' as const, icon: FolderTree, title: 'File Explorer' },
  { id: 'git' as const, icon: GitBranch, title: 'Source Control' },
  { id: 'history' as const, icon: History, title: 'Session 历史' },
  { id: 'scheduled' as const, icon: CalendarClock, title: '定时任务' },
  { id: 'skills' as const, icon: Sparkles, title: 'Skills' },
] as const;

// Memoized so unrelated Dashboard re-renders (sessions list updates, signal
// ticks, tab switches of OTHER projects) don't re-render every mounted project
// view. Props from App are referentially stable (strings/bools + useCallback'd
// handlers), so the shallow compare holds.
export const ProjectView = memo(ProjectViewImpl);

function ProjectViewImpl({ currentUserId, projectId, projectPath, active = true, terminalsSuspended = false, focusSessionId, onFocusSessionHandled, configuredHarnessUrl = '', configuredHarnessModel, focusHarness, onFocusHarnessHandled, conversationTarget, notificationUnread, toolbarHost, sessionNavigationHost, sessionNavigationExpanded, onActivateProject }: ProjectViewProps) {
  const queryClient = useQueryClient();
  const sessionResume = useSessionResume(projectId);
  const [terminalConnectionVersions, setTerminalConnectionVersions] = useState<Record<string, number>>({});

  const { data: projectsData } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.projects.list(),
  });
  const project = projectsData?.projects.find((p) => p.id === projectId);
  const permissions=usePermissions();
  const canManageProjectAccess=project?.owner_id===currentUserId||hasPermission(permissions.data,'project_access','write');
  const harnessUrl = project && project.tool_access !== null && project.tool_access?.access_level !== 'read' && (project.tool_access?.can_session ?? true)
    ? configuredHarnessUrl : '';

  const [restoredRecords,setRestoredRecords]=useState<Record<string,Session>>({});
  const restoreRecord=useCallback((session:Session)=>setRestoredRecords(current=>({...current,[session.id]:session})),[]);

  // Fetch running sessions for this project
  // No refetchInterval — driven by WebSocket invalidation (websocket.ts).
  const { data: sessionsData, dataUpdatedAt: sessionsUpdatedAt } = useWorkspaceSessionList();
  // Keep the complete project record set available for the project sessions
  // view and for naming/restoring older tabs beyond the global history window.
  const { data: projectHistoryData, isSuccess: projectHistoryLoaded, isFetched: projectHistorySettled, dataUpdatedAt: projectHistoryUpdatedAt } = useWorkspaceSessionList(projectId, { background: true, active });
  // A newly launched session first appears as pending in the global cache.
  // Let the most recently fetched snapshot supply its native binding/status.
  const allSessionLookup = useMemo(() => {
    const global=sessionsData?.sessions||[],project=projectHistoryData?.sessions||[];
    const records = new Map(Object.values(!projectHistoryLoaded ? restoredRecords : {}).map(session => [session.id, session]));
    const snapshots = projectHistoryUpdatedAt >= sessionsUpdatedAt ? [global, project] : [project, global];
    for (const sessions of snapshots) {
      for (const session of sessions) records.set(session.id, mergeSessionSnapshots(records.get(session.id), session));
    }
    return records;
  },[sessionsData,projectHistoryData,sessionsUpdatedAt,projectHistoryUpdatedAt,restoredRecords,projectHistoryLoaded]);
  const projectSessions = useMemo(
    () => [...allSessionLookup.values()].filter(s=>s.project_id===projectId&&isLiveSessionStatus(s.status)),
    [allSessionLookup,projectId],
  );

  // Lookup map for session metadata (cli_type, task, etc.) — used in tab rendering
  const sessionLookup = useMemo(
    () => new Map(projectSessions.map((s) => [s.id, s])),
    [projectSessions]
  );

  const [confirmBulkDeleteEnded, setConfirmBulkDeleteEnded] = useState(false);
  const [bulkDeletingEnded, setBulkDeletingEnded] = useState(false);
  const [bulkDeleteEndedError, setBulkDeleteEndedError] = useState<string | null>(null);

  // Initialize from persisted state or defaults
  const [initialized] = useState(() => {
    const saved = loadPersistedState(currentUserId, projectId);
    if (saved) {
      for (const e of saved.explorerInstances) {
        const match = e.id.match(/-explorer-(\d+)$/);
        if (match) nextExplorerSeq = Math.max(nextExplorerSeq, parseInt(match[1]) + 1);
      }
    }
    return saved;
  });
  const [showAllSessions, setShowAllSessions] = useState(initialized?.showAllSessions === true);
  const [collapsedSessionBranches, setCollapsedSessionBranches] = useState(() => new Set(
    Array.isArray(initialized?.collapsedSessionBranches) ? initialized.collapsedSessionBranches : [],
  ));

  // id → custom terminal-tab name: the cross-device-shareable slice of
  // terminalInstances. Seeded from the local cache, merged with server state on
  // mount, and consulted by the session-sync reconciliation below so a custom
  // name survives even when a tab is re-derived from a live session.
  const terminalLabelsRef = useRef<Record<string, string>>(
    Object.fromEntries(
      (initialized?.terminalInstances ?? [])
        .filter((t) => t.customLabel?.trim())
        .map((t) => [t.id, t.customLabel!.trim()]),
    ),
  );
  // State guarantees the first complete post-hydration tab snapshot is
  // written even when nothing else changes afterward.
  const [projHydrated, setProjHydrated] = useState(false);

  const [activeMode, setViewMode] = useState<ActiveMode>(initialized?.activeMode ?? 'terminal');
  const [lastSessionMode, setLastSessionMode] = useState<SessionMode>(
    initialized?.lastSessionMode ?? (initialized?.activeMode === 'harness' ? 'harness' : 'terminal'),
  );
  const setActiveMode = useCallback((mode: ActiveMode) => {
    setViewMode(mode);
    if (mode === 'terminal' || mode === 'harness') setLastSessionMode(mode);
  }, []);
  const [harnessOpen, setHarnessOpen] = useState(initialized?.harnessOpen === true);
  const [harnessTab, setHarnessTab] = useState<HarnessTabState>(initialized?.harnessTab ?? {});
  const openHarness = useCallback(() => {
    setHarnessOpen(true);
    setActiveMode('harness');
  }, [setActiveMode]);
  useEffect(() => {
    if (!projHydrated || !focusHarness || !project || !harnessUrl) return;
    openHarness();
    onFocusHarnessHandled?.();
  }, [projHydrated, focusHarness, project, harnessUrl, openHarness, onFocusHarnessHandled]);
  const [showMobileFileEditor, setShowMobileFileEditor] = useState(false);
  const [fileTreeHost,setFileTreeHost]=useState<HTMLDivElement|null>(null);
  const [fileTabsHost,setFileTabsHost]=useState<HTMLDivElement|null>(null);

  // Discover external sessions available for adoption (on-demand only, no polling)
  const { data: discoverableData, refetch: refetchDiscoverable } = useQuery({
    queryKey: ['discoverable-sessions', projectPath],
    queryFn: () => api.sessions.discoverable(projectPath),
    enabled: false, // on-demand only — triggered by user clicking "Scan"
  });
  const discoverableSessions = discoverableData?.sessions || [];

  // Terminal instances — restored from persisted state + synced with server sessions
  const [terminalInstances, setTerminalInstances] = useState<TerminalInstance[]>(
    initialized?.terminalInstances ?? []
  );
  const workspaceTabs = useMemo(() => {
    if (!harnessOpen) return terminalInstances;
    // Anchor to the first surviving tab on the right so closing a neighbor
    // leaves the Harness in place relative to the other open tabs.
    const followingIds = new Set(harnessTab.followingSessionIds);
    const next = terminalInstances.findIndex(tab => followingIds.has(tab.id));
    const index = next === -1 ? terminalInstances.length : next;
    return [
      ...terminalInstances.slice(0, index),
      { ...HARNESS_TAB, customLabel: harnessTab.customLabel },
      ...terminalInstances.slice(index),
    ];
  }, [harnessOpen, harnessTab, terminalInstances]);
  const workspaceActivity = useStreamStore(useShallow(state => workspaceTabs.map(tab => {
    const session = allSessionLookup.get(tab.id);
    return session ? sessionActivityMs(session, state.activityAt[tab.id]) : null;
  })));
  const [sortActivityById, setSortActivityById] = useState(() => new Map<string, number | null>());
  const latestActivity = useRef({ tabs: workspaceTabs, times: workspaceActivity });
  useEffect(() => {
    latestActivity.current = { tabs: workspaceTabs, times: workspaceActivity };
    if (!projHydrated || !projectHistorySettled) return;
    // Capture new tabs as they appear without moving earlier entries.
    setSortActivityById(previous => {
      if (previous.size === workspaceTabs.length && workspaceTabs.every(tab => previous.has(tab.id))) return previous;
      return new Map(workspaceTabs.map((tab, index) => {
        const captured = previous.get(tab.id);
        return [tab.id, captured === undefined ? workspaceActivity[index] : captured];
      }));
    });
  }, [projHydrated, projectHistorySettled, workspaceTabs, workspaceActivity]);
  useEffect(() => {
    if (!projHydrated || !projectHistorySettled || (!active && !sessionNavigationExpanded)) return;
    const timer = window.setInterval(() => {
      const { tabs, times } = latestActivity.current;
      setSortActivityById(previous => {
        if (previous.size === tabs.length && tabs.every((tab, index) => previous.get(tab.id) === times[index])) return previous;
        return new Map(tabs.map((tab, index) => [tab.id, times[index]]));
      });
    }, SESSION_ORDER_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, projHydrated, projectHistorySettled, sessionNavigationExpanded]);
  const sortedWorkspaceTabs = useMemo(() => workspaceTabs
    .map((tab, index) => ({ tab, index, sortAt: sortActivityById.get(tab.id) ?? null }))
    .sort((a, b) => {
      if (a.sortAt === b.sortAt) return 0;
      return (b.sortAt ?? -Infinity) - (a.sortAt ?? -Infinity);
    }), [workspaceTabs, sortActivityById]);
  useEffect(() => {
    setTerminalInstances(previous => {
      const seen: TerminalInstance[] = [];
      let changed = false;
      for (const tab of previous) {
        const name = tab.customLabel?.trim() || tab.label;
        const unique = uniqueTabName(name, seen, tab.id);
        if (unique !== name) {
          changed = true;
          if(tab.customLabel?.trim()){terminalLabelsRef.current[tab.id] = unique;seen.push({ ...tab, customLabel: unique });}
          else seen.push({ ...tab, label: unique });
        } else seen.push(tab);
      }
      return changed ? seen : previous;
    });
  }, [terminalInstances]);
  // Reordering the tab strip must not reorder the mounted xterm DOM nodes.
  // Moving a live WebGL canvas through the DOM can invalidate its painted
  // surface, leaving only the terminal background visible.
  const [terminalMountOrder, setTerminalMountOrder] = useState(() =>
    (initialized?.terminalInstances ?? []).map((terminal) => terminal.id),
  );
  useEffect(() => {
    setTerminalMountOrder((current) => {
      const next = orderItemsByKeys(terminalInstances, current, (terminal) => terminal.id)
        .map((terminal) => terminal.id);
      return next.length === current.length && next.every((id, index) => id === current[index])
        ? current
        : next;
    });
  }, [terminalInstances]);
  const mountedTerminalInstances = useMemo(
    () => orderItemsByKeys(terminalInstances, terminalMountOrder, (terminal) => terminal.id),
    [terminalInstances, terminalMountOrder],
  );
  const sessionDisplayNames = useMemo(() => {
    const labels = { ...terminalLabelsRef.current };
    for (const terminal of terminalInstances) {
      labels[terminal.id] = terminal.customLabel?.trim() || terminal.label;
    }
    return labels;
  }, [terminalInstances]);
  const locallyCreatedSessionIds = useRef(new Set<string>());
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(
    initialized?.activeTerminalId ?? null
  );
  const [syncedActiveTerminalId, setSyncedActiveTerminalId] = useState<string | null>(null);
  const selectedBeforeHydration = useRef<string | null>(null);
  // Hydration runs once. Read the latest live session set when the saved
  // workspace arrives, even if the session queries finished first.
  const activeProjectSessionIdsRef = useRef(new Set<string>());
  activeProjectSessionIdsRef.current = new Set(projectSessions.map((session) => session.id));

  // ── Inline tab rename ──────────────────────────────────────────────
  // ProjectView refocuses the active terminal (xterm) on session updates / tab
  // clicks via the `agentmanager:focus-terminal` event, which steals focus from a
  // rename <input> and would dismiss it on blur. So we never commit on blur —
  // blur just grabs focus back. Commit = Enter or a real outside mousedown;
  // cancel = Escape.
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabValue, setEditingTabValue] = useState('');
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [tabDropTargetId, setTabDropTargetId] = useState<string | null>(null);
  const [sharingTab,setSharingTab]=useState<{id:string;label:string}|null>(null);
  const [sharingLinkTab, setSharingLinkTab] = useState<{id:string; label:string} | null>(null);
  const [sharingProject,setSharingProject]=useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const beginTabRename = useCallback((tab: TerminalInstance) => {
    setEditingTabId(tab.id);
    setEditingTabValue(tab.customLabel?.trim() || tab.label);
  }, []);
  const cancelTabRename = useCallback(() => {
    setEditingTabId(null);
    setEditingTabValue('');
  }, []);
  const commitTabRename = useCallback((id: string) => {
    const currentTab = workspaceTabs.find(tab => tab.id === id);
    if (currentTab) {
      const customLabel = uniqueTabName(editingTabValue.trim() || currentTab.label, workspaceTabs, id);
      if (id === HARNESS_TAB.id) {
        setHarnessTab(current => ({ ...current, customLabel }));
      } else {
        // Keep the synced label map in lockstep so reconciliation can re-apply it.
        if (customLabel) terminalLabelsRef.current[id] = customLabel;
        else delete terminalLabelsRef.current[id];
        setTerminalInstances(current => current.map(tab => tab.id === id
          ? { ...tab, customLabel: customLabel || undefined }
          : tab));
      }
    }
    cancelTabRename();
  }, [editingTabValue, workspaceTabs, cancelTabRename]);
  const reorderTabs = useCallback((targetId: string) => {
    if (!draggingTabId || draggingTabId === targetId) return;
    if (sortedWorkspaceTabs.find(({ tab }) => tab.id === draggingTabId)?.sortAt !== null
      || sortedWorkspaceTabs.find(({ tab }) => tab.id === targetId)?.sortAt !== null) return;
    const next = moveItemByKey(workspaceTabs, draggingTabId, targetId, tab => tab.id);
    const harnessIndex = next.findIndex(tab => tab.id === HARNESS_TAB.id);
    if (harnessIndex !== -1) {
      const followingSessionIds = next.slice(harnessIndex + 1).map(tab => tab.id);
      setHarnessTab(current => ({ ...current, followingSessionIds }));
    }
    const sessionOrder = next.filter(tab => tab.id !== HARNESS_TAB.id).map(tab => tab.id);
    setTerminalInstances(current => {
      const ordered = orderItemsByKeys(current, sessionOrder, tab => tab.id);
      return ordered.every((tab, index) => tab === current[index]) ? current : ordered;
    });
  }, [draggingTabId, sortedWorkspaceTabs, workspaceTabs]);
  // Commit when the user mousedowns anywhere outside the rename input.
  useEffect(() => {
    if (editingTabId === null) return;
    const onDocPointerDown = (e: MouseEvent) => {
      if (renameInputRef.current && !renameInputRef.current.contains(e.target as Node)) {
        commitTabRename(editingTabId);
      }
    };
    document.addEventListener('mousedown', onDocPointerDown, true);
    return () => document.removeEventListener('mousedown', onDocPointerDown, true);
  }, [editingTabId, commitTabRename]);

  // Lazy-mount: only create xterm instances for terminals the user has actually viewed.
  // Prevents 8+ xterm instances from initializing simultaneously on page refresh.
  const mountedTerminals = useRef(new Set<string>());

  // Keep the three most recently used terminals hot. Older terminals retain
  // their painted xterm buffer for a grace period, then disconnect and resume
  // incrementally from a display cursor the next time they are selected.
  const initialWarmTerminalId = active ? activeTerminalId : null;
  const [warmTerminalIds, setWarmTerminalIds] = useState<Set<string>>(
    () => new Set(initialWarmTerminalId ? [initialWarmTerminalId] : []),
  );
  const warmTerminalIdsRef = useRef(warmTerminalIds);
  const recentWarmTerminalIdsRef = useRef<string[]>(initialWarmTerminalId ? [initialWarmTerminalId] : []);
  const coolingTimersRef = useRef(new Map<string, number>());
  const foregroundTerminalIdRef = useRef<string | null>(initialWarmTerminalId);

  const updateWarmTerminalIds = useCallback((update: (current: Set<string>) => Set<string>) => {
    setWarmTerminalIds((current) => {
      const next = update(current);
      warmTerminalIdsRef.current = next;
      return next;
    });
  }, []);

  const scheduleTerminalCooling = useCallback((terminalId: string, forceWhenBackground = false) => {
    const existing = coolingTimersRef.current.get(terminalId);
    if (existing !== undefined) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      coolingTimersRef.current.delete(terminalId);
      if (foregroundTerminalIdRef.current === terminalId) return;
      if (!forceWhenBackground && recentWarmTerminalIdsRef.current.includes(terminalId)) return;
      updateWarmTerminalIds((current) => {
        if (!current.has(terminalId)) return current;
        const next = new Set(current);
        next.delete(terminalId);
        return next;
      });
    }, TERMINAL_COLD_DELAY_MS);
    coolingTimersRef.current.set(terminalId, timer);
  }, [updateWarmTerminalIds]);

  const keepTerminalWarm = useCallback((terminalId: string) => {
    const cooling = coolingTimersRef.current.get(terminalId);
    if (cooling !== undefined) {
      window.clearTimeout(cooling);
      coolingTimersRef.current.delete(terminalId);
    }
    const promoted = promoteWarmTerminal(recentWarmTerminalIdsRef.current, terminalId);
    recentWarmTerminalIdsRef.current = promoted.recent;
    updateWarmTerminalIds((current) => {
      if (current.has(terminalId)) return current;
      const next = new Set(current);
      next.add(terminalId);
      return next;
    });
    for (const coolingId of promoted.cooling) scheduleTerminalCooling(coolingId);
  }, [scheduleTerminalCooling, updateWarmTerminalIds]);

  useEffect(() => {
    const foregroundId = active
      && activeMode === 'terminal'
      ? activeTerminalId
      : null;
    foregroundTerminalIdRef.current = foregroundId;
    if (foregroundId) {
      keepTerminalWarm(foregroundId);
      return;
    }
    for (const terminalId of warmTerminalIdsRef.current) {
      scheduleTerminalCooling(terminalId, true);
    }
  }, [active, activeMode, activeTerminalId, keepTerminalWarm, scheduleTerminalCooling]);

  useEffect(() => {
    const existingIds = new Set(terminalInstances.map((terminal) => terminal.id));
    recentWarmTerminalIdsRef.current = recentWarmTerminalIdsRef.current.filter((id) => existingIds.has(id));
    for (const [id, timer] of coolingTimersRef.current) {
      if (existingIds.has(id)) continue;
      window.clearTimeout(timer);
      coolingTimersRef.current.delete(id);
    }
    updateWarmTerminalIds((current) => {
      const next = new Set([...current].filter((id) => existingIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [terminalInstances, updateWarmTerminalIds]);

  useEffect(() => () => {
    for (const timer of coolingTimersRef.current.values()) window.clearTimeout(timer);
    coolingTimersRef.current.clear();
  }, []);

  // Close-tab confirmation modal state
  const [closeConfirm, setCloseConfirm] = useState<{
    id: string;
    label: string;
    type: 'session' | 'terminal';
    blockedBySchedule?: boolean;
  } | null>(null);

  // Track sessions the user explicitly closed so the sync effect doesn't re-add them
  const closedSessionIds = useRef(new Set<string>(initialized?.hiddenSessionIds ?? []));

  // Keep an affected user's already-open page in sync when an administrator
  // renames or removes one of their session tabs from the monitor page.
  useEffect(() => {
    const handleAdminTabState = (event: Event) => {
      const detail = (event as CustomEvent<{
        targetUserId?: string;
        projectId?: string;
        sessionId?: string;
        action?: 'rename' | 'delete';
        name?: string;
      }>).detail;
      if (detail?.targetUserId !== currentUserId || detail.projectId !== projectId || !detail.sessionId) return;
      if (detail.action === 'rename' && detail.name) {
        terminalLabelsRef.current[detail.sessionId] = detail.name;
        setTerminalInstances((prev) => prev.map((tab) => (
          tab.id === detail.sessionId ? { ...tab, customLabel: detail.name } : tab
        )));
        return;
      }
      if (detail.action === 'delete') {
        closedSessionIds.current.add(detail.sessionId);
        locallyCreatedSessionIds.current.delete(detail.sessionId);
        delete terminalLabelsRef.current[detail.sessionId];
        setClosedIdsVersion((value) => value + 1);
        setTerminalInstances((prev) => prev.filter((tab) => tab.id !== detail.sessionId));
        setActiveTerminalId((activeId) => activeId === detail.sessionId ? null : activeId);
      }
    };
    window.addEventListener('agentmanager:user-tab-state', handleAdminTabState);
    return () => window.removeEventListener('agentmanager:user-tab-state', handleAdminTabState);
  }, [activeTerminalId, currentUserId, projectId]);
  // Counter to force re-render when closedSessionIds changes (refs don't trigger re-renders)
  const [closedIdsVersion, setClosedIdsVersion] = useState(0);

  // The saved workspace decides which ended tabs were open. After hydration,
  // keep every open tab whose session still belongs to this project across
  // runtime status changes, including tabs discovered while the page is open.
  useEffect(() => {
    if (!projHydrated || !projectHistoryLoaded) return;
    const known = new Map([...allSessionLookup.values()]
      .filter(session => session.project_id === projectId)
      .map(session => [session.id, session]));
    for (const id of known.keys()) locallyCreatedSessionIds.current.delete(id);
    let prunedHidden = false;
    for (const id of closedSessionIds.current) {
      if (!known.has(id) && !locallyCreatedSessionIds.current.has(id)) {
        closedSessionIds.current.delete(id);
        prunedHidden = true;
      }
    }
    if (prunedHidden) setClosedIdsVersion(value => value + 1);

    setTerminalInstances(previous => {
      const retained = previous.filter(tab => !closedSessionIds.current.has(tab.id)
        && (known.has(tab.id) || locallyCreatedSessionIds.current.has(tab.id)));
      const instances = applySessionTabTasks(
        retained.map(tab => {
          const customLabel = terminalLabelsRef.current[tab.id];
          return customLabel && customLabel !== tab.customLabel ? { ...tab, customLabel } : tab;
        }),
        Object.fromEntries([...known].map(([id, session]) => [id, session.task])),
        Object.fromEntries([...known].map(([id, session]) => [id, session.native_title])),
      );
      const included = new Set(instances.map(tab => tab.id));
      for (const session of projectSessions) {
        if (!included.has(session.id) && !closedSessionIds.current.has(session.id)) {
          instances.push({
            id: session.id,
            label: nextSessionTabLabel(session, instances),
            customLabel: terminalLabelsRef.current[session.id],
          });
        }
      }
      return instances.length === previous.length && instances.every((tab, i) => tab === previous[i])
        ? previous : instances;
    });
  }, [allSessionLookup, projectSessions, projectId, projHydrated, projectHistoryLoaded]);

  // Select a tab after the current one was removed or access changed.
  useEffect(() => {
    if (projHydrated && projectHistoryLoaded && !terminalInstances.some(tab => tab.id === activeTerminalId)) {
      setActiveTerminalId(terminalInstances[0]?.id ?? null);
    }
  }, [terminalInstances, activeTerminalId, projHydrated, projectHistoryLoaded]);

  // Focus a specific session when requested (e.g. from the admin monitor or a quick-launch command)
  useEffect(() => {
    if (!focusSessionId) return;

    // Voice command / quick-launch: create new terminal or session (optionally with cli type)
    const createMatch = focusSessionId.match(/^__voice_create_(terminal|session)(?:_([a-z][a-z0-9_-]{0,63}))?$/);
    if (createMatch) {
      if (!projectPath) return;
      const type = createMatch[1] as 'terminal' | 'session';
      const cliType = (createMatch[2] as string | undefined) || 'claude';
      console.log(`[QuickLaunch] Creating new ${type} (${cliType})`);
      if (type === 'terminal') {
        api.sessions.create({ project_path: projectPath, mode: 'terminal', project_id: projectId })
          .then((data) => {
            if (data.session?.id) {
              handleSessionCreated(data.session);
              queryClient.invalidateQueries({ queryKey: ['sessions'] });
            }
          })
          .catch((err) => console.error(`[QuickLaunch] Failed to create terminal:`, err));
      } else {
        api.sessions.create({
          project_path: projectPath,
          mode: 'session',
          project_id: projectId,
          cli_type: cliType,
        })
          .then((data) => {
            if (data.session?.id) {
              handleSessionCreated(data.session);
              queryClient.invalidateQueries({ queryKey: ['sessions'] });
            }
          })
          .catch((err) => console.error(`[QuickLaunch] Failed to create ${type}:`, err));
      }
      onFocusSessionHandled?.();
      return;
    }

    // Regular session ID focus
    // Apply explicit navigation after the saved tab state has been restored,
    // so hydration cannot replace the tab that the user just chose to open.
    if (!projHydrated) return;
    if (!terminalInstances.some((tab) => tab.id === focusSessionId)) {
      const target = allSessionLookup.get(focusSessionId);
      if (target?.project_id === projectId) {
        closedSessionIds.current.delete(focusSessionId);
        setClosedIdsVersion((value) => value + 1);
        setTerminalInstances((prev) => prev.some(tab=>tab.id===focusSessionId)?prev:[...prev, { id: focusSessionId, label: nextSessionTabLabel(target, prev), customLabel: terminalLabelsRef.current[focusSessionId] }]);
        setActiveTerminalId(focusSessionId);

        setActiveMode('terminal');
        return;
      }
    }
    if (terminalInstances.some((t) => t.id === focusSessionId)) {
      setActiveTerminalId(focusSessionId);

      setActiveMode('terminal');
      onFocusSessionHandled?.();
      focusTerminalById(focusSessionId);
    }
  }, [focusSessionId, onFocusSessionHandled, projectId, projectPath, queryClient, allSessionLookup, terminalInstances, projHydrated, setActiveMode]);

  // Explorer instances
  const [explorerInstances, setExplorerInstances] = useState<ExplorerInstance[]>(() => {
    const owned = (initialized?.explorerInstances ?? []).filter((tab) =>
      ownsExplorerTab(currentUserId, projectId, tab.id),
    );
    if (owned.length) return owned;
    const id = `${currentUserId}-${projectId}-explorer-${nextExplorerSeq++}`;
    return [{ id, label: 'Explorer 1' }];
  });
  const [explorerMountOrder, setExplorerMountOrder] = useState(() =>
    explorerInstances.map((explorer) => explorer.id),
  );
  useEffect(() => {
    setExplorerMountOrder((current) => {
      const next = orderItemsByKeys(explorerInstances, current, (explorer) => explorer.id)
        .map((explorer) => explorer.id);
      return next.length === current.length && next.every((id, index) => id === current[index])
        ? current
        : next;
    });
  }, [explorerInstances]);
  const mountedExplorerInstances = useMemo(
    () => orderItemsByKeys(explorerInstances, explorerMountOrder, (explorer) => explorer.id),
    [explorerInstances, explorerMountOrder],
  );

  const [activeExplorerId, setActiveExplorerId] = useState(() =>
    initialized?.activeExplorerId
      && explorerInstances.some((tab) => tab.id === initialized.activeExplorerId)
      ? initialized.activeExplorerId
      : explorerInstances[0].id,
  );
  // Persist state to localStorage (instant-paint cache + offline fallback).
  useEffect(() => {
    if (!projHydrated) return;
    persistState(currentUserId, projectId, {
      activeMode,
      lastSessionMode,
      showAllSessions,
      collapsedSessionBranches: [...collapsedSessionBranches],
      harnessOpen,
      harnessTab,
      explorerInstances,
      activeExplorerId,
      terminalInstances,
      activeTerminalId,
      pendingSelection: activeTerminalId !== syncedActiveTerminalId,
      hiddenSessionIds: [...closedSessionIds.current],
    });
  }, [currentUserId, projectId, activeMode, lastSessionMode, showAllSessions, collapsedSessionBranches, harnessOpen, harnessTab, explorerInstances, activeExplorerId, terminalInstances, activeTerminalId, syncedActiveTerminalId, closedIdsVersion, projHydrated]);

  // Wait for a successful read before treating the local cache as authoritative
  // or writing it back. Reuse the same snapshot that selected the active project.
  const { data: savedView, isSuccess: savedViewLoaded, isFetching: refreshingSavedView } = useWorkspaceState(currentUserId);
  useEffect(() => {
    if (projHydrated || !savedViewLoaded || refreshingSavedView) return;
    const saved = savedView.state?.[`project:${projectId}`] as {
      terminalLabels?: Record<string, string>;
      terminalInstances?: TerminalInstance[];
      activeTerminalId?: string | null;
      hiddenSessionIds?: string[];
      explorerInstances?: ExplorerInstance[];
    } | undefined;
    if (saved?.terminalLabels) {
      terminalLabelsRef.current = { ...terminalLabelsRef.current, ...saved.terminalLabels };
    }
    if (Array.isArray(saved?.hiddenSessionIds)) {
      closedSessionIds.current = new Set(saved.hiddenSessionIds);
      setClosedIdsVersion(value => value + 1);
    }
    if (Array.isArray(saved?.terminalInstances)) {
      const serverTabs = saved.terminalInstances;
      const retainLocal = new Set(activeProjectSessionIdsRef.current);
      for (const id of locallyCreatedSessionIds.current) retainLocal.add(id);
      setTerminalInstances(previous => reconcileHydratedTerminalInstances(
        previous, serverTabs, closedSessionIds.current, retainLocal,
      ));
    } else if (closedSessionIds.current.size) {
      setTerminalInstances(previous => previous.filter(tab => !closedSessionIds.current.has(tab.id)));
    }
    setSyncedActiveTerminalId(saved?.activeTerminalId ?? null);
    const localSelection = selectedBeforeHydration.current
      ?? (initialized?.pendingSelection ? initialized.activeTerminalId : null);
    const keepLocalSelection = localSelection && !closedSessionIds.current.has(localSelection)
      && (!Array.isArray(saved?.terminalInstances) || saved.terminalInstances.some(tab => tab.id === localSelection)
        || activeProjectSessionIdsRef.current.has(localSelection));
    if (!keepLocalSelection && saved?.activeTerminalId && !closedSessionIds.current.has(saved.activeTerminalId)) {
      setActiveTerminalId(saved.activeTerminalId);
    }
    if (Array.isArray(saved?.explorerInstances) && saved.explorerInstances.length) {
      const owned = saved.explorerInstances.filter(tab => ownsExplorerTab(currentUserId, projectId, tab.id));
      setExplorerInstances(previous => {
        const byId = new Map(previous.map(tab => [tab.id, tab]));
        for (const tab of owned) byId.set(tab.id, tab);
        return [...byId.values()];
      });
    }
    setProjHydrated(true);
  }, [currentUserId, projectId, projHydrated, savedView, savedViewLoaded, refreshingSavedView, initialized]);

  // Debounced write-back after hydration. The backend session row remains the
  // source of truth for whether a CLI exists; this state preserves presentation
  // order, active selection and explicit hidden tabs.
  useEffect(() => {
    if (!projHydrated||!projectHistoryLoaded) return;
    let cancelled = false;
    const h = setTimeout(() => {
      const terminalLabels: Record<string, string> = {};
      for (const t of terminalInstances) {
        const cl = t.customLabel?.trim();
        if (cl) terminalLabels[t.id] = cl;
      }
      api.userState.set(`project:${projectId}`, {
        terminalLabels,
        terminalInstances,
        activeTerminalId,
        hiddenSessionIds: [...closedSessionIds.current],
        explorerInstances,
      }).then(() => {
        if (!cancelled) setSyncedActiveTerminalId(activeTerminalId);
      }).catch(() => {});
    }, 600);
    return () => { cancelled = true; clearTimeout(h); };
  }, [projHydrated, projectHistoryLoaded, projectId, terminalInstances, activeTerminalId, closedIdsVersion, explorerInstances]);

  function handleSessionCreated(session: Session) {
    // Creation already returned authoritative metadata. Do not wait for history
    // enrichment before mounting the new session (which may have no messages).
    for (const queryKey of [['sessions'], ['project-sessions', projectId]]) {
      void queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData<{ sessions: Session[] }>(queryKey, current => ({
        sessions: [session, ...(current?.sessions || []).filter(item => item.id !== session.id)],
      }));
    }
    locallyCreatedSessionIds.current.add(session.id);
    setTerminalInstances((prev) => {
      if (prev.some((t) => t.id === session.id)) return prev;
      return [...prev, { id: session.id, label: nextSessionTabLabel(session, prev), customLabel: terminalLabelsRef.current[session.id] }];
    });
    setActiveTerminalId(session.id);
  }

  function handleOpenProjectSession(session: Session) {
    queryClient.setQueryData<{ sessions: Session[] }>(['sessions'], (current) => ({
      sessions: [session, ...(current?.sessions || []).filter((item) => item.id !== session.id)],
    }));
    unhideSession(session.id, session);
    setActiveMode('terminal');
  }

  // Track when an adopt is in flight to suppress the hidden list during the race
  const adoptingRef = useRef(false);

  // Compute hidden sessions (user hid the tab but process is still running)
  // Use all sessions (not projectSessions) because project_id filtering may not match
  // closedSessionIds is already scoped to this ProjectView instance
  const hiddenSessions = useMemo(() => {
    void closedIdsVersion; // depend on version counter so this recomputes when sessions are hidden/unhidden
    // Suppress hidden list while adopt is in flight (avoids race with SSE-driven refetch)
    if (adoptingRef.current) return [];
    if (closedSessionIds.current.size === 0) return [];
    // Only show hidden sessions for this project, and exclude sessions with open tabs
    const openTabIds = new Set(terminalInstances.map((t) => t.id));
    return projectSessions.filter((session) =>
      closedSessionIds.current.has(session.id) &&
      !openTabIds.has(session.id)
    );
  }, [projectSessions, closedIdsVersion, terminalInstances]);

  // Recently-ended sessions for this project that aren't already open as tabs —
  // reopening one restores its last screen (from the snapshot) and offers Resume.
  const endedSessions = useMemo(() => {
    const openTabIds = new Set(terminalInstances.map((t) => t.id));
    return (sessionsData?.sessions || [])
      .filter((session) =>
        session.project_id === projectId &&
        (session.status === 'completed' || session.status === 'failed' || session.status === 'cancelled') &&
        !openTabIds.has(session.id)
      )
      .sort((a, b) => (b.completed_at || b.created_at || '').localeCompare(a.completed_at || a.created_at || ''))
      .slice(0, 12);
  }, [sessionsData, projectId, terminalInstances]);

  function unhideSession(id: string, knownSession?: Session) {
    closedSessionIds.current.delete(id);
    setClosedIdsVersion((v) => v + 1);

    // Find the session data to determine its type and re-add the tab
    const allSessions = sessionsData?.sessions || [];
    const session = knownSession || allSessions.find((candidate) => candidate.id === id);
    if (session) {
      setTerminalInstances((prev) => {
        if (prev.some((t) => t.id === id)) return prev;
        return [...prev, { id, label: nextSessionTabLabel(session, prev), customLabel: terminalLabelsRef.current[id] }];
      });
      setActiveTerminalId(id);

    }

    queryClient.invalidateQueries({ queryKey: ['sessions'] });
    setShowAdoptMenu(false);
  }

  function unhideAll() {
    const ids = [...closedSessionIds.current];
    closedSessionIds.current.clear();
    setClosedIdsVersion((v) => v + 1);

    const allSessions = sessionsData?.sessions || [];
    setTerminalInstances((prev) => {
      const updated = [...prev];
      for (const id of ids) {
        if (updated.some((t) => t.id === id)) continue;
        const session = allSessions.find((candidate) => candidate.id === id && (candidate.status === 'running' || candidate.status === 'detached'));
        if (!session) continue;
        updated.push({ id, label: nextSessionTabLabel(session, updated), customLabel: terminalLabelsRef.current[id] });
      }
      return updated;
    });


    queryClient.invalidateQueries({ queryKey: ['sessions'] });
    setShowAdoptMenu(false);
  }

  // Permanently delete an ended session record (row + events + snapshot).
  async function deleteEndedSession(id: string) {
    try {
      await api.sessions.deleteRecord(id);
    } catch (err) {
      console.error('Failed to delete session record:', err);
    }
    queryClient.invalidateQueries({ queryKey: ['sessions'] });
  }

  async function deleteAllEndedSessions() {
    if (bulkDeletingEnded) return;
    setBulkDeletingEnded(true);
    setBulkDeleteEndedError(null);
    try {
      const result = await api.sessions.deleteEndedRecords(projectId);
      if (result.failed > 0) throw new Error(`${result.failed} record(s) could not be deleted`);
      setConfirmBulkDeleteEnded(false);
      await queryClient.invalidateQueries({ queryKey: ['sessions'] });
    } catch (err) {
      console.error('Failed to delete ended session records:', err);
      setBulkDeleteEndedError((err as Error).message || 'Delete failed');
    } finally {
      setBulkDeletingEnded(false);
    }
  }

  const [showAdoptMenu, setShowAdoptMenu] = useState(false);
  const adoptMenuRef = useRef<HTMLDivElement>(null);
  const adoptDropdownRef = useRef<HTMLDivElement>(null);

  // Close adopt menu on outside click
  useEffect(() => {
    if (!showAdoptMenu) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (adoptMenuRef.current?.contains(target)) return;
      if (adoptDropdownRef.current?.contains(target)) return;
      setShowAdoptMenu(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showAdoptMenu]);

  async function handleAdoptSession(socketPath: string) {
    setShowAdoptMenu(false);
    adoptingRef.current = true;
    try {
      const result = await api.sessions.adopt(socketPath, projectId);
      const sid = result.session.id;

      // Clear from hidden sessions so it doesn't show up in the adopt dropdown
      closedSessionIds.current.delete(sid);
      setClosedIdsVersion((v) => v + 1);

      // Refresh sessions data so projectSessions includes the re-adopted session
      // (needed for hideCursor prop which enables the force-resize redraw trick)
      await queryClient.invalidateQueries({ queryKey: ['sessions'] });
      queryClient.invalidateQueries({ queryKey: ['discoverable-sessions'] });

      // If an adopted session already has a tab,
      // force remount the Terminal component to reset its WebSocket state
      const existing = terminalInstances.find((t) => t.id === sid);
      if (existing) {
        setTerminalInstances((prev) =>
          prev.map((t) => (t.id === sid ? { ...t, id: sid + '_readopting' } : t))
        );
        setTimeout(() => {
          setTerminalInstances((prev) =>
            prev.map((t) => (t.id === sid + '_readopting' ? { ...t, id: sid } : t))
          );
          setActiveTerminalId(sid);
        }, 100);
      } else {
        handleSessionCreated(result.session);
      }
    } catch (err) {
      console.error('Failed to adopt session:', err);
    } finally {
      adoptingRef.current = false;
      setClosedIdsVersion((v) => v + 1); // force recompute now that adopt is done
    }
  }

  function removeTerminalTabFromState(id: string) {
    const remaining = terminalInstances.filter((terminal) => terminal.id !== id);
    const nextActiveTerminalId = activeTerminalId === id
      ? remaining[0]?.id ?? null
      : activeTerminalId;
    closedSessionIds.current.add(id);
    locallyCreatedSessionIds.current.delete(id);
    mountedTerminals.current.delete(id);
    sessionResume.forget(id);
    setTerminalConnectionVersions((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    delete terminalLabelsRef.current[id];
    setClosedIdsVersion((v) => v + 1);
    setTerminalInstances(remaining);
    setActiveTerminalId(nextActiveTerminalId);

    // A process/browser crash must not let the previous local or server
    // snapshot resurrect this tab on the next startup. Persist this user action
    // immediately; the normal debounced writer will still reconcile later UI.
    const hiddenSessionIds = [...closedSessionIds.current];
    persistState(currentUserId, projectId, {
      activeMode,
      lastSessionMode,
      showAllSessions,
      collapsedSessionBranches: [...collapsedSessionBranches],
      harnessOpen,
      harnessTab,
      explorerInstances,
      activeExplorerId,
      terminalInstances: remaining,
      activeTerminalId: nextActiveTerminalId,
      hiddenSessionIds,
    });
  }

  async function closeTerminal(id:string,removeRecord=false) {
    if (removeRecord) await api.sessions.queueRecordDeletion(id);
    else await api.sessions.closeTab(id);
    removeTerminalTabFromState(id);
    setCloseConfirm(null);
    void queryClient.invalidateQueries({queryKey:['sessions']});
    void queryClient.invalidateQueries({queryKey:['project-sessions',projectId]});
  }

  async function closeEndedSession(id: string) {
    try {
      await closeTerminal(id);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'scheduled_tasks_enabled') throw error;
      const tab = terminalInstances.find(entry => entry.id === id);
      if (!tab) throw error;
      setCloseConfirm({
        id, label: tab.customLabel || tab.label,
        type: allSessionLookup.get(id)?.mode === 'terminal' ? 'terminal' : 'session',
        blockedBySchedule: true,
      });
    }
  }

  async function reconnectTerminal(oldId: string) {
    try {
      const { session: oldSession } = await api.sessions.get(oldId).catch(() => ({ session: null }));
      // A restored CLI may already be running while its browser connection
      // failed. Reattach the same session instead of launching another CLI.
      if (oldSession && ['running', 'pending', 'launching'].includes(oldSession.status)) {
        setTerminalConnectionVersions((current) => ({ ...current, [oldId]: (current[oldId] ?? 0) + 1 }));
        return;
      }
      if (oldSession?.status === 'detached') {
        await api.sessions.reconnect(oldId);
        setTerminalInstances((prev) =>
          prev.map((t) => (t.id === oldId ? { ...t, id: oldId + '_reconnecting' } : t))
        );
        setTimeout(() => {
          setTerminalInstances((prev) =>
            prev.map((t) => (t.id === oldId + '_reconnecting' ? { ...t, id: oldId } : t))
          );
          setActiveTerminalId(oldId);
        }, 50);
        return;
      }

      // Ended session (completed/failed/cancelled): resume it in place — reuses
      // the same id and reloads the native Claude/Codex conversation. Once it's running again,
      // the tab re-renders from the ended (HistoryViewer) view to a live Terminal.
      if (oldSession && ['completed', 'failed', 'cancelled'].includes(oldSession.status)) {
        const resumable=agentSupports(oldSession,'resume')&&!!agentNativeId(oldSession);
        if (resumable) {
          await sessionResume.resume(oldId);
          setActiveTerminalId(oldId);
          return;
        }
        // Not resumable (plain terminal or an old uncaptured CLI session) —
        // fall through to a fresh session.
      }

      const result = await api.sessions.create({
        project_path: projectPath,
        project_id: projectId,
      });
      const newId = result.session.id;
      setTerminalInstances((prev) =>
        prev.map((t) => (t.id === oldId ? { ...t, id: newId } : t))
      );
      setActiveTerminalId(newId);
    } catch (err) {
      console.error('Failed to reconnect terminal:', err);
    }
  }

  // Focus a terminal's xterm textarea after switching views
  function focusTerminalById(sessionId: string) {
    // Terminals stay mounted, sized and connected, so switching only needs to wait
    // for the visibility flip to commit before focusing — one frame, not a fixed 100ms.
    requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent('agentmanager:focus-terminal', {
        detail: { sessionId },
      }));
    });
  }

  // Cross-tab refresh coordination
  const [gitSavedFile, setGitSavedFile] = useState<FileRefreshRequest | null>(null);
  const [explorerSavedFile, setExplorerSavedFile] = useState<string | null>(null);
  const [explorerUploadRequest, setExplorerUploadRequest] = useState<(FileUploadRequest & { explorerId: string }) | null>(null);

  const handleGitFileSaved = useCallback((filePath: string) => {
    setGitSavedFile((previous) => ({ path: filePath, revision: (previous?.revision ?? 0) + 1 }));
  }, []);

  const handleExplorerFileSaved = useCallback((filePath: string) => {
    setExplorerSavedFile(filePath);
  }, []);

  // File links open in the shared workspace without replacing its tab strip.
  const [openInExplorerRequest, setOpenInExplorerRequest] = useState<{ path: string; key: number } | null>(null);
  const handleOpenInExplorer = useCallback((filePath: string) => {
    setActiveMode('explorer');
    setOpenInExplorerRequest({ path: filePath, key: Date.now() });
  }, [setActiveMode]);

  const prevMode = useRef(activeMode);
  useEffect(() => {
    if (activeMode === 'git' && prevMode.current !== 'git' && explorerSavedFile) {
      setExplorerSavedFile(null);
    }
    prevMode.current = activeMode;
  }, [activeMode, explorerSavedFile]);

  const showFileWorkspace = activeMode === 'explorer';
  const [sessionControlsHost,setSessionControlsHost]=useState<HTMLDivElement|null>(null);
  const [showTabSwitcher, setShowTabSwitcher] = useState(false);
  const [showSessionSearch, setShowSessionSearch] = useState(false);
  const nestedSessionNavigation = sessionNavigationExpanded !== undefined;
  const sessionSidebarOpen = sessionNavigationExpanded ?? true;
  const [sessionSearch, setSessionSearch] = useState('');
  const sessionSearchToggle = useRef<HTMLButtonElement>(null);
  const sessionTabList = useRef<HTMLElement>(null);
  const sessionFilter = sessionSearch.trim().toLocaleLowerCase();
  const activeWorkspaceTab = activeMode === 'harness' ? HARNESS_TAB.id : activeMode === 'terminal' ? activeTerminalId : null;
  const nativeParents = sessionSidebarOpen && projectHistorySettled ? workspaceTabs.flatMap(({id}) => {
    const parent = allSessionLookup.get(id);
    return parent && agentNativeId(parent) && agentSupports(parent, 'nativeChildren') ? [parent] : [];
  }) : [];
  const nativeQueries = useQueries({
    queries: nativeParents.map(parent => ({
      queryKey: ['native-agent-children', parent.id, agentNativeId(parent), parent.agent_environment_id],
      queryFn: ({signal}: {signal: AbortSignal}) => api.sessions.nativeChildren(parent.id, signal),
      retry: false,
    })),
  });
  const nativeRows = new Map<string, {child: NativeAgentChild; root: Session; parentId: string}>();
  const nativeRowId = (rootId: string, childId: string) => `native-child:${rootId}:${childId}`;
  nativeParents.forEach((root, index) => {
    for (const child of nativeQueries[index]?.data?.children ?? []) {
      const parentId = child.parent_id ? nativeRowId(root.id, child.parent_id) : root.id;
      nativeRows.set(nativeRowId(root.id, child.id), {child, root, parentId});
    }
  });
  const [selectedNativeChild, setSelectedNativeChild] = useState<string | null>(null);
  const selectedChild = selectedNativeChild ? nativeRows.get(selectedNativeChild) : undefined;
  const childReplies = useQuery({
    queryKey: ['native-agent-children', selectedChild?.root.id, selectedChild && agentNativeId(selectedChild.root),
      selectedChild?.root.agent_environment_id, selectedChild?.child.id],
    queryFn: ({signal}) => api.sessions.nativeChildReplies(selectedChild!.root.id, selectedChild!.child.id, signal),
    enabled: !!selectedChild, retry: false,
  });
  const visibleNativeRows = [...nativeRows].filter(([, {child}]) => child.status !== 'completed');
  const navigationParent = (id: string) => {
    let parentId = nativeRows.get(id)?.parentId;
    while (parentId) {
      const parent = nativeRows.get(parentId);
      if (parent?.child.status !== 'completed') break;
      parentId = parent.parentId;
    }
    return parentId ?? allSessionLookup.get(id)?.parent_session_id;
  };
  const tabBranches = sessionTabTree([
    ...sortedWorkspaceTabs,
    ...visibleNativeRows.map(([id, {child}]) => ({tab: {id, label: child.name, customLabel: undefined}, index: -1, sortAt: null})),
  ], navigationParent);
  const showTreeMarkers = visibleNativeRows.length > 0 || sortedWorkspaceTabs.some(({tab}) => navigationParent(tab.id));
  const previewBranches = tabBranches.filter((branch, index) =>
    index < SESSION_PREVIEW_LIMIT || branch.some(({ tab }) => (active && tab.id === activeWorkspaceTab) || tab.id === editingTabId),
  );
  const remainingSessions = workspaceTabs.length - previewBranches.reduce((total, branch) => total + branch.filter(({index}) => index >= 0).length, 0);
  const visibleWorkspaceTabs = sessionFilter
    ? tabBranches.flatMap(branch => {
      const matching = new Set(branch.filter(({ tab }) =>
        (tab.customLabel?.trim() || tab.label).toLocaleLowerCase().includes(sessionFilter),
      ).map(({ tab }) => tab.id));
      for (const { tab, depth } of [...branch].reverse()) {
        if (depth && matching.has(tab.id)) {
          const parent = navigationParent(tab.id);
          if (parent) matching.add(parent);
        }
      }
      return branch.filter(({ tab }) => matching.has(tab.id));
    })
    : (nestedSessionNavigation && !showAllSessions ? previewBranches : tabBranches).flatMap(branch => {
      let collapsedDepth = Infinity;
      return branch.filter(({ tab, depth }) => {
        if (depth > collapsedDepth) return false;
        collapsedDepth = collapsedSessionBranches.has(tab.id) ? depth : Infinity;
        return true;
      });
    });
  const scheduledTasksKey = ['scheduled-tasks', projectId];
  const { data: scheduledData } = useQuery({
    queryKey: scheduledTasksKey,
    queryFn: () => api.scheduledTasks.list(projectId),
    enabled: (active || !!sessionNavigationExpanded) && workspaceTabs.length > 0,
    retry: false,
  });
  const scheduledTasksBySession = useMemo(() => {
    const bySession = new Map<string, ScheduledTask[]>();
    for (const task of scheduledData?.tasks ?? []) {
      const sessionId = task.target_session_id;
      if (task.target_type !== 'existing' || !sessionId) continue;
      const tasks = bySession.get(sessionId);
      if (tasks) tasks.push(task);
      else bySession.set(sessionId, [task]);
    }
    return bySession;
  }, [scheduledData]);
  const scheduleToggle = useMutation({
    mutationFn: async ({ tasks, enabled }: {
      sessionId: string;
      label: string;
      tasks: ScheduledTask[];
      enabled: boolean;
    }) => {
      const updated = new Map<string, ScheduledTask>();
      const failures: string[] = [];
      for (const task of tasks) {
        if (Boolean(task.enabled) === enabled) continue;
        try {
          const { task: saved } = await api.scheduledTasks.update(task.id, { enabled });
          updated.set(saved.id, saved);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : '请重试');
        }
      }
      if (updated.size) {
        queryClient.setQueryData<{ tasks: ScheduledTask[] }>(scheduledTasksKey, current =>
          current && { tasks: current.tasks.map(task => updated.get(task.id) ?? task) },
        );
      }
      if (failures.length) {
        const action = enabled ? '启用' : '停用';
        const summary = updated.size ? `${action}未完成（${failures.length} 项失败）` : `${action}定时任务失败`;
        throw new Error(`${summary} · ${failures[0]}`);
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: scheduledTasksKey }),
  });
  const scheduledToggleError = scheduleToggle.error && `${scheduleToggle.variables?.label} · ${scheduleToggle.error.message}`;
  const scheduleForSession = (sessionId: string, label: string): SessionScheduleAction | undefined => {
    const tasks = scheduledTasksBySession.get(sessionId);
    if (!tasks) return;
    const enabled = tasks.some(task => task.enabled);
    return {
      label,
      enabled,
      multiple: tasks.length > 1,
      busy: scheduleToggle.isPending && scheduleToggle.variables?.sessionId === sessionId,
      disabled: scheduleToggle.isPending,
      onToggle: () => {
        if (!scheduleToggle.isPending) scheduleToggle.mutate({ sessionId, label, tasks, enabled: !enabled });
      },
    };
  };

  useEffect(() => {
    if (!active || !sessionSidebarOpen || sessionFilter || !activeWorkspaceTab) return;
    const revealActive = () => {
      const list = sessionTabList.current;
      const current = list?.querySelector<HTMLElement>('[data-active="true"]');
      const scroller = nestedSessionNavigation ? list?.closest<HTMLElement>('.workspace-project-tabs') : list;
      if (!scroller?.clientHeight || !current) return;
      const bounds = scroller.getBoundingClientRect();
      const row = current.getBoundingClientRect();
      if (row.top < bounds.top) scroller.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) scroller.scrollTop += row.bottom - bounds.bottom;
    };
    revealActive();
    window.addEventListener('resize', revealActive);
    return () => window.removeEventListener('resize', revealActive);
  }, [active, activeWorkspaceTab, nestedSessionNavigation, sessionFilter, sessionSidebarOpen, sessionNavigationHost, visibleWorkspaceTabs.length]);

  function selectWorkspaceTab(id: string) {
    setSessionSearch('');
    setShowSessionSearch(false);
    if (nativeRows.has(id)) { setSelectedNativeChild(id); return; }
    onActivateProject?.(projectId);
    if (id === HARNESS_TAB.id) {
      openHarness();
      return;
    }
    if (!projHydrated) selectedBeforeHydration.current = id;
    setActiveTerminalId(id);
    setActiveMode('terminal');
    focusTerminalById(id);
  }

  const adoptAnchor = showAdoptMenu ? adoptMenuRef.current?.getBoundingClientRect() : undefined;
  const adoptWidth = showAdoptMenu ? Math.min(360, window.innerWidth - 16) : 0;
  const adoptRight = adoptAnchor ? Math.min(window.innerWidth - 8, adoptAnchor.right) : 8;

  const activeShareTab = activeMode === 'terminal' && activeTerminalId ? allSessionLookup.get(activeTerminalId) : null;
  const activeShareLabel = activeShareTab && workspaceTabs.find(tab => tab.id === activeShareTab.id);
  const projectToolbar = (
    <div className="workspace-project-toolbar">
      {workspaceTabs.length > 0 && <button
        type="button"
        className="workspace-subtab-action workspace-compact-session-switcher"
        aria-label="切换会话"
        aria-haspopup="dialog"
        title="切换会话"
        onClick={() => setShowTabSwitcher(true)}
      >
        <List className="h-4 w-4" aria-hidden="true" />
      </button>}
      <div role="toolbar" aria-label="项目工具栏" className="workspace-project-tools">
        {projectToolButtons.map(({ id, icon: Icon, title }) => {
          const isActive = activeMode === id || (id === 'terminal' && activeMode === 'harness');
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                const mode = id === 'terminal' && harnessOpen ? lastSessionMode : id;
                setActiveMode(mode);
                if (mode === 'explorer') setShowMobileFileEditor(false);
                if (mode === 'terminal' && activeTerminalId) focusTerminalById(activeTerminalId);
              }}
              onDragOver={id === 'explorer' ? (event) => {
                if (!isFileDrag(event.dataTransfer)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                setActiveMode('explorer');
                setShowMobileFileEditor(false);
              } : undefined}
              onDrop={id === 'explorer' ? (event) => {
                if (!isFileDrag(event.dataTransfer)) return;
                event.preventDefault();
                event.stopPropagation();
                setActiveMode('explorer');
                setShowMobileFileEditor(false);
                const files = droppedFiles(event.dataTransfer);
                setExplorerUploadRequest((previous) => ({ ...files, explorerId: activeExplorerId, key: (previous?.key ?? 0) + 1 }));
              } : undefined}
              aria-label={title}
              aria-pressed={isActive}
              title={title}
              className="workspace-project-tool flex items-center justify-center rounded transition-colors"
              style={{
                background: isActive ? 'var(--bg-tertiary)' : 'transparent',
                color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <Icon className="w-4 h-4" />
            </button>
          );
        })}
        {activeShareTab?.can_manage_access && (activeShareTab.mode !== 'terminal' || agentNativeId(activeShareTab)) && activeShareLabel && (
          <button type="button" className="workspace-project-tool flex items-center justify-center rounded"
            aria-label="共享链接" title="共享链接" aria-haspopup="dialog"
            onClick={() => setSharingLinkTab({ id: activeShareTab.id,
              label: activeShareLabel.customLabel || activeShareLabel.label })}>
            <Link2 className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {canManageProjectAccess&&<button type="button" className="workspace-project-tool flex items-center justify-center rounded" aria-label="项目授权" title="项目授权" onClick={()=>setSharingProject(true)}><Users className="w-4 h-4"/></button>}
      </div>
      <div className="workspace-session-actions">
        {/* Adopt external session button — on-demand scan */}
        <div ref={adoptMenuRef}>
          <button
            type="button"
            aria-label="恢复或接管会话"
            aria-expanded={showAdoptMenu}
            onClick={async () => {
              if (showAdoptMenu) {
                setShowAdoptMenu(false);
              } else {
                await refetchDiscoverable();
                setShowAdoptMenu(true);
              }
            }}
            className="flex items-center gap-1 px-2 rounded-md shrink-0 transition-colors text-xs"
            title={hiddenSessions.length > 0 ? `${hiddenSessions.length} hidden session(s) — click to restore` : endedSessions.length > 0 ? `${endedSessions.length} recent ended session(s) — click to reopen` : 'Scan for external sessions to adopt'}
            style={{
              height: 24,
              color: hiddenSessions.length > 0 ? '#f59e0b' : showAdoptMenu ? 'var(--warning, #f59e0b)' : 'var(--text-secondary)',
              background: showAdoptMenu ? 'var(--bg-tertiary)' : 'transparent',
            }}
          >
            <Download className="w-3.5 h-3.5" />
            {hiddenSessions.length > 0 && (
              <span
                className="text-[9px] font-bold rounded-full w-4 h-4 flex items-center justify-center"
                style={{ background: '#f59e0b', color: '#000' }}
              >
                {hiddenSessions.length}
              </span>
            )}
          </button>

          {showAdoptMenu && createPortal(
            <div
              ref={adoptDropdownRef}
              className="fixed z-[9999] max-h-[60dvh] overflow-y-auto rounded-lg border py-1 shadow-lg"
              style={{
                background: 'var(--bg-primary)',
                borderColor: 'var(--border)',
                top: (adoptAnchor?.bottom ?? 0) + 4,
                width: adoptWidth,
                left: Math.max(8, adoptRight - adoptWidth),
              }}
            >
              {/* Hidden sessions (tabs the user hid but processes still running) */}
              {hiddenSessions.length > 0 && (
                <>
                  <div className="flex items-center justify-between px-3 py-1.5">
                    <span
                      className="text-[10px] font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Hidden
                    </span>
                    {hiddenSessions.length > 1 && (
                      <button
                        onClick={unhideAll}
                        className="text-[10px] font-medium px-1.5 py-0.5 rounded hover:opacity-80 transition-opacity"
                        style={{ color: 'var(--accent)', background: 'var(--bg-tertiary)' }}
                      >
                        Restore All
                      </button>
                    )}
                  </div>
                  {hiddenSessions.map((s) => {
                    const isTerminal = s.task === 'Terminal';
                    const cliLabel=sessionAgent(s).label;
                    const typeLabel = isTerminal ? 'Terminal' : `${cliLabel} Session`;
                    const typeColor = isTerminal?'#f59e0b':sessionAgent(s).presentation.color;
                    return (
                      <button
                        key={s.id}
                        onClick={() => unhideSession(s.id)}
                        className="w-full text-left px-3 py-2 text-xs hover:bg-[var(--bg-tertiary)] transition-colors"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <div className="flex items-center gap-1.5">
                          <span
                            className="text-[9px] font-semibold px-1.5 py-0.5 rounded"
                            style={{ background: `${typeColor}20`, color: typeColor }}
                          >
                            {typeLabel}
                          </span>
                          <span className="truncate">{s.task === 'Terminal' ? 'Interactive shell' : s.task?.slice(0, 50)}</span>
                        </div>
                        <div className="truncate mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                          {s.status} · {s.created_at ? new Date(s.created_at + (s.created_at.endsWith('Z') ? '' : 'Z')).toLocaleString() : 'unknown'}
                        </div>
                      </button>
                    );
                  })}
                </>
              )}

              {/* Divider between sections */}
              {hiddenSessions.length > 0 && discoverableSessions.length > 0 && (
                <div className="mx-3 my-1" style={{ height: 1, background: 'var(--border)' }} />
              )}

              {/* External sessions (tmux sessions not tracked by AgentManager) */}
              <div
                className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                External
              </div>
              {discoverableSessions.length === 0 ? (
                <div
                  className="px-3 py-2 text-xs"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  No external sessions found
                </div>
              ) : (
                discoverableSessions.map((s) => {
                  const isTerminal = !s.task || s.task === 'Terminal';
                  const descriptor=project?.agent_catalog?.find(agent=>agent.id===s.cliType)??sessionAgent({cli_type:s.cliType});
                  const cliLabel=descriptor.label;
                  const typeLabel = isTerminal ? 'Terminal' : `${cliLabel ? cliLabel + ' ' : ''}Session`;
                  const typeColor=isTerminal?'#f59e0b':descriptor.presentation.color;
                  return (
                    <button
                      key={s.socketPath}
                      onClick={() => handleAdoptSession(s.socketPath)}
                      className="w-full text-left px-3 py-2 text-xs hover:bg-[var(--bg-tertiary)] transition-colors"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          className="text-[9px] font-semibold px-1.5 py-0.5 rounded"
                          style={{ background: `${typeColor}20`, color: typeColor }}
                        >
                          {typeLabel}
                        </span>
                        <span className="truncate">{s.task?.slice(0, 60) || 'Session'}</span>
                      </div>
                      <div className="truncate mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                        {s.startedAt ? new Date(s.startedAt + (String(s.startedAt).endsWith('Z') ? '' : 'Z')).toLocaleString() : 'unknown time'}
                      </div>
                    </button>
                  );
                })
              )}

              {/* Ended / recent sessions — reopen to restore the last screen + resume */}
              {endedSessions.length > 0 && (
                <>
                  <div className="mx-3 my-1" style={{ height: 1, background: 'var(--border)' }} />
                  <div
                    className="flex items-center justify-between gap-3 px-3 py-1.5"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <span className="text-[10px] font-semibold uppercase tracking-wider">Ended / Recent</span>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        setBulkDeleteEndedError(null);
                        setConfirmBulkDeleteEnded(true);
                        setShowAdoptMenu(false);
                      }}
                      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:bg-red-500/10"
                      style={{ color: 'var(--error)' }}
                      title="Delete all ended session records for this project"
                    >
                      <Trash2 className="h-3 w-3" />
                      Delete all
                    </button>
                  </div>
                  {endedSessions.map((s) => {
                    const isTerminal = s.task === 'Terminal';
                    const cliLabel=sessionAgent(s).label;
                    const typeLabel = isTerminal ? 'Terminal' : `${cliLabel} Session`;
                    const typeColor = isTerminal?'#f59e0b':sessionAgent(s).presentation.color;
                    const when = s.completed_at || s.created_at;
                    return (
                      <div key={s.id} className="flex items-center group/ended hover:bg-[var(--bg-tertiary)] transition-colors">
                        <button
                          onClick={() => unhideSession(s.id)}
                          className="flex-1 min-w-0 text-left px-3 py-2 text-xs"
                          style={{ color: 'var(--text-primary)' }}
                          title="Reopen — restore the last screen and resume"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className="text-[9px] font-semibold px-1.5 py-0.5 rounded"
                              style={{ background: `${typeColor}20`, color: typeColor }}
                            >
                              {typeLabel}
                            </span>
                            <span className="truncate">{isTerminal ? 'Interactive shell' : (s.task?.slice(0, 50) || 'Session')}</span>
                          </div>
                          <div className="truncate mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                            {s.status} · {when ? new Date(when + (when.endsWith('Z') ? '' : 'Z')).toLocaleString() : 'unknown'}
                          </div>
                        </button>
                        <button
                          onClick={() => deleteEndedSession(s.id)}
                          className="px-2 self-stretch opacity-0 group-hover/ended:opacity-70 hover:!opacity-100 transition-opacity"
                          style={{ color: 'var(--error)' }}
                          title="Delete from history"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </>
              )}
            </div>,
            document.body
          )}
        </div>

      </div>
      {activeMode === 'terminal' && <div ref={setSessionControlsHost} className="session-pane-controls-slot" />}
    </div>
  );

  const sessionNavigation = (
    <aside id={`project-session-sidebar-${projectId}`} className="workspace-session-sidebar" aria-label="会话列表" hidden={!sessionSidebarOpen}>
      {(!nestedSessionNavigation || showSessionSearch) && <form className="workspace-session-search" onSubmit={event => {
        event.preventDefault();
        const match = visibleWorkspaceTabs[0];
        if (match) selectWorkspaceTab(match.tab.id);
      }}>
        <input
          type="search"
          autoFocus={nestedSessionNavigation}
          aria-label="搜索会话"
          placeholder="搜索会话"
          value={sessionSearch}
          onChange={event => setSessionSearch(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            setSessionSearch('');
            if (nestedSessionNavigation) {
              setShowSessionSearch(false);
              sessionSearchToggle.current?.focus();
            }
          }}
        />
      </form>}
      {scheduledToggleError && <p role="alert" className="px-2 py-1 text-xs text-[var(--error)]">{scheduledToggleError}</p>}
      <nav ref={sessionTabList} aria-label="会话标签" className="workspace-session-list">
        {visibleWorkspaceTabs.map(({ tab: inst, index, sortAt, depth, hasChildren }) => {
          const nativeRow = nativeRows.get(inst.id);
          const expanded = !collapsedSessionBranches.has(inst.id);
          const label = inst.customLabel?.trim() || inst.label;
          const toggleLabel = `${expanded ? '收起' : '展开'} ${label} 的子会话`;
          const toggleBranch = () => setCollapsedSessionBranches(previous => {
            const next = new Set(previous);
            if (!next.delete(inst.id)) next.add(inst.id);
            return next;
          });
          if (nativeRow) {
            const {child, root} = nativeRow;
            const status = NATIVE_CHILD_STATUS[child.status];
            const signal = sessionSignal(child.status === 'interrupted' ? 'cancelled' : child.status === 'unknown' ? 'pending' : child.status,
              child.status === 'idle' ? {processState: 'idle', promptType: null, isPermission: false} : null);
            return <div key={inst.id} className="workspace-tab workspace-tab-native-child" data-native-child-id={child.id}
              data-parent-session-id={navigationParent(inst.id) ?? undefined} style={{marginInlineStart: Math.min(depth, 4) * 12}}>
              {hasChildren && !sessionFilter ? <button type="button" className="workspace-session-disclosure"
                aria-expanded={expanded} aria-label={toggleLabel} onClick={toggleBranch}><ChevronRight size={13} aria-hidden="true" /></button>
                : <span className="workspace-tab-parent-link" aria-hidden="true"><CornerDownRight size={12} /></span>}
              <span className="workspace-tab-signal"><SessionSignalDot signal={signal && {...signal, title: status}} /></span>
              <button type="button" className="workspace-tab-button" aria-description={status} onClick={() => selectWorkspaceTab(inst.id)}
                title={`${label} · ${status}`}>
                <AgentIcon session={root} className="workspace-tab-icon w-3 h-3 shrink-0" />
                <span className="truncate">{label}</span>
                <span className="workspace-tab-native-status" aria-hidden="true">{status}</span>
              </button>
            </div>;
          }
          const activityAt = workspaceActivity[index];
          const isHarness = inst.id === HARNESS_TAB.id;
          const isActive = (!nestedSessionNavigation || active) && inst.id === activeWorkspaceTab;
          const schedule = isHarness ? undefined : scheduleForSession(inst.id, label);
          const parentLabel = depth ? '由上级标签页创建' : '由其他标签页创建，上级当前未打开';
          const session = sessionLookup.get(inst.id) || allSessionLookup.get(inst.id);
          const account = session?.agent_account_label;
          // Status signal light — a leaf component subscribes to just this
          // session's live state, so a state tick doesn't re-render the view.
          const resumeState = sessionResume.states[inst.id];
          const resuming = resumeState?.action === 'resume' && (resumeState.phase === 'starting' || resumeState.phase === 'connecting');
          const tabKind = session ? sessionTabKind(session) : 'session';
          const isTerminal = tabKind === 'terminal';
          const iconClass = 'workspace-tab-icon w-3 h-3 shrink-0';
          const tabIcon = isHarness ? <Globe className={iconClass} aria-hidden="true" />
            : isTerminal ? <TerminalSquare className={iconClass} style={{ color: '#f59e0b' }} />
            : session ? <AgentIcon session={session} className={iconClass} /> : <span className={iconClass} aria-hidden="true" />;
          return (
            <div
              key={inst.id}
              draggable={sortAt === null && editingTabId !== inst.id}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', inst.id);
                setDraggingTabId(inst.id);
              }}
              onDragEnd={() => {
                setDraggingTabId(null);
                setTabDropTargetId(null);
              }}
              className="workspace-tab group"
              data-session-id={isHarness ? undefined : inst.id}
              data-active={isActive}
              data-parent-session-id={session?.parent_session_id || undefined}
              onDragOver={(event) => {
                if (sortAt !== null || !draggingTabId || draggingTabId === inst.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setTabDropTargetId(inst.id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                reorderTabs(inst.id);
                setDraggingTabId(null);
                setTabDropTargetId(null);
              }}
              style={{
                background: isActive ? 'var(--bg-tertiary)' : 'transparent',
                marginInlineStart: depth ? Math.min(depth, 4) * 12 : undefined,
                outline: tabDropTargetId === inst.id ? '1px solid var(--accent)' : '1px solid transparent',
              }}
            >
              {hasChildren && !sessionFilter ? (
                <button
                  type="button"
                  className="workspace-session-disclosure"
                  aria-expanded={expanded}
                  aria-label={toggleLabel}
                  title={session?.parent_session_id ? `${toggleLabel} · ${parentLabel}` : toggleLabel}
                  onClick={toggleBranch}
                ><ChevronRight size={13} aria-hidden="true" /></button>
              ) : (session?.parent_session_id || !nestedSessionNavigation && showTreeMarkers) && <span
                className="workspace-tab-parent-link"
                title={session?.parent_session_id ? parentLabel : undefined}
                aria-hidden="true"
              >{session?.parent_session_id && <CornerDownRight size={12} />}</span>}
              {session && (
                <span className="workspace-tab-signal">
                  <LiveSessionSignalDot session={session} active={isActive} resuming={resuming} />
                  {!!notificationUnread?.[inst.id]&&<span className="notification-tab-count" aria-label={`${notificationUnread[inst.id]} 条未读通知`}>{notificationUnread[inst.id]}</span>}
                </span>
              )}
              {editingTabId === inst.id ? (
                <div className="workspace-tab-button">
                  {tabIcon}
                  <input
                    ref={renameInputRef}
                    aria-label="标签名称"
                    autoFocus
                    value={editingTabValue}
                    onChange={(e) => setEditingTabValue(e.target.value)}
                    onFocus={(e) => e.target.select()}
                    onBlur={() => {
                      // Terminals steal focus on session updates — grab it back if we're
                      // still editing. Real exits go through Enter / Esc / outside-mousedown.
                      requestAnimationFrame(() => renameInputRef.current?.focus());
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); commitTabRename(inst.id); }
                      else if (e.key === 'Escape') { e.preventDefault(); cancelTabRename(); }
                    }}
                    className="bg-transparent outline-none border-b text-xs font-medium w-[110px]"
                    style={{ color: 'var(--text-primary)', borderColor: 'var(--accent)' }}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  aria-current={isActive ? true : undefined}
                  aria-description={account ? `账号：${account}` : undefined}
                  onClick={(e) => {
                    if (e.detail > 1) return; // 2nd click of a double-click → that's a rename
                    selectWorkspaceTab(inst.id);
                  }}
                  onDoubleClick={() => beginTabRename(inst)}
                  onKeyDown={(event) => {
                    if (event.key !== 'F2') return;
                    event.preventDefault();
                    beginTabRename(inst);
                  }}
                  className="workspace-tab-button"
                  style={{ color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                  title={isHarness ? `${label} · 双击或按 F2 重命名` : '双击重命名'}
                >
                  {tabIcon}
                  {isHarness ? <span className="truncate">{label}</span>
                    : <SessionTabLabel session={session} label={label} detail={`${isTerminal ? 'Terminal' : 'Session'} · ${sessionAgent(session || {}).label}`} activityAt={activityAt} />}
                  {!isHarness && <SessionTabBadges account={account} activityAt={nestedSessionNavigation && !schedule ? activityAt : null} />}
                </button>
              )}
              {schedule && editingTabId !== inst.id && <SessionScheduleButton {...schedule} />}
              {!isHarness&&session?.can_manage_access&&<button type="button" onClick={()=>setSharingTab({id:inst.id,label})} className="workspace-tab-close" aria-label={`授权 ${label}`} title="标签页授权"><Users className="w-3 h-3" /></button>}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (isHarness) {
                    setHarnessOpen(false);
                    setLastSessionMode('terminal');
                    if (activeMode === 'harness') setActiveMode('terminal');
                    return;
                  }
                  if(session?.my_access_level==='read'){removeTerminalTabFromState(inst.id);return;}
                  setCloseConfirm({ id: inst.id, label, type: tabKind });
                  void queryClient.invalidateQueries({ queryKey: scheduledTasksKey });
                }}
                className="workspace-tab-close"
                style={{ color: 'var(--text-secondary)' }}
                aria-label={session?.my_access_level==='read'?`从我的视图移除 ${label}`:`关闭 ${label}`}
                title={session?.my_access_level==='read'?'从我的视图移除':'Close session'}
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
        {sessionFilter && visibleWorkspaceTabs.length === 0 && <p className="workspace-session-empty" role="status">没有匹配的会话</p>}
        {nestedSessionNavigation && workspaceTabs.length === 0 && <p className="workspace-session-empty">
          {projHydrated && projectHistoryLoaded ? '暂无会话' : '正在恢复会话…'}
        </p>}
      </nav>
      {nestedSessionNavigation && (workspaceTabs.length > SESSION_PREVIEW_LIMIT || showSessionSearch) && (
        <div className="workspace-session-navigation-actions">
          {!sessionFilter && remainingSessions > 0 && (
            <button type="button" className="workspace-session-more" aria-expanded={showAllSessions} onClick={() => setShowAllSessions(open => !open)}>
              {showAllSessions ? '收起其余会话' : `展开其余 ${remainingSessions} 个会话`}
            </button>
          )}
          <button
            ref={sessionSearchToggle}
            type="button"
            className="workspace-subtab-action workspace-session-search-toggle"
            aria-label={showSessionSearch ? '关闭会话搜索' : '搜索会话'}
            aria-expanded={showSessionSearch}
            title={showSessionSearch ? '关闭会话搜索' : '搜索会话'}
            onClick={() => {
              setShowSessionSearch(open => !open);
              setSessionSearch('');
            }}
          >
            <Search size={13} aria-hidden="true" />
          </button>
        </div>
      )}
    </aside>
  );

  return (
    <div className="workspace-project h-full flex flex-col">
      {selectedChild && <Dialog title={selectedChild.child.name} onClose={() => setSelectedNativeChild(null)} size="lg">
        <div className="workspace-native-child-details">
          <p>{[NATIVE_CHILD_STATUS[selectedChild.child.status], selectedChild.child.role, selectedChild.child.model]
            .filter(Boolean).join(' · ')}</p>
          {childReplies.isPending ? <p role="status">正在读取子 Agent 回复…</p>
            : childReplies.isError ? <p role="alert">暂时无法读取子 Agent 回复。 <button type="button" onClick={() => void childReplies.refetch()}>重试</button></p>
            : childReplies.data.replies.length ? childReplies.data.replies.map((text, index) => <p key={index}>{text}</p>)
            : <p>暂无已记录的回复。</p>}
        </div>
      </Dialog>}
      {toolbarHost === undefined ? projectToolbar : toolbarHost && createPortal(projectToolbar, toolbarHost)}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <div className="workspace-project-body flex flex-1 min-h-0 min-w-0"
          data-file-view={showFileWorkspace ? (showMobileFileEditor ? 'editor' : 'tree') : undefined}>
          {sessionNavigationHost === undefined ? sessionNavigation : sessionNavigationHost && sessionSidebarOpen && createPortal(sessionNavigation, sessionNavigationHost)}
          <aside aria-label="项目文件树" className="workspace-file-tree" hidden={!showFileWorkspace}>
            <div ref={setFileTreeHost} className="workspace-file-tree-host"/>
          </aside>

          <div className="workspace-project-content flex-1 min-w-0 min-h-0 flex flex-col">
            <div ref={setFileTabsHost} className="workspace-file-tabs-host" aria-label="打开的文件标签" hidden={!showFileWorkspace} />

        {/* Panel content */}
        <div className="flex-1 min-h-0 relative">
          {/* Terminal mode */}
          <div className="h-full absolute inset-0" style={{visibility:activeMode==='terminal'?'visible':'hidden',pointerEvents:activeMode==='terminal'?'auto':'none'}}>
              {terminalInstances.length === 0 && <div role="status" className="flex h-full items-center justify-center text-xs" style={{ color: 'var(--text-secondary)' }}>
                {projHydrated && projectHistoryLoaded ? '暂无打开的会话，点击项目行右侧的「＋」新建。' : '正在恢复会话…'}
              </div>}

              {/* Terminal instances stay mounted so tab switches preserve terminal state. */}
              <div className="h-full absolute inset-0" style={{ pointerEvents: 'none' }}>
                {mountedTerminalInstances.map((term) => {
                  const isSingleActive = activeMode==='terminal' && activeTerminalId === term.id;
                  const termVisible = isSingleActive && active;

                  if (termVisible) mountedTerminals.current.add(term.id);
                  const shouldMount = mountedTerminals.current.has(term.id);

                  const endedSession = allSessionLookup.get(term.id);
                  const resumeState = sessionResume.states[term.id];
                  const resuming = resumeState?.phase === 'starting' || resumeState?.phase === 'connecting';
                  const isEnded = !!endedSession && isSessionEnded(endedSession.status);
                  const canResume=isEnded&&endedSession?.my_access_level!=='read'&&agentSupports(endedSession!,'resume')&&!!agentNativeId(endedSession!);

                  const renderTerminal = (rawVisible: boolean, chatSuspended: boolean, markReady: () => void) => (
                    (isEnded || resumeState?.phase === 'starting') ? (
                        <div className="relative h-full w-full">
                          <HistoryViewer
                            sessionId={term.id}
                            ended
                            stopReason={endedSession?.stop_reason}
                            onResume={canResume || resuming ? () => { void sessionResume.resume(term.id); } : undefined}
                            resuming={resuming}
                            resumeFailed={resumeState?.phase === 'error'}
                            onClose={endedSession?.my_access_level==='read'?undefined:() => closeEndedSession(term.id)}
                          />
                        </div>
                      ) : (
                        <Terminal
                          key={terminalConnectionVersions[term.id] ?? 0}
                          sessionId={term.id}
                          visible={rawVisible}
                          suspended={terminalsSuspended || !warmTerminalIds.has(term.id) || chatSuspended}
                          passiveResize={endedSession?.my_access_level==='read'}
                          hideCursor={projectSessions.find((session) => session.id === term.id)?.task !== 'Terminal' && projectSessions.some((session) => session.id === term.id)}
                          cliType={sessionLookup.get(term.id)?.cli_type as string | undefined}
                          agent={sessionLookup.get(term.id)?.agent}
                          onExit={() => {
                            sessionResume.terminalExited(term.id);
                            // The terminal socket reports its exit immediately, while the
                            // cached session query otherwise still renders the dead xterm.
                            // Refresh both sources so an ended native conversation switches
                            // to HistoryViewer and exposes its in-place Resume action.
                            void queryClient.invalidateQueries({ queryKey: ['sessions'] });
                            void queryClient.invalidateQueries({ queryKey: ['project-sessions', projectId] });
                          }}
                          onReady={(id) => { sessionResume.terminalReady(id); markReady(); }}
                          onConnectionError={(id, message) => {
                            sessionResume.terminalFailed(id, message);
                            void queryClient.invalidateQueries({ queryKey: ['sessions'] });
                            void queryClient.invalidateQueries({ queryKey: ['project-sessions', projectId] });
                          }}
                          onReconnect={resuming ? undefined : () => reconnectTerminal(term.id)}
                        />
                      )
                  );

                  return (
                    <div
                      key={term.id}
                      className="h-full absolute inset-0"
                      style={{
                        visibility: isSingleActive ? 'visible' : 'hidden',
                        pointerEvents: isSingleActive ? 'auto' : 'none',
                        zIndex: isSingleActive ? 1 : 0,
                      }}
                    >
                      {shouldMount && (endedSession ? <SessionWorkspacePane
                        session={endedSession} userId={currentUserId} active={termVisible}
                        focusTarget={conversationTarget?.sessionId===term.id?conversationTarget.focus:null}
                        controlsHost={sessionControlsHost}
                        projectPath={projectPath} onOpenFile={handleOpenInExplorer}
                        renderTerminal={renderTerminal} resuming={resuming} resumeFailed={resumeState?.phase==='error'}
                        onResume={canResume || resuming ? () => { void sessionResume.resume(term.id); } : undefined}
                        onNewConversation={endedSession.my_access_level!=='read'&&agentSupports(endedSession,'newConversation')&&agentNativeId(endedSession)?async(preference,expectedNativeId,environmentId)=>{const nativeId=await sessionResume.newConversation(term.id,preference,expectedNativeId,environmentId);setTerminalConnectionVersions(current=>({...current,[term.id]:(current[term.id]??0)+1}));return nativeId;}:undefined}
                        onReload={endedSession.my_access_level!=='read'&&agentSupports(endedSession,'newConversation')&&agentNativeId(endedSession)?async()=>{await sessionResume.reload(term.id);setTerminalConnectionVersions(current=>({...current,[term.id]:(current[term.id]??0)+1}));}:undefined}
                        onClose={isEnded&&endedSession.my_access_level!=='read' ? () => closeEndedSession(term.id) : undefined}
                      /> : <RestoreSessionRecord sessionId={term.id} projectId={projectId} onRestore={restoreRecord}/>)}
                      {shouldMount && resumeState && <SessionResumeFeedback state={resumeState} onDismiss={() => sessionResume.forget(term.id)} />}
                    </div>
                  );
                })}
              </div>
          </div>

          {harnessOpen && <div className="absolute inset-0" hidden={activeMode !== 'harness'}>
            {harnessUrl && project
              ? <DeepSeekHarnessFrame key={harnessUrl + project.path} url={harnessUrl} path={project.path} model={configuredHarnessModel} />
              : <p role="status" className="p-3 text-sm">DeepSeek Harness 接入或项目访问当前不可用。</p>}
          </div>}

          {/* Explorer instances retain edits while their trees/tabs are docked. */}
          {projectPath && mountedExplorerInstances.map((expl) => (
            <div
              key={expl.id}
              className="h-full absolute inset-0"
              style={{
                display: activeMode === 'explorer' && activeExplorerId === expl.id ? 'block' : 'none',
              }}
            >
              <FileExplorer
                rootPath={projectPath}
                projectId={projectId}
                readOnly={project?.tool_access?.access_level==='read'}
                instanceId={expl.id}
                active={active && activeExplorerId === expl.id && showFileWorkspace}
                workspace={{
                  treeHost:activeExplorerId===expl.id?fileTreeHost:null,
                  tabsHost:fileTabsHost,
                  editorActive:active && showFileWorkspace && activeExplorerId===expl.id,
                  onActivate: () => {
                    setActiveExplorerId(expl.id);
                    setActiveMode('explorer');
                    setShowMobileFileEditor(true);
                  },
                  onEmpty: () => setShowMobileFileEditor(false),
                }}
                refreshFileRequest={gitSavedFile}
                openFileRequest={expl.id === activeExplorerId ? openInExplorerRequest : null}
                onFileSaved={handleExplorerFileSaved}
                uploadRequest={explorerUploadRequest?.explorerId === expl.id ? explorerUploadRequest : null}
              />
            </div>
          ))}

          {!projectPath && (activeMode === 'explorer' || activeMode === 'git' || activeMode === 'history') &&
            <div role="status" className="absolute inset-0 grid place-items-center text-xs">正在加载项目资料…</div>}
          {/* Events panel */}
          {/* Git panel */}
          <div
            className="h-full absolute inset-0"
            style={{ display: activeMode === 'git' ? 'block' : 'none' }}
          >
            {projectPath && <GitPanel projectPath={projectPath} isVisible={active && activeMode === 'git'} onFileSaved={handleGitFileSaved} onOpenInExplorer={handleOpenInExplorer} />}
          </div>

          {/* Session history panel */}
          <div
            className="h-full absolute inset-0"
            style={{ display: activeMode === 'history' ? 'block' : 'none' }}
          >
            {projectPath && activeMode === 'history' && (
              <SessionHistoryPanel
                projectId={projectId} projectPath={projectPath}
                openTabIds={new Set(terminalInstances.map((t) => t.id))}
                displayNames={sessionDisplayNames}
                onOpen={handleOpenProjectSession}
              />
            )}
          </div>

          {/* Project skills panel */}
          <div
            className="h-full absolute inset-0"
            style={{ display: activeMode === 'skills' ? 'block' : 'none' }}
          >
            {activeMode === 'skills' && (
              <ProjectSkillsPanel projectId={projectId} projectName={project?.name} currentUserId={currentUserId} />
            )}
          </div>

          <div
            className="h-full absolute inset-0"
            style={{ display: activeMode === 'scheduled' ? 'block' : 'none' }}
          >
            {activeMode === 'scheduled' && <ScheduledTasksPanel projectId={projectId} sessionTabs={terminalInstances} />}
          </div>
        </div>
          </div>
        </div>
      </div>

      {active && showTabSwitcher && <SessionTabSwitcher
        tabs={sortedWorkspaceTabs.map(({ tab }) => {
          const label = tab.customLabel?.trim() || tab.label;
          return {
            id: tab.id,
            label,
            schedule: scheduleForSession(tab.id, label),
            account: allSessionLookup.get(tab.id)?.agent_account_label,
          };
        })}
        scheduleError={scheduledToggleError}
        activeId={activeWorkspaceTab}
        onSelect={id => {
          setShowTabSwitcher(false);
          selectWorkspaceTab(id);
        }}
        onClose={() => setShowTabSwitcher(false)}
      />}

      {sharingLinkTab && <TabShareDialog key={sharingLinkTab.id} sessionId={sharingLinkTab.id}
        label={sharingLinkTab.label} onClose={() => setSharingLinkTab(null)} />}
      {sharingTab&&<TabAccessDialog sessionId={sharingTab.id} label={sharingTab.label} onClose={()=>setSharingTab(null)}/>}
      {sharingProject&&project&&<ProjectAccessDialog projectId={projectId} name={project.name} ownerId={project.owner_id??null} onClose={()=>setSharingProject(false)}/>}
      {/* Close tab confirmation modal */}
      {closeConfirm && (
        <CloseTabModal
          label={closeConfirm.label}
          type={closeConfirm.type}
          scheduledTasksEnabled={closeConfirm.blockedBySchedule || scheduledTasksBySession.get(closeConfirm.id)?.some(task => task.enabled)}
          onOpenScheduledTasks={() => {
            setCloseConfirm(null);
            setActiveMode('scheduled');
          }}
          onStop={()=>closeTerminal(closeConfirm.id)}
          onDelete={allSessionLookup.get(closeConfirm.id)?.my_access_level==='read'||allSessionLookup.get(closeConfirm.id)?.my_access_level==='write'?undefined:()=>closeTerminal(closeConfirm.id,true)}
          onCancel={() => setCloseConfirm(null)}
        />
      )}

      {confirmBulkDeleteEnded && (
        <ConfirmModal
          title="Delete all ended sessions?"
          message="This permanently deletes all completed, cancelled, and failed session records owned by your account in this project. Running sessions are not affected. Saved screens and the associated Agent conversation files are also permanently deleted."
          confirmLabel={bulkDeletingEnded ? 'Deleting…' : 'Delete all'}
          onConfirm={() => { void deleteAllEndedSessions(); }}
          onCancel={() => {
            if (bulkDeletingEnded) return;
            setConfirmBulkDeleteEnded(false);
            setBulkDeleteEndedError(null);
          }}
        >
          {bulkDeleteEndedError && (
            <p className="mt-3 rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {bulkDeleteEndedError}
            </p>
          )}
        </ConfirmModal>
      )}
    </div>
  );
}

import {useTouchPhone} from '../lib/phone-workspace';
import { ReadingToolButton } from './ReadingToolButton';
import { useWorkspaceState } from '../lib/workspace-state';
import { queueProjectAgentDeletion, readNavigation, useWorkspaceSessionList } from '../lib/workspace-session-list';
import {AgentIcon} from './AgentIcon';
import type {AgentMove} from './MoveAgentsDialog';
import {sessionAgent,agentNativeId,agentSupports} from '../lib/agents';
import { lazy, Suspense, useState, useEffect, useCallback, useRef, useMemo, memo } from 'react';
import { createPortal } from 'react-dom';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { X, TerminalSquare, Globe, Loader2, ChevronDown, CornerDownRight, ChevronRight, Link2, Users } from 'lucide-react';
import type { FileUploadRequest } from '../lib/file-upload';
import { SessionWorkspacePane } from './SessionWorkspacePane';
import {SharedHistoryPane} from './SharedHistory';
import { SessionTabSwitcher } from './SessionTabSwitcher';
import type { FileRefreshRequest } from './FileExplorer';
import { DeepSeekHarnessFrame } from './DeepSeekHarnessFrame';
import type { HarnessModelSelection } from '../lib/deepseek-harness';
import { api, type NativeAgentChild, type Session } from '../lib/api';
import { Dialog } from './Dialog';
import {TabAccessDialog} from './TabAccessDialog';
import {TabShareDialog} from './TabShareDialog';
import { SessionHistoryPanel } from './SessionHistoryPanel';
import { SessionResumeFeedback } from './SessionResumeFeedback';
import { useSessionResume } from '../lib/use-session-resume';
import { isSessionEnded, sessionSignal } from '../lib/session-signal-model';
import { mergeSessionSnapshots } from '../lib/session-runtime-cache';
import { LiveSessionSignalDot, SessionSignalDot } from '../lib/session-signal';
import { SessionScheduleButton, SessionTabTitle } from '../lib/session-activity';
import { useSessionSchedules } from '../lib/use-session-schedules';
import { sessionActivityMs } from '../lib/session-activity-model';
import { sessionTabTree } from '../lib/session-tab-tree';
import { useStreamStore } from '../lib/websocket';
import { promoteWarmTerminal, TERMINAL_COLD_DELAY_MS } from '../lib/warm-terminal-pool';
import {
  isLiveSessionStatus, reconcileHydratedTerminalInstances, uniqueTabName, nextDefaultTabName, automaticSessionTabName, applySessionTabTasks,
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
  /** Workspace navigation request, cleared when handled */
  focusSessionId?: string | null;
  onFocusSessionHandled?: () => void;
  configuredHarnessUrl?: string;
  configuredHarnessModel?: HarnessModelSelection;
  focusHarness?: boolean;
  onFocusHarnessHandled?: () => void;
  conversationTarget?:{sessionId:string;focus:ConversationFocus}|null;
  notificationUnread?:Record<string,number>;
  toolbarHost?: HTMLElement | null;
  sessionSwitcherHost?: HTMLElement | null;
  fileTreeReveal?: number;
  workspaceMode?: 'explorer' | 'git';
  fileToolbarHost?: HTMLElement | null;
  workspaceUpload?: FileUploadRequest;
  onOpenWorkspaceFiles?: (projectId: string) => void;
  onDragAgents?: (move:AgentMove|null)=>void;
  onMoveAgents?: (move:AgentMove)=>void;
  onActiveSessionChange?: (id: string | null) => void;
  onSessionTabsChanged?: (projectId: string, ids: string[]) => void;
  sessionNavigationHost?: HTMLElement | null;
  sessionNavigationExpanded?: boolean;
  navigationFilter?: string;
  matchProject?: boolean;
  navigationOnly?: boolean;
  onActivateProject?: (projectId: string) => void;
}

const Terminal = lazy(() => import('./Terminal').then(module => ({ default: module.Terminal })));
const HistoryViewer = lazy(() => import('./HistoryViewer').then(module => ({ default: module.HistoryViewer })));
const FileExplorer = lazy(() => import('./FileExplorer').then(module => ({ default: module.FileExplorer })));
const GitPanel = lazy(() => import('./GitPanel').then(module => ({ default: module.GitPanel })));

// Defer tool code until requested, then preserve the mounted editors and their drafts.
function useToolOpened(requested: boolean) {
  const [opened, setOpened] = useState(requested);
  if (requested && !opened) setOpened(true);
  return requested || opened;
}

const NATIVE_CHILD_STATUS = {
  running: '运行中', completed: '已完成', failed: '失败', interrupted: '已中断', idle: '空闲', unknown: '状态未知',
} satisfies Record<NativeAgentChild['status'], string>;
function isVisibleNativeChild(child: NativeAgentChild) {
  return child.status === 'running' || child.status === 'idle';
}

const SESSION_PREVIEW_LIMIT = 5;
const SESSION_ORDER_INTERVAL_MS = 60_000;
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

type ActiveMode = SessionMode | 'explorer' | 'events' | 'git' | 'history';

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

// Memoized so unrelated Dashboard re-renders (sessions list updates, signal
// ticks, tab switches of OTHER projects) don't re-render every mounted project
// view. Props from App are referentially stable (strings/bools + useCallback'd
// handlers), so the shallow compare holds.
export const ProjectView = memo(ProjectViewImpl);

function ProjectViewImpl({ currentUserId, projectId, projectPath, active = true, terminalsSuspended = false, focusSessionId, onFocusSessionHandled, configuredHarnessUrl = '', configuredHarnessModel, focusHarness, onFocusHarnessHandled, conversationTarget, notificationUnread, toolbarHost, sessionSwitcherHost, fileTreeReveal, workspaceMode, fileToolbarHost, workspaceUpload, onOpenWorkspaceFiles, onDragAgents, onMoveAgents, onActiveSessionChange, onSessionTabsChanged, sessionNavigationHost, sessionNavigationExpanded, navigationFilter = '', matchProject, navigationOnly, onActivateProject }: ProjectViewProps) {
  const queryClient = useQueryClient();
  const sessionResume = useSessionResume(projectId);
  const [terminalConnectionVersions, setTerminalConnectionVersions] = useState<Record<string, number>>({});

  const { data: projectsData } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.projects.list(),
  });
  const project = projectsData?.projects.find((p) => p.id === projectId);
  const harnessUrl = project && project.tool_access !== null && project.tool_access?.access_level !== 'read' && (project.tool_access?.can_session ?? true)
    ? configuredHarnessUrl : '';

  const [restoredRecords,setRestoredRecords]=useState<Record<string,Session>>({});
  const restoreRecord=useCallback((session:Session)=>setRestoredRecords(current=>({...current,[session.id]:session})),[]);

  // Fetch running sessions for this project
  // No refetchInterval — driven by WebSocket invalidation (websocket.ts).
  const { data: sessionsData, dataUpdatedAt: sessionsUpdatedAt } = useWorkspaceSessionList();
  // Keep the complete project record set available for the project sessions
  // view and for naming/restoring older tabs beyond the global history window.
  const sessionSidebarOpen = !!navigationFilter || (sessionNavigationExpanded ?? true);
  const { data: projectHistoryData, isSuccess: projectHistoryLoaded, isFetched: projectHistorySettled, isError: historyFailed, dataUpdatedAt: projectHistoryUpdatedAt } =
    useWorkspaceSessionList(projectId, { background: true, active: active || sessionNavigationExpanded === true });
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
    () => [...allSessionLookup.values()].filter(s=>s.project_id===projectId&&!s.tab_closed&&
      (isLiveSessionStatus(s.status)||s.private_knowledge_state==='isolated')),
    [allSessionLookup,projectId],
  );

  // Lookup map for session metadata (cli_type, task, etc.) — used in tab rendering
  const sessionLookup = useMemo(
    () => new Map(projectSessions.map((s) => [s.id, s])),
    [projectSessions]
  );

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

  const [savedViewMode, setViewMode] = useState<ActiveMode>(() => {
    const mode = initialized?.activeMode;
    if (mode === 'harness' || mode === 'history' || (!onOpenWorkspaceFiles && (mode === 'explorer' || mode === 'git'))) return mode;
    return 'terminal';
  });
  const activeMode = workspaceMode ?? savedViewMode;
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
  useEffect(() => {
    if (fileTreeReveal !== undefined) setShowMobileFileEditor(false);
  }, [fileTreeReveal]);
  const [fileTreeHost,setFileTreeHost]=useState<HTMLDivElement|null>(null);
  const [fileTabsHost,setFileTabsHost]=useState<HTMLDivElement|null>(null);

  // Terminal instances — restored from persisted state + synced with server sessions
  const [terminalInstances, setTerminalInstances] = useState<TerminalInstance[]>(
    initialized?.terminalInstances ?? []
  );
  useEffect(() => {
    onSessionTabsChanged?.(projectId, terminalInstances.map(tab => tab.id));
  }, [onSessionTabsChanged, projectId, terminalInstances]);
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
  const [sidebarOrder, setSidebarOrder] = useState<string[]>([]);
  const sidebarTabs = useMemo(
    () => orderItemsByKeys(workspaceTabs, sidebarOrder, tab => tab.id),
    [workspaceTabs, sidebarOrder],
  );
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
  const locallyOpenedSessionIds = useRef(new Set<string>());
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(
    initialized?.activeTerminalId ?? null
  );
  useEffect(() => {
    onActiveSessionChange?.(activeMode === 'terminal' ? activeTerminalId : null);
  }, [activeTerminalId, activeMode, onActiveSessionChange]);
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
  const [selectedAgents,setSelectedAgents] = useState<string[]>([]);
  const selectionAnchor = useRef<string|null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [tabDropTargetId, setTabDropTargetId] = useState<string | null>(null);
  const [sharingTab,setSharingTab]=useState<{id:string;label:string}|null>(null);
  const [sharingLinkTab, setSharingLinkTab] = useState<{id:string; label:string} | null>(null);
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
    const next = moveItemByKey(sidebarTabs, draggingTabId, targetId, tab => tab.id);
    setSidebarOrder(next.map(tab => tab.id));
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
  }, [draggingTabId, sidebarTabs]);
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

  const closingTabs = useRef(new Set<string>());
  const [closeError, setCloseError] = useState('');

  // Track sessions the user explicitly closed so the sync effect doesn't re-add them
  const closedSessionIds = useRef(new Set<string>(initialized?.hiddenSessionIds ?? []));

  // Apply names and removals sent by the server to the affected workspace.
  useEffect(() => {
    const handleServerTabState = (event: Event) => {
      const detail = (event as CustomEvent<{
        targetUserId?: string;
        projectId?: string;
        sessionId?: string;
        action?: 'rename' | 'delete' | 'move';
        name?: string;
        automatic?: boolean;
      }>).detail;
      if (detail?.targetUserId !== currentUserId || detail.projectId !== projectId || !detail.sessionId) return;
      if (detail.action === 'move' && detail.name) {
        closedSessionIds.current.delete(detail.sessionId);
        setClosedIdsVersion(version=>version+1);
      }
      if ((detail.action === 'rename' || detail.action === 'move') && detail.name) {
        if (detail.automatic && terminalLabelsRef.current[detail.sessionId]) return;
        terminalLabelsRef.current[detail.sessionId] = detail.name;
        setTerminalInstances((prev) => prev.map((tab) => (
          tab.id === detail.sessionId ? { ...tab, customLabel: detail.name } : tab
        )));
        return;
      }
      if (detail.action === 'delete') {
        setSelectedAgents([]);
        closedSessionIds.current.add(detail.sessionId);
        locallyOpenedSessionIds.current.delete(detail.sessionId);
        delete terminalLabelsRef.current[detail.sessionId];
        setClosedIdsVersion((value) => value + 1);
        setTerminalInstances((prev) => prev.filter((tab) => tab.id !== detail.sessionId));
        setActiveTerminalId((activeId) => activeId === detail.sessionId ? null : activeId);
      }
    };
    window.addEventListener('agentmanager:user-tab-state', handleServerTabState);
    return () => window.removeEventListener('agentmanager:user-tab-state', handleServerTabState);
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
    for (const id of known.keys()) locallyOpenedSessionIds.current.delete(id);
    let prunedHidden = false;
    for (const id of closedSessionIds.current) {
      if (!known.has(id) && !locallyOpenedSessionIds.current.has(id)) {
        closedSessionIds.current.delete(id);
        prunedHidden = true;
      }
    }
    if (prunedHidden) setClosedIdsVersion(value => value + 1);

    setTerminalInstances(previous => {
      const retained = previous.filter(tab => !known.get(tab.id)?.tab_closed && !closedSessionIds.current.has(tab.id)
        && (known.has(tab.id) || locallyOpenedSessionIds.current.has(tab.id)));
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

  const [showTabSwitcher, setShowTabSwitcher] = useState(false);
  // Focus a specific session when requested (e.g. from the admin monitor or a quick-launch command)
  useEffect(() => {
    if (!focusSessionId) return;
    if (focusSessionId === `__workspace_picker:${projectId}`) {
      setShowTabSwitcher(true);
      onFocusSessionHandled?.();
      return;
    }
    if (focusSessionId === `__workspace_history:${projectId}`) {
      setActiveMode('history');
      onFocusSessionHandled?.();
      return;
    }
    if (focusSessionId === '__workspace_terminal') {
      setActiveMode(harnessOpen ? lastSessionMode : 'terminal');
      if (activeTerminalId && lastSessionMode === 'terminal') focusTerminalById(activeTerminalId);
      onFocusSessionHandled?.();
      return;
    }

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
      if (target?.project_id === projectId && !target.tab_closed) {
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
  }, [focusSessionId, onFocusSessionHandled, projectId, projectPath, queryClient, allSessionLookup, terminalInstances, projHydrated, setActiveMode, harnessOpen, lastSessionMode, activeTerminalId]);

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
  const [explorerUpload, setExplorerUpload] = useState<{ explorerId: string; request: FileUploadRequest }>();
  useEffect(() => {
    if (workspaceUpload) setExplorerUpload(current => current?.request === workspaceUpload ? current : { explorerId: activeExplorerId, request: workspaceUpload });
  }, [workspaceUpload, activeExplorerId]);
  // Persist state to localStorage (instant-paint cache + offline fallback).
  useEffect(() => {
    if (navigationOnly || !projHydrated) return;
    persistState(currentUserId, projectId, {
      activeMode: savedViewMode,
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
  }, [navigationOnly, currentUserId, projectId, savedViewMode, lastSessionMode, showAllSessions, collapsedSessionBranches, harnessOpen, harnessTab, explorerInstances, activeExplorerId, terminalInstances, activeTerminalId, syncedActiveTerminalId, closedIdsVersion, projHydrated]);

  // Wait for a successful read before treating the local cache as authoritative
  // or writing it back. Reuse the same snapshot that selected the active project.
  const { data: savedView, isSuccess: savedViewLoaded, isError: savedViewFailed, isFetching: refreshingSavedView } = useWorkspaceState(currentUserId);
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
      for (const id of locallyOpenedSessionIds.current) retainLocal.add(id);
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
    if (navigationOnly || !projHydrated || !projectHistoryLoaded) return;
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
  }, [navigationOnly, projHydrated, projectHistoryLoaded, projectId, terminalInstances, activeTerminalId, closedIdsVersion, explorerInstances]);

  function handleSessionCreated(session: Session) {
    // Creation already returned authoritative metadata. Do not wait for history
    // enrichment before mounting the new session (which may have no messages).
    for (const queryKey of [['sessions'], ['project-sessions', projectId]]) {
      void queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData<{ sessions: Session[] }>(queryKey, current => ({
        sessions: [session, ...(current?.sessions || []).filter(item => item.id !== session.id)],
      }));
    }
    locallyOpenedSessionIds.current.add(session.id);
    setTerminalInstances((prev) => {
      if (prev.some((t) => t.id === session.id)) return prev;
      return [...prev, { id: session.id, label: nextSessionTabLabel(session, prev), customLabel: terminalLabelsRef.current[session.id] }];
    });
    setActiveTerminalId(session.id);
  }


  function unhideSession(id: string, knownSession?: Session) {
    const session = knownSession ?? allSessionLookup.get(id);
    if (!session || session.project_id !== projectId || session.tab_closed || session.record_deletion === 'pending') return;

    closedSessionIds.current.delete(id);
    setClosedIdsVersion(value => value + 1);
    if (!projHydrated || !projectHistoryLoaded) {
      locallyOpenedSessionIds.current.add(id);
      restoreRecord(session);
    }
    setTerminalInstances(previous => previous.some(tab => tab.id === id) ? previous : [
      ...previous, { id, label: nextSessionTabLabel(session, previous), customLabel: terminalLabelsRef.current[id] },
    ]);
    selectWorkspaceTab(id);
  }

  function removeTerminalTabFromState(id: string) {
    closedSessionIds.current.add(id);
    locallyOpenedSessionIds.current.delete(id);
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
    setTerminalInstances(current => current.filter(tab => tab.id !== id));
    setActiveTerminalId(current => current === id ? null : current);
  }

  async function closeTerminal(id: string, label: string, showInSidebar = true) {
    if (closingTabs.current.has(id)) return;
    if (['read', 'write'].includes(allSessionLookup.get(id)?.my_access_level ?? '')) {
      removeTerminalTabFromState(id);
      return;
    }
    closingTabs.current.add(id);
    setCloseError('');
    try {
      await queueProjectAgentDeletion(currentUserId, id);
      removeTerminalTabFromState(id);
    } catch (error) {
      if (!showInSidebar) throw error;
      setCloseError(`${label}：${error instanceof Error ? error.message : '未能提交删除请求，请重试'}`);
    } finally {
      closingTabs.current.delete(id);
      void queryClient.invalidateQueries({queryKey:['sessions']});
      void queryClient.invalidateQueries({queryKey:['project-sessions',projectId]});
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

  const handleGitFileSaved = useCallback((filePath: string) => {
    setGitSavedFile((previous) => ({ path: filePath, revision: (previous?.revision ?? 0) + 1 }));
  }, []);

  const handleExplorerFileSaved = useCallback((filePath: string) => {
    setExplorerSavedFile(filePath);
  }, []);

  // File links open in the shared workspace without replacing its tab strip.
  const [openInExplorerRequest, setOpenInExplorerRequest] = useState<{ path: string; key: number } | null>(null);
  const handleOpenInExplorer = useCallback((filePath: string) => {
    if (onOpenWorkspaceFiles) onOpenWorkspaceFiles(projectId);
    else setActiveMode('explorer');
    setOpenInExplorerRequest({ path: filePath, key: Date.now() });
  }, [setActiveMode, projectId, onOpenWorkspaceFiles]);

  const prevMode = useRef(activeMode);
  useEffect(() => {
    if (activeMode === 'git' && prevMode.current !== 'git' && explorerSavedFile) {
      setExplorerSavedFile(null);
    }
    prevMode.current = activeMode;
  }, [activeMode, explorerSavedFile]);

  const showFileWorkspace = activeMode === 'explorer';
  const mountExplorer = useToolOpened(showFileWorkspace || !!openInExplorerRequest || !!explorerUpload);
  const mountGit = useToolOpened(activeMode === 'git');
  const [sessionControlsHost,setSessionControlsHost]=useState<HTMLDivElement|null>(null);
  const nestedSessionNavigation = sessionNavigationExpanded !== undefined;
  const [sessionSearch, setSessionSearch] = useState('');
  const sessionTabList = useRef<HTMLElement>(null);
  const sessionFilter = navigationFilter || sessionSearch.trim().toLocaleLowerCase();
  const activeWorkspaceTab = activeMode === 'harness' ? HARNESS_TAB.id : activeMode === 'terminal' ? activeTerminalId : null;
  const sidebarActivity = useRef({ workspaceTabs, allSessionLookup, draggingTabId });
  useEffect(() => {
    sidebarActivity.current = { workspaceTabs, allSessionLookup, draggingTabId };
  }, [workspaceTabs, allSessionLookup, draggingTabId]);
  const hasSummaryHistory = projectHistoryData?.view === 'summary';
  useEffect(() => {
    if (!sessionSidebarOpen || !projHydrated || !projectHistorySettled) return;
    const sampleSidebarOrder = () => {
      const { workspaceTabs, allSessionLookup, draggingTabId } = sidebarActivity.current;
      if (draggingTabId) return;
      const liveActivity = useStreamStore.getState().activityAt;
      // Include records that workspace reconciliation may still add to the sidebar.
      // Start from the saved order so equal or unknown timestamps stay stable.
      const activity = new Map<string, number>();
      for (const { id } of workspaceTabs) activity.set(id, -Infinity);
      for (const session of allSessionLookup.values()) {
        if (session.project_id !== projectId) continue;
        activity.set(session.id, sessionActivityMs(session, liveActivity[session.id]) ?? -Infinity);
      }
      const next = [...activity]
        .sort(([, a], [, b]) => a === b ? 0 : b - a)
        .map(([id]) => id);
      setSidebarOrder(current => next.length === current.length && next.every((id, index) => id === current[index])
        ? current : next);
    };
    sampleSidebarOrder();
    const timer = window.setInterval(sampleSidebarOrder, SESSION_ORDER_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [projectId, sessionSidebarOpen, projHydrated, projectHistorySettled, hasSummaryHistory]);
  const [selectedNativeChild, setSelectedNativeChild] = useState<{id: string; rootId: string} | null>(null);
  const previewOnly = nestedSessionNavigation && !showAllSessions && !sessionFilter;
  const previewBranch = useCallback((branch: {tab: {id: string}}[], index: number) =>
    index < SESSION_PREVIEW_LIMIT || branch.some(({ tab }) => (active && tab.id === activeWorkspaceTab) || tab.id === editingTabId),
  [active, activeWorkspaceTab, editingTabId]);
  // Native children belong to an existing branch and never change root order.
  // Search and expansion need all branches. Keep an open reply dialog subscribed.
  const nativeParents = useMemo(() => {
    if (!sessionSidebarOpen || !projectHistorySettled) return [];
    const tabs = previewOnly
      ? sessionTabTree(sidebarTabs.map(tab => ({tab})), id => allSessionLookup.get(id)?.parent_session_id)
          .filter((branch, index) => previewBranch(branch, index) || branch.some(({tab}) => tab.id === selectedNativeChild?.rootId))
          .flatMap(branch => branch.map(({tab}) => tab))
      : sidebarTabs;
    return tabs.flatMap(({id}) => {
      const parent = allSessionLookup.get(id);
      return parent && agentNativeId(parent) && agentSupports(parent, 'nativeChildren') ? [parent] : [];
    });
  }, [sessionSidebarOpen, projectHistorySettled, previewOnly, sidebarTabs, allSessionLookup, previewBranch, selectedNativeChild]);
  const nativeQueries = useQueries({
    queries: nativeParents.map(parent => ({
      queryKey: ['native-agent-children', parent.id, agentNativeId(parent), parent.agent_environment_id],
      queryFn: ({signal}: {signal: AbortSignal}) => navigationFilter
        ? readNavigation(signal, () => api.sessions.nativeChildren(parent.id, signal))
        : api.sessions.nativeChildren(parent.id, signal),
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
  const selectedChild = selectedNativeChild ? nativeRows.get(selectedNativeChild.id) : undefined;
  const childReplies = useQuery({
    queryKey: ['native-agent-children', selectedChild?.root.id, selectedChild && agentNativeId(selectedChild.root),
      selectedChild?.root.agent_environment_id, selectedChild?.child.id],
    queryFn: ({signal}) => api.sessions.nativeChildReplies(selectedChild!.root.id, selectedChild!.child.id, signal),
    enabled: !!selectedChild, retry: false,
  });
  const visibleNativeRows = [...nativeRows].filter(([, {child}]) => isVisibleNativeChild(child));
  const navigationParent = (id: string) => {
    let parentId = nativeRows.get(id)?.parentId;
    while (parentId) {
      const parent = nativeRows.get(parentId);
      if (!parent || isVisibleNativeChild(parent.child)) break;
      parentId = parent.parentId;
    }
    return parentId ?? allSessionLookup.get(id)?.parent_session_id;
  };
  const tabBranches = sessionTabTree([
    ...sidebarTabs.map((tab, index) => ({ tab, index })),
    ...visibleNativeRows.map(([id, {child}]) => ({tab: {id, label: child.name, customLabel: undefined}, index: -1})),
  ], navigationParent);
  const showTreeMarkers = visibleNativeRows.length > 0 || workspaceTabs.some(tab => navigationParent(tab.id));
  const previewBranches = tabBranches.filter(previewBranch);
  const remainingSessions = workspaceTabs.length - previewBranches.reduce((total, branch) => total + branch.filter(({index}) => index >= 0).length, 0);
  const visibleWorkspaceTabs = sessionFilter
    ? tabBranches.flatMap(branch => {
      const matching = new Set(branch.filter(({ tab }) =>
        matchProject || (tab.customLabel?.trim() || tab.label).toLocaleLowerCase().includes(sessionFilter),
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
  const moveRows = onMoveAgents && !navigationFilter ? visibleWorkspaceTabs.flatMap(({tab})=>{
    const session = allSessionLookup.get(tab.id);
    if (!session || session.project_id!==projectId || session.mode==='terminal' ||
        session.created_by_user_id!==currentUserId || !agentSupports(session,'newConversation')) return [];
    return [{id:tab.id,label:tab.customLabel||tab.label,native:agentNativeId(session)}];
  }) : [];
  const movableIds = new Set(moveRows.map(row=>row.id));
  function moveSelection(id:string):AgentMove {
    const ids=selectedAgents.includes(id)?selectedAgents:[id];
    return {source:projectId,items:moveRows.filter(row=>ids.includes(row.id))};
  }
  function selectForMove(id:string,range:boolean) {
    const start=moveRows.findIndex(row=>row.id===selectionAnchor.current);
    const end=moveRows.findIndex(row=>row.id===id);
    if (range && start>=0) {
      setSelectedAgents(moveRows.slice(Math.min(start,end),Math.max(start,end)+1).map(row=>row.id));
    } else {
      selectionAnchor.current=id;
      setSelectedAgents(previous=>previous.includes(id)?previous.filter(key=>key!==id):[...previous,id]);
    }
  }
  const { scheduleForSession, scheduledToggleError } = useSessionSchedules(
    projectId, (active || !!sessionNavigationExpanded) && workspaceTabs.length > 0,
  );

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
    const native = nativeRows.get(id);
    if (native) {
      if (navigationFilter) onActivateProject?.(projectId);
      setSelectedNativeChild({id, rootId: native.root.id});
      return;
    }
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


  const currentTab = workspaceTabs.find(tab => tab.id === activeWorkspaceTab);
  const handset = useTouchPhone();
  const sessionSwitcher = workspaceTabs.length > 0 && <button
        type="button"
        className="workspace-subtab-action workspace-compact-session-switcher"
        aria-label="切换 agent"
        aria-description={currentTab?.customLabel?.trim() || currentTab?.label}
        aria-haspopup="dialog"
        title="切换 agent"
        onClick={() => setShowTabSwitcher(true)}
      >
        {!handset && <span>agent <ChevronDown size={14} aria-hidden="true" /></span>}
        <strong>{currentTab?.customLabel?.trim() || currentTab?.label || '选择 agent'}</strong>
      </button>;
  const projectToolbar = (
    <div className="workspace-project-toolbar">
      {sessionSwitcherHost === undefined && sessionSwitcher}
      {activeMode === 'terminal' && <div ref={setSessionControlsHost} className="session-pane-controls-slot" />}
    </div>
  );

  const searchFailed = !!navigationFilter && (historyFailed || savedViewFailed || nativeQueries.some(query => query.isError));
  const searching = !!navigationFilter && !searchFailed && (!projHydrated || !projectHistorySettled || nativeQueries.some(query => query.isPending));
  const sessionNavigation = (
    <aside id={`project-session-sidebar-${projectId}`} className="workspace-session-sidebar" aria-label="会话列表" hidden={!sessionSidebarOpen}>
      {!nestedSessionNavigation && <form className="workspace-session-search" onSubmit={event => {
        event.preventDefault();
        const match = visibleWorkspaceTabs[0];
        if (match) selectWorkspaceTab(match.tab.id);
      }}>
        <input
          type="search"
          aria-label="搜索 agent"
          placeholder="搜索 agent"
          value={sessionSearch}
          onChange={event => setSessionSearch(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            setSessionSearch('');
          }}
        />
      </form>}
      {scheduledToggleError && <p role="alert" className="px-2 py-1 text-xs text-[var(--error)]">{scheduledToggleError}</p>}
      <nav ref={sessionTabList} aria-label="agent 列表" className="workspace-session-list"
        aria-busy={searching || undefined} data-search-error={searchFailed || undefined}>
        {visibleWorkspaceTabs.map(({ tab: inst, depth, hasChildren }) => {
          const nativeRow = nativeRows.get(inst.id);
          const expanded = !collapsedSessionBranches.has(inst.id);
          const label = inst.customLabel?.trim() || inst.label;
          const searchMatch = navigationFilter ? label.toLocaleLowerCase().includes(navigationFilter) : undefined;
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
              <button type="button" className="workspace-tab-button" data-search-match={searchMatch} aria-description={status} onClick={() => selectWorkspaceTab(inst.id)}
                title={`${label} · ${status}`}>
                <AgentIcon session={root} className="workspace-tab-icon w-3 h-3 shrink-0" />
                <span className="truncate">{label}</span>
                <span className="workspace-tab-native-status" aria-hidden="true">{status}</span>
              </button>
            </div>;
          }
          const isHarness = inst.id === HARNESS_TAB.id;
          const isActive = (!nestedSessionNavigation || active) && inst.id === activeWorkspaceTab;
          const schedule = isHarness ? undefined : scheduleForSession(inst.id, label);
          const parentLabel = depth ? '由上级 agent 创建' : '由其他 agent 创建，上级当前未打开';
          const session = sessionLookup.get(inst.id) || allSessionLookup.get(inst.id);
          const movable = movableIds.has(inst.id);
          const selected = movable && selectedAgents.includes(inst.id);
          const account = session?.agent_account_label;
          const unread = session && notificationUnread?.[inst.id];
          const closeLabel = isHarness ? '关闭' : session?.my_access_level === 'read' || session?.my_access_level === 'write'
            ? '从我的视图移除' : '关闭并永久删除';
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
              draggable={!navigationFilter && editingTabId !== inst.id}
              data-move-selected={selected || undefined}
              onContextMenu={movable && editingTabId!==inst.id ? event=>{
                event.preventDefault();
                onMoveAgents?.(moveSelection(inst.id));
              }:undefined}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', inst.id);
                if (movable) onDragAgents?.(moveSelection(inst.id));
                setDraggingTabId(inst.id);
              }}
              onDragEnd={() => {
                onDragAgents?.(null);
                setDraggingTabId(null);
                setTabDropTargetId(null);
              }}
              className="workspace-tab group"
              data-session-id={isHarness ? undefined : inst.id}
              data-active={isActive}
              data-parent-session-id={session?.parent_session_id || undefined}
              onDragOver={(event) => {
                if (!draggingTabId || draggingTabId === inst.id) return;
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
                </span>
              )}
              {editingTabId === inst.id ? (
                <div className="workspace-tab-button">
                  {tabIcon}
                  <input
                    ref={renameInputRef}
                    aria-label="agent 名称"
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
                  data-search-match={searchMatch}
                  aria-pressed={movable ? selected : undefined}
                  aria-current={isActive ? true : undefined}
                  aria-description={[account && `账号：${account}`, unread && `${unread} 条未读通知`].filter(Boolean).join('，') || undefined}
                  onClick={(e) => {
                    if (e.detail > 1) return; // 2nd click of a double-click → that's a rename
                    if (movable && (e.ctrlKey || e.metaKey || e.shiftKey)) {
                      selectForMove(inst.id,e.shiftKey);
                      return;
                    }
                    setSelectedAgents([]);
                    selectionAnchor.current=inst.id;
                    selectWorkspaceTab(inst.id);
                  }}
                  onDoubleClick={navigationFilter ? undefined : () => beginTabRename(inst)}
                  onKeyDown={(event) => {
                    if (event.key==='Escape') setSelectedAgents([]);
                    if (movable && event.shiftKey && event.key==='F10') {
                      event.preventDefault();
                      onMoveAgents?.(moveSelection(inst.id));
                      return;
                    }
                    if (navigationFilter || event.key !== 'F2') return;
                    event.preventDefault();
                    beginTabRename(inst);
                  }}
                  className="workspace-tab-button"
                  style={{ color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                  title={navigationFilter ? label : isHarness ? `${label} · 双击或按 F2 重命名` : movable ? '双击重命名 · 拖到项目或右键移动 · Ctrl/⌘ 多选 · Shift 连选' : '双击重命名'}
                >
                  {tabIcon}
                  {isHarness ? <span className="truncate">{label}</span>
                    : <SessionTabTitle session={session} label={label} unread={unread} detail={`${isTerminal ? 'Terminal' : 'Session'} · ${sessionAgent(session || {}).label}`} showActivity={nestedSessionNavigation && !schedule} />}
                </button>
              )}
              {schedule && editingTabId !== inst.id && <SessionScheduleButton {...schedule} />}
              {!navigationFilter && !isHarness&&session?.can_manage_access&&<button type="button" onClick={()=>setSharingTab({id:inst.id,label})} className="workspace-tab-close" aria-label={`授权 ${label}`} title="agent 授权"><Users className="w-3 h-3" /></button>}
              {!navigationFilter && <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (isHarness) {
                    setHarnessOpen(false);
                    setLastSessionMode('terminal');
                    if (activeMode === 'harness') setActiveMode('terminal');
                    return;
                  }
                  void closeTerminal(inst.id, label);
                }}
                className="workspace-tab-close"
                style={{ color: 'var(--text-secondary)' }}
                aria-label={`${closeLabel} ${label}`}
                title={closeLabel}
              >
                <X className="w-3 h-3" />
              </button>}
            </div>
          );
        })}
        {closeError && <p role="alert" className="workspace-session-empty text-[var(--error)]">{closeError}</p>}
        {!nestedSessionNavigation && sessionFilter && visibleWorkspaceTabs.length === 0 && <p className="workspace-session-empty" role="status">没有匹配的 agent</p>}
        {nestedSessionNavigation && !sessionFilter && workspaceTabs.length === 0 && <p className="workspace-session-empty">
          {projHydrated && projectHistoryLoaded ? '暂无会话' : '正在恢复会话…'}
        </p>}
      </nav>
      {nestedSessionNavigation && !sessionFilter && remainingSessions > 0 && (
        <button type="button" className="workspace-session-more" aria-expanded={showAllSessions} onClick={() => setShowAllSessions(open => !open)}>
          {showAllSessions ? '收起其余会话' : `展开其余 ${remainingSessions} 个会话`}
        </button>
      )}
    </aside>
  );

  // Searching a collapsed, unvisited project must not mount its tools or persist a new selection.
  const sidebar = sessionNavigationHost === undefined ? sessionNavigation
    : sessionNavigationHost && sessionSidebarOpen && createPortal(sessionNavigation, sessionNavigationHost);
  if (navigationOnly) return sidebar;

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
      {sessionSwitcherHost && createPortal(sessionSwitcher, sessionSwitcherHost)}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <div className="workspace-project-body flex flex-1 min-h-0 min-w-0"
          data-file-view={showFileWorkspace ? (showMobileFileEditor ? 'editor' : 'tree') : undefined}>
          {sidebar}
          <aside aria-label="项目文件树" className="workspace-file-tree" hidden={!showFileWorkspace}>
            <div ref={setFileTreeHost} className="workspace-file-tree-host"/>
          </aside>

          <div className="workspace-project-content flex-1 min-w-0 min-h-0 flex flex-col">
            <div ref={setFileTabsHost} className="workspace-file-tabs-host" aria-label="打开的文件" hidden={!showFileWorkspace} />

        {/* Panel content */}
        <div className="flex-1 min-h-0 relative">
          {active && activeMode === 'history' && (
            <SessionHistoryPanel
              projectId={projectId}
              openTabIds={new Set(terminalInstances.map(tab => tab.id))}
              displayNames={Object.fromEntries(terminalInstances.map(tab => [tab.id, tab.customLabel?.trim() || tab.label]))}
              onOpen={session => unhideSession(session.id, session)}
            />
          )}
          {/* Terminal mode */}
          <div className="h-full absolute inset-0" style={{visibility:activeMode==='terminal'?'visible':'hidden',pointerEvents:activeMode==='terminal'?'auto':'none'}}>
              {terminalInstances.length === 0 && <div role="status" className="flex h-full items-center justify-center text-xs" style={{ color: 'var(--text-secondary)' }}>
                {projHydrated && projectHistoryLoaded ? '暂无打开的 agent，点击项目行右侧的「＋」新建。' : '正在恢复会话…'}
              </div>}

              {/* Terminal instances stay mounted so tab switches preserve terminal state. */}
              <div className="h-full absolute inset-0" style={{ pointerEvents: 'none' }}>
                {mountedTerminalInstances.map((term) => {
                  const isSingleActive = activeMode==='terminal' && activeTerminalId === term.id;
                  const termVisible = isSingleActive && active;

                  if (termVisible) mountedTerminals.current.add(term.id);
                  if (!mountedTerminals.current.has(term.id)) return null;

                  const endedSession = allSessionLookup.get(term.id);
                  const resumeState = sessionResume.states[term.id];
                  const resuming = resumeState?.phase === 'starting' || resumeState?.phase === 'connecting';
                  const isEnded = !!endedSession && isSessionEnded(endedSession.status);
                  const canResume=isEnded&&endedSession?.my_access_level!=='read'&&agentSupports(endedSession!,'resume')&&!!agentNativeId(endedSession!);

                  const renderTerminal = (rawVisible: boolean, chatSuspended: boolean, markReady: () => void) => (
                    <Suspense fallback={<p role="status" className="p-3 text-sm">正在加载终端…</p>}>
                      {(isEnded || resumeState?.phase === 'starting') ? (
                        <div className="relative h-full w-full">
                          <HistoryViewer
                            sessionId={term.id}
                            ended
                            stopReason={endedSession?.stop_reason}
                            onResume={canResume || resuming ? () => { void sessionResume.resume(term.id); } : undefined}
                            resuming={resuming}
                            resumeFailed={resumeState?.phase === 'error'}
                            closeActionLabel={endedSession?.my_access_level === 'write' ? '从我的视图移除' : '关闭并永久删除'}
                            onClose={endedSession?.my_access_level==='read'?undefined:() => closeTerminal(term.id, term.customLabel || term.label, false)}
                          />
                        </div>
                      ) : (
                        <Terminal
                          key={terminalConnectionVersions[term.id] ?? 0}
                          sessionId={term.id}
                          visible={rawVisible}
                          suspended={terminalsSuspended || !warmTerminalIds.has(term.id) || chatSuspended}
                          passiveResize={endedSession?.my_access_level==='read'}
                          hideCursor={sessionLookup.has(term.id) && sessionLookup.get(term.id)?.task !== 'Terminal'}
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
                      )}
                    </Suspense>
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
                      {endedSession?.private_knowledge_state==='isolated' && !agentNativeId(endedSession) ?
                        <SharedHistoryPane session={endedSession}/> : endedSession ? <SessionWorkspacePane
                        session={endedSession} userId={currentUserId} active={termVisible}
                        focusTarget={conversationTarget?.sessionId===term.id?conversationTarget.focus:null}
                        controlsHost={sessionControlsHost}
                        shareAction={termVisible && endedSession.can_manage_access && (endedSession.mode !== 'terminal' || agentNativeId(endedSession)) ? (
                          <ReadingToolButton className="conversation-share-action"
                            aria-label="共享链接" aria-haspopup="dialog"
                            onClick={() => setSharingLinkTab({ id: term.id, label: term.customLabel || term.label })}>
                            <Link2 size={14} aria-hidden="true" />
                          </ReadingToolButton>
                        ) : undefined}
                        projectPath={projectPath} onOpenFile={handleOpenInExplorer}
                        renderTerminal={renderTerminal} resuming={resuming} resumeFailed={resumeState?.phase==='error'}
                        onResume={canResume || resuming ? () => { void sessionResume.resume(term.id); } : undefined}
                        onRecoverOnOpen={sessionResume.recoverOnOpen}
                        onNewConversation={endedSession.my_access_level!=='read'&&agentSupports(endedSession,'newConversation')&&agentNativeId(endedSession)?async(preference,expectedNativeId,environmentId,brief,preparationMs)=>{const nativeId=await sessionResume.newConversation(term.id,preference,expectedNativeId,environmentId,brief,preparationMs);setTerminalConnectionVersions(current=>({...current,[term.id]:(current[term.id]??0)+1}));return nativeId;}:undefined}
                        onClose={isEnded&&endedSession.my_access_level!=='read' ? () => closeTerminal(term.id, term.customLabel || term.label) : undefined}
                      /> : <RestoreSessionRecord sessionId={term.id} projectId={projectId} onRestore={restoreRecord}/>}
                      {resumeState && (!resumeState.scheduled||endedSession?.mode==='terminal') &&
                        <SessionResumeFeedback state={resumeState} onDismiss={() => sessionResume.forget(term.id)} />}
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
          {projectPath && mountExplorer && mountedExplorerInstances.map((expl) => (
            <div
              key={expl.id}
              className="h-full absolute inset-0"
              style={{
                display: activeMode === 'explorer' && activeExplorerId === expl.id ? 'block' : 'none',
              }}
            >
              <Suspense fallback={fileTreeHost && activeExplorerId === expl.id && !showMobileFileEditor
                ? createPortal(<p role="status" className="w-[280px] p-3 text-sm">正在加载文件树…</p>, fileTreeHost)
                : <p role="status" className="p-3 text-sm">正在加载文件编辑器…</p>}>
                <FileExplorer
                  rootPath={projectPath}
                  projectId={projectId}
                  readOnly={project?.tool_access?.access_level==='read'}
                  instanceId={expl.id}
                  active={active && activeExplorerId === expl.id && showFileWorkspace}
                  workspace={{
                    treeHost:activeExplorerId===expl.id?fileTreeHost:null,
                    tabsHost:fileTabsHost,
                    toolbarHost:activeExplorerId===expl.id?fileToolbarHost:undefined,
                    editorActive:active && showFileWorkspace && activeExplorerId===expl.id,
                    onActivate: () => {
                      setActiveExplorerId(expl.id);
                      if (!workspaceMode) setActiveMode('explorer');
                      setShowMobileFileEditor(true);
                    },
                    onEmpty: () => setShowMobileFileEditor(false),
                  }}
                  refreshFileRequest={gitSavedFile}
                  openFileRequest={expl.id === activeExplorerId ? openInExplorerRequest : null}
                  onFileSaved={handleExplorerFileSaved}
                  uploadRequest={explorerUpload?.explorerId === expl.id ? explorerUpload.request : undefined}
                />
              </Suspense>
            </div>
          ))}

          {!projectPath && (activeMode === 'explorer' || activeMode === 'git') &&
            <div role="status" className="absolute inset-0 grid place-items-center text-xs">正在加载项目资料…</div>}
          {/* Events panel */}
          {/* Git panel */}
          <div
            className="h-full absolute inset-0"
            style={{ display: activeMode === 'git' ? 'block' : 'none' }}
          >
            {projectPath && mountGit && <Suspense fallback={<p role="status" className="p-3 text-sm">正在加载版本控制…</p>}>
              <GitPanel projectPath={projectPath} isVisible={active && activeMode === 'git'} onFileSaved={handleGitFileSaved} onOpenInExplorer={handleOpenInExplorer} />
            </Suspense>}
          </div>

        </div>
          </div>
        </div>
      </div>

      {active && showTabSwitcher && <SessionTabSwitcher
        tabs={(handset ? sidebarTabs.filter(tab => {
          const session = allSessionLookup.get(tab.id);
          return session && !session.tab_closed && !session.parent_session_id &&
            session.record_deletion !== 'pending' && isLiveSessionStatus(session.status);
        }) : workspaceTabs).map(tab => {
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
    </div>
  );
}

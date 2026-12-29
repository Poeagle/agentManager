import {PhoneProjectCounts} from './lib/session-signal';
import {isPhoneAgent} from './lib/project-session-state';
import {prepareWhenIdle} from './lib/idle-preparation';
import {prepareSkills,prepareWorkspaceSkills} from './lib/workspace-queries';
import {SessionTabSwitcher} from './components/SessionTabSwitcher';
import {PhoneDailyUsage} from './components/PhoneUsage';
import {PhoneHome,type PhonePage} from './components/PhoneHome';
import {phoneLayout, useTouchPhone, usePhoneWorkspace, type PhonePanel} from './lib/phone-workspace';
import {WorkspaceSearch} from './lib/reading-index';
import { HARNESS_URL_SETTING, harnessModelSelection } from './lib/deepseek-harness';
import { useWorkspaceSessionList } from './lib/workspace-session-list';
import { WORKSPACE_STATE_QUERY_KEY, useWorkspaceState } from './lib/workspace-state';
import { Activity, lazy, Suspense, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { connectStream, useStreamStore, setQueryClient } from './lib/websocket';
import { api, type AuthUser, type Project, type Session } from './lib/api';
import { AuthGate } from './components/AuthGate';
import { cleanupProjectStorage } from './lib/project-view-storage';
import { confirmDiscardProject } from './lib/unsaved-files';
import { X, LayoutGrid, ArrowUpCircle, Plus, Clock, Loader2, FolderOpen, PanelLeftClose, PanelLeftOpen, ChevronDown, Ellipsis, ChevronRight, UserRound, Radio, Monitor, Search, Quote } from 'lucide-react';
import { workspaceTools, workspaceToolFor, type WorkspaceTool } from './lib/workspace-tools';
import { droppedFiles, isFileDrag, type FileUploadRequest } from './lib/file-upload';
import { featureAllowed, hasPermission, usePermissions } from './lib/permissions';
import type { PlatformSection } from './components/PlatformCenter';
import {NoticeSettings} from './components/NoticeSettings';
import { MoveAgentsDialog, type AgentMove } from './components/MoveAgentsDialog';
import { ConfirmModal } from './components/ConfirmModal';
import { CloseTabModal } from './components/CloseTabModal';
import { ChannelNavigation } from './components/ChannelNavigation';
import { CHANNEL_DIRECTORIES, channelDirectoryFor, channelDirectoryKey, type ChannelDirectory, type ChannelDirectoryId } from './lib/channel-directories';
import { foregroundProvider, projectOpenModes, standbyKey } from './components/project-open-modes';
import { usePhoneAppearance } from './components/usePhoneAppearance';
import {applyAppFont,applyAppFontSize} from './lib/app-font';
import { ProjectTabLabel } from './lib/session-activity';
import './workspace-chrome.css';
import { ExportTransferOverlay } from './components/ExportTransferOverlay';
import { ErrorBoundary, PageError } from './components/ErrorBoundary';
import { NavigationResizeHandle } from './components/WorkspaceNavigationResizeHandle';
import { WorkspaceProjectPicker } from './components/WorkspaceProjectPicker';
import {AgentProviderStatuses} from './components/AgentProviderStatuses';
import { ServerResourceIndicator } from './components/ServerResourceIndicator';
import {mergeSessionRuntimeLists} from './lib/session-runtime-cache';
import { moveItemByKey, orderItemsByKeys } from './lib/reorder';
import { type ChannelTab, channelTabsKey, platformAiApi } from './lib/platform-ai';
import {NotificationCenter} from './components/NotificationCenter';
import {notificationApi,notificationFocus,type Notification,type ConversationFocus} from './lib/notifications';

const GlobalSearch = lazy(() => import('./components/GlobalSearch').then(module => ({default:module.GlobalSearch})));
const SharedTabPage = lazy(() => import('./components/SharedTabPage'));
const ChannelRecords = lazy(() => import('./components/ChannelRecords').then(module => ({default:module.ChannelRecords})));
const ChannelWorkspace = lazy(() => import('./components/ChannelWorkspace').then(module => ({default:module.ChannelWorkspace})));
const ChannelSettings = lazy(() => import('./components/ChannelSettings').then(module => ({default:module.ChannelSettings})));
const ChannelDirectoryDialog = lazy(() => import('./components/ChannelSettings').then(module => ({default:module.ChannelDirectoryDialog})));
const PlatformCenter = lazy(() => import('./components/PlatformCenter').then((module) => ({ default: module.PlatformCenter })));
const loadProjectView = () => import('./components/ProjectView').then(module => ({ default: module.ProjectView }));
const ProjectView = lazy(loadProjectView);
const ProjectSessionCreateDialog = lazy(() => import('./components/ProjectSessionCreateDialog').then((module) => ({ default: module.ProjectSessionCreateDialog })));
const ProjectDashboard = lazy(() => import('./components/ProjectDashboard').then((module) => ({ default: module.ProjectDashboard })));
const workspaceToolsModule = {
  queryKey: ['workspace-tools-module'],
  queryFn: () => import('./components/WorkspaceToolsPanel'),
  staleTime: Infinity,
  retry: false,
};

function createQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Disable refetch-on-focus: the burst of simultaneous API calls when
        // returning from another browser tab blocks the main thread and makes
        // the terminal unresponsive for several seconds.  We already use
        // refetchInterval and WebSocket-driven invalidation for freshness.
        refetchOnWindowFocus: false,
      },
    },
  });
  queryClient.setQueryDefaults(['projects'], { staleTime: 30_000 });
  queryClient.setQueryDefaults(['sessions'],{structuralSharing:mergeSessionRuntimeLists});
  queryClient.setQueryDefaults(['project-sessions'],{structuralSharing:mergeSessionRuntimeLists});
  return queryClient;
}

interface ProjectTab {
  projectId: string;
  projectName: string;
  /** User-set tab label. Falls back to projectName when empty. */
  customName?: string;
}

const ACTIVE_SESSION_STATUSES = new Set(['pending', 'launching', 'running', 'detached', 'released']);

function isActiveSessionStatus(status: string): boolean {
  return ACTIVE_SESSION_STATUSES.has(status);
}

const PROJECT_DIRECTORY_VIEW = 'directory';
const CHANNELS_VIEW = 'channel-workspace';
type ChannelEditor = {kind: 'directory'} | {kind: 'add'; directory: ChannelDirectory}
  | {kind: 'bot' | 'binding'; tabId: string} | {kind: 'conversation'; tabId: string; chatId?: string};
const channelWorkspaceTab = (id: string) => `${CHANNELS_VIEW}-${id}`;
const isChannelWorkspace = (tab: string) => tab === CHANNELS_VIEW || tab.startsWith(CHANNELS_VIEW + '-');
const channelConversationKey = (id: string) => `channel-conversation:${id}`;

function loadChannelConversation(tabId: string) {
  try { return sessionStorage.getItem(channelConversationKey(tabId)); }
  catch { return null; }
}

const APP_STATE_KEY_PREFIX = 'agentmanager-app-state-v2';
const appStateKey = (userId: string) => `${APP_STATE_KEY_PREFIX}:${userId}`;
const projectExpansionKey = (userId: string) => `agentmanager-project-expansion:${userId}`;

function loadProjectExpansion(userId: string): Map<string, boolean> {
  try {
    const saved = JSON.parse(localStorage.getItem(projectExpansionKey(userId)) ?? '{}');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      return new Map(Object.entries(saved).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
    }
  } catch { /* Local layout preferences are optional. */ }
  return new Map();
}

function normalizeOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.filter((id): id is string => {
    if (typeof id !== 'string' || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

interface AppState {
  activeTab: string;
  projectTabs: ProjectTab[];
  toolProjectId?: string;
  projectOrder?: string[];
  lastProjectId?: string | null;
  pendingSync?: boolean;
}

function loadAppState(userId: string): AppState | null {
  try {
    const raw = localStorage.getItem(appStateKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.activeTab === 'string' && Array.isArray(parsed.projectTabs)) {
      return parsed;
    }
  } catch { /* corrupt or unavailable local storage */ }
  return null;
}

function saveAppState(userId: string, state: AppState, pendingSync: boolean) {
  try {
    localStorage.setItem(appStateKey(userId), JSON.stringify({ ...state, pendingSync }));
  } catch { /* storage quota or privacy mode */ }
}

function ProjectSessionBranch({ projectId, expanded, onHostChange }: {
  projectId: string;
  expanded: boolean;
  onHostChange: (projectId: string, host: HTMLDivElement | null) => void;
}) {
  const setHost = useCallback((host: HTMLDivElement | null) => onHostChange(projectId, host), [onHostChange, projectId]);
  return <div ref={setHost} id={`project-session-branch-${projectId}`} className="workspace-session-navigation-host" hidden={!expanded} />;
}


function Dashboard({ authUser, onLogout }: { authUser: AuthUser; onLogout: () => void }) {
  const connected = useStreamStore((s) => s.connected);
  const [savedState] = useState(() => loadAppState(authUser.id));
  // Overlap the saved project's code download with workspace state and permissions.
  useEffect(() => {
    if (savedState?.activeTab.startsWith('project-')) void loadProjectView().catch(() => {});
  }, [savedState]);
  const [activeTabState, setActiveTab] = useState(() => savedState?.activeTab ?? 'home');
  const [toolProjectId, setToolProjectId] = useState(savedState?.toolProjectId);
  const [toolProjectMounts, setToolProjectMounts] = useState<Set<string>>(() => new Set());
  const [workspaceUpload, setWorkspaceUpload] = useState<{ projectId: string; request: FileUploadRequest }>();
  const [fileTreeReveal, setFileTreeReveal] = useState<{ projectId: string; key: number }>();
  const [lastProjectId, setLastProjectId] = useState(() =>
    savedState?.activeTab.startsWith('project-') ? savedState.activeTab.slice('project-'.length) : savedState?.lastProjectId,
  );
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  const [createSessionProjectId, setCreateSessionProjectId] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobile, setMobile] = useState(() => window.matchMedia?.(phoneLayout).matches ?? false);
  const [mobilePanel, setMobilePanel] = useState<PhonePanel>(null);
  const handset = useTouchPhone();
  const [showHome,setShowHome] = useState(handset);
  const [phonePage,setPhonePage] = useState<PhonePage>('agents');
  const homeVisible = handset && showHome;
  const mobileProjectsOpen = mobilePanel === 'projects' || mobilePanel === 'channels';
  const mobileToolsOpen = mobilePanel === 'tools';
  const workspaceHeader = useRef<HTMLElement>(null);
  const mobileToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const phone = window.matchMedia?.(phoneLayout);
    if (!phone) return;
    const sync = () => {
      setMobile(phone.matches);
      setAgentSearch(null);
      // A provider dialog restores focus to its trigger, including after rotation.
      const openDialog = workspaceHeader.current?.querySelector('.workspace-header-providers [aria-expanded="true"]');
      setMobilePanel(phone.matches && openDialog ? 'tools' : null);
    };
    phone.addEventListener('change', sync);
    return () => phone.removeEventListener('change', sync);
  }, []);
  const [globalQuery,searchWorkspace]=useState<string|null>(null);
  useEffect(()=>{
    function shortcut(event:KeyboardEvent){
      if(event.defaultPrevented||event.isComposing||event.altKey||event.shiftKey||!(event.ctrlKey||event.metaKey)||
        event.key.toLowerCase()!=='k'||document.querySelector('[aria-modal=true]'))return;
      event.preventDefault();
      searchWorkspace('');
    }
    window.addEventListener('keydown',shortcut);
    return ()=>window.removeEventListener('keydown',shortcut);
  },[]);
  const [agentSearch, setAgentSearch] = useState<string | null>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const projectList = useRef<HTMLDivElement>(null);
  const [projectToolbarHost, setProjectToolbarHost] = useState<HTMLDivElement | null>(null);
  const [phoneNoticeHost, setPhoneNoticeHost] = useState<HTMLDivElement | null>(null);
  const [phoneSessionId, setPhoneSessionId] = useState<string | null>(null);
  const [sessionSwitcherHost, setSessionSwitcherHost] = useState<HTMLDivElement | null>(null);
  const [sessionNavigationHosts, setSessionNavigationHosts] = useState(() => new Map<string, HTMLDivElement>());
  const [projectExpansion, setProjectExpansion] = useState(() => {
    const expansion = loadProjectExpansion(authUser.id);
    if (activeTabState.startsWith('project-')) expansion.set(activeTabState.slice('project-'.length), true);
    return expansion;
  });
  const setSessionNavigationHost = useCallback((projectId: string, host: HTMLDivElement | null) => {
    setSessionNavigationHosts(current => {
      if (current.get(projectId) === (host ?? undefined)) return current;
      const next = new Map(current);
      if (host) next.set(projectId, host);
      else next.delete(projectId);
      return next;
    });
  }, []);
  const setProjectExpanded = useCallback((projectId: string, expanded: boolean) => {
    setProjectExpansion(current => current.get(projectId) === expanded ? current : new Map(current).set(projectId, expanded));
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(projectExpansionKey(authUser.id), JSON.stringify(Object.fromEntries(projectExpansion)));
    } catch { /* Local layout preferences are optional. */ }
  }, [authUser.id, projectExpansion]);
  const workspaceLayout = useRef<HTMLDivElement>(null);
  const [notificationDetailOpen,setNotificationDetailOpen]=useState(false);
  const [conversationTarget,setConversationTarget]=useState<{sessionId:string;focus:ConversationFocus}|null>(null);
  // Stable so memo(ProjectView) isn't busted by a new function identity each render.
  const handleFocusSessionHandled = useCallback(() => setFocusSessionId(null), []);
  // Inline tab-rename: which tab is being renamed + its draft text.
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabValue, setEditingTabValue] = useState('');
  // Set when Escape cancels editing, so the input's onBlur doesn't also commit.
  const skipTabBlurCommitRef = useRef(false);
  // State (rather than a ref) guarantees the first complete post-hydration
  // snapshot is written even when nothing else changes afterward.
  const [serverHydrated, setServerHydrated] = useState(false);
  const [projectTabsState, setProjectTabs] = useState<ProjectTab[]>(() => {
    const tabs = savedState?.projectTabs ?? [];
    // Deduplicate by projectId
    const seen = new Set<string>();
    return tabs.filter((t) => {
      if (seen.has(t.projectId)) return false;
      seen.add(t.projectId);
      return true;
    });
  });
  const [projectOrder, setProjectOrder] = useState<string[]>(() => normalizeOrder(savedState?.projectOrder));
  const initialAppStateRef = useRef({ activeTab: activeTabState, projectTabs: projectTabsState, projectOrder, lastProjectId });
  const [draggingAgents,setDraggingAgents] = useState<AgentMove|null>(null);
  const [noticeScope,setNoticeScope]=useState<{project:string;ids?:string[]}>();
  const [agentMove,setAgentMove] = useState<AgentMove|null>(null);
  const dragAgents = useCallback((move:AgentMove|null)=>{
    setDraggingAgents(move);
    setProjectTabDropTargetId(null);
  },[]);
  const [draggingProjectTabId, setDraggingProjectTabId] = useState<string | null>(null);
  const [projectTabDropTargetId, setProjectTabDropTargetId] = useState<string | null>(null);

  // Apply saved app font size on load
  const { data: appSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.settings.get(),
    staleTime: 30_000,
  });
  const phoneAppearance=usePhoneAppearance(handset,authUser.id,appSettings?.settings?.app_theme);
  useEffect(() => {
    applyAppFontSize(appSettings?.settings?.app_font_size);
    applyAppFont(appSettings?.settings?.app_font_family);
  }, [appSettings]);

  const queryClient = useQueryClient();

  const { data: projectsData, isSuccess: projectsLoaded, isError: projectsLoadFailed } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.projects.list(),
  });

  const { data: sessionsData, isError: sessionError } = useWorkspaceSessionList(undefined, { background: true, runtime: handset });


  // Version check — poll every 30 minutes
  const { data: versionData } = useQuery({
    queryKey: ['version-check'],
    queryFn: () => api.versionCheck(),
    staleTime: 30 * 60 * 1000,
    refetchInterval: 30 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const [updateDismissed, setUpdateDismissed] = useState(false);

  const allProjects = useMemo(() => projectsData?.projects ?? [], [projectsData]);
  const ownedProjects = useMemo(() => allProjects.filter(project => project.owner_id === authUser.id), [allProjects, authUser.id]);
  const projects = handset ? ownedProjects : allProjects;
  const phoneProjectIds = useMemo(() => handset ? new Set(ownedProjects.map(p=>p.id)) : undefined, [handset,ownedProjects]);
  const [fileToolbarHost, setFileToolbarHost] = useState<HTMLDivElement | null>(null);
  const createSessionProject = projects.find((item) => item.id === createSessionProjectId);
  useEffect(() => {
    if (createSessionProjectId) void loadProjectView().catch(() => {});
  }, [createSessionProjectId]);
  const harnessUrl = appSettings?.settings?.[HARNESS_URL_SETTING];
  const sessions = useMemo(() => sessionsData?.sessions ?? [], [sessionsData]);
  const allowedProjectIds = useMemo(() => new Set(allProjects.map((project) => project.id)), [allProjects]);
  // Ownership is a mobile display filter. Never save it as a tab closure on the desktop.
  const sharedTabs = useMemo(
    () => projectsLoaded ? projectTabsState.filter((tab) => allowedProjectIds.has(tab.projectId)) : projectTabsState,
    [allowedProjectIds, projectTabsState, projectsLoaded],
  );
  const projectTabs=useMemo(()=>phoneProjectIds?sharedTabs.filter(tab=>phoneProjectIds.has(tab.projectId)):sharedTabs,[phoneProjectIds,sharedTabs]);
  // Tab order is user-controlled, but mounted project views may contain live
  // conversation panes. Keep their DOM order stable so reordering a tab
  // never detaches and reinserts the underlying conversation page.
  const [projectMountOrder, setProjectMountOrder] = useState(() =>
    projectTabsState.map((tab) => tab.projectId),
  );
  useEffect(() => {
    // Project tabs can hydrate or close outside the drag handlers; preserve mounted conversation DOM order.
    setProjectMountOrder((current) => {
      const next = orderItemsByKeys(projectTabs, current, (tab) => tab.projectId)
        .map((tab) => tab.projectId);
      return next.length === current.length && next.every((id, index) => id === current[index])
        ? current
        : next;
    });
  }, [projectTabs]);
  const mountedProjectTabs = useMemo(
    () => orderItemsByKeys(projectTabs, projectMountOrder, (tab) => tab.projectId),
    [projectMountOrder, projectTabs],
  );
  const permissionsQuery = usePermissions();
  const canReadChannels = hasPermission(permissionsQuery.data, 'agent_api') && featureAllowed(permissionsQuery.data, 'platform_ai');
  const canWriteChannels = hasPermission(permissionsQuery.data, 'agent_api', 'write') && featureAllowed(permissionsQuery.data, 'platform_ai', 'write');
  const canManageChannels = hasPermission(permissionsQuery.data, 'settings', 'write') && hasPermission(permissionsQuery.data, 'roles', 'write');
  const canManagePersonalChannels = hasPermission(permissionsQuery.data, 'channels', 'write');
  const channelTabs = useQuery({queryKey: [...channelTabsKey, authUser.id], queryFn: platformAiApi.channelTabs,
    enabled: canReadChannels, refetchInterval: 5000});
  const [channelEditor, setChannelEditor] = useState<ChannelEditor | null>(null);
  const [channelToDelete, setChannelToDelete] = useState<{tabId:string;id:string;title:string;web:boolean}|null>(null);
  const [channelConversationIds, setChannelConversationIds] = useState<Map<string, string>>(() => new Map());
  const lastChannelTabId = useRef<string | undefined>(undefined);
  const channelsView = isChannelWorkspace(activeTabState) && (permissionsQuery.isPending || canReadChannels);
  // Browsing either list on a phone must preserve the current conversation until a row is picked.
  const channelNavigation = mobileProjectsOpen ? mobilePanel === 'channels' && canReadChannels : channelsView;
  const phoneSearch = mobilePanel === 'projects';
  const searchOpen = !channelNavigation && (phoneSearch || (!mobile && agentSearch !== null && projectTabs.length > 0));
  const agentFilter = searchOpen ? agentSearch?.trim().toLocaleLowerCase() ?? '' : '';
  const projectMatch = (tab: ProjectTab) => phoneSearch && !!agentFilter &&
    [tab.projectName, tab.customName].some(name => name?.toLocaleLowerCase().includes(agentFilter));
  const otherMatches = phoneSearch && agentFilter ? projects.filter(project =>
    project.name.toLocaleLowerCase().includes(agentFilter) && !projectTabs.some(tab => tab.projectId === project.id)) : [];
  const activeChannelTab = channelsView && canReadChannels
    ? channelTabs.data?.tabs.find(tab => channelWorkspaceTab(tab.id) === activeTabState) ?? channelTabs.data?.tabs[0]
    : undefined;
  const selectedChannelConversationId = activeChannelTab
    && (channelConversationIds.get(activeChannelTab.id) ?? loadChannelConversation(activeChannelTab.id));
  const activeChannelConversation = activeChannelTab?.conversations.find(chat => chat.id === selectedChannelConversationId)
    ?? activeChannelTab?.conversations[0];
  const editChannelTab = channelEditor && 'tabId' in channelEditor
    ? channelTabs.data?.tabs.find(tab => tab.id === channelEditor.tabId) : undefined;
  const editChannelChat = channelEditor?.kind === 'conversation'
    ? editChannelTab?.conversations.find(chat => chat.id === channelEditor.chatId) : undefined;
  const addChannelDirectory = channelEditor?.kind === 'add' ? channelEditor.directory : undefined;
  const canAddChannel = (directory: ChannelDirectory) => directory.id === 'platform' ? canWriteChannels
    : canManageChannels || (canManagePersonalChannels && directory.id !== 'webhook');
  const canManageChannel = (tab?: ChannelTab) => canManageChannels || canManagePersonalChannels && !!tab?.can_manage_connection;
  const canEditChannelChat = !!activeChannelTab && (
    (canWriteChannels && (!!activeChannelConversation || !activeChannelTab.channel_id || activeChannelTab.kind === 'wecom_webhook'))
    || (canManageChannel(activeChannelTab) && !!activeChannelConversation?.binding_id)
  );
  const channelSettingsMode = channelNavigation && channelEditor?.kind !== 'directory' ? channelEditor?.kind : undefined;
  const showChannelSettings = channelSettingsMode && (
    (channelSettingsMode === 'add' && !!addChannelDirectory && canAddChannel(addChannelDirectory))
    || (channelSettingsMode === 'bot' && !!editChannelTab?.channel_id && (canWriteChannels || canManageChannel(editChannelTab)))
    || (channelSettingsMode === 'binding' && !!editChannelTab?.channel_id && canManageChannel(editChannelTab))
    || (channelSettingsMode === 'conversation' && editChannelTab?.id === activeChannelTab?.id && canEditChannelChat)
  );
  const lastProject = projectTabs.find(tab => tab.projectId === lastProjectId) ?? projectTabs[0];
  const lastProjectTab = lastProject ? `project-${lastProject.projectId}` : 'home';
  const hasActiveProject = projectTabs.some(tab => `project-${tab.projectId}` === activeTabState);
  const canReadSkills = hasPermission(permissionsQuery.data, 'agent_api');
  const toolFeatures = {explorer:'files',git:'git',history:'sessions',scheduled:'scheduled',skills:'skills'};
  const availableTools = workspaceTools.filter(({id}) => featureAllowed(permissionsQuery.data, toolFeatures[id]) &&
    (id !== 'skills' || canReadSkills));
  const selectedTool = workspaceToolFor(activeTabState);
  const activeTool = selectedTool && (permissionsQuery.isPending || availableTools.some(tool => tool.id === selectedTool)) ? selectedTool : undefined;
  const projectViewTab = activeTabState === PROJECT_DIRECTORY_VIEW || hasActiveProject || activeTool ? activeTabState : lastProjectTab;
  const channelViewTab = activeChannelTab ? channelWorkspaceTab(activeChannelTab.id) : CHANNELS_VIEW;
  const activeTab = channelsView ? (channelTabs.isPending ? activeTabState : channelViewTab) : projectViewTab;
  useEffect(() => {
    if (activeChannelTab) lastChannelTabId.current = activeChannelTab.id;
  }, [activeChannelTab]);
  const activeProjectId = activeTab.startsWith('project-') ? activeTab.slice('project-'.length) : null;
  const warmProject = projects.find(p=>p.id===activeProjectId && p.tool_access?.can_session &&
    p.tool_access.access_level!=='read' && !channelsView && activeTabState===activeTab);
  const provider = useMemo(() => foregroundProvider(warmProject,authUser.id,sessions),[warmProject,authUser.id,sessions]);
  // Keep one creation blank while the project is in the foreground. A
  // project or account change must never claim another scope's reservation.
  useQuery({
    queryKey:standbyKey(warmProject?.id,'codex','native'),
    enabled:!!warmProject?.tool_access?.session_clients.includes('codex'),
    queryFn:()=>api.sessions.prepare(warmProject!,'native'),
    retry:false,refetchInterval:60_000,gcTime:0,
  });
  useQuery({
    queryKey:standbyKey(warmProject?.id,provider?.engine,provider?.environment,provider?.model),
    enabled:!!provider,
    queryFn:()=>api.sessions.prepare(warmProject!,provider!.environment,provider!.model,undefined,provider!.engine),
    retry:false,refetchInterval:60_000,gcTime:0,
  });
  const showProjectDirectory = activeTab === PROJECT_DIRECTORY_VIEW;
  const currentProject = projectTabs.find(tab => tab.projectId === activeProjectId);
  const mobileTitle = currentProject?.customName?.trim() || currentProject?.projectName ||
    availableTools.find(tool => tool.id === activeTool)?.title || (showProjectDirectory ? '项目列表' : '选择项目');
  const fileTool = activeTool === 'explorer' || activeTool === 'git' ? activeTool : undefined;
  const toolProject = ownedProjects.find(project => project.id === toolProjectId)
    ?? ownedProjects.find(project => project.id === lastProject?.projectId) ?? ownedProjects[0];
  const visibleToolProjectId = fileTool ? toolProject?.id : undefined;
  useEffect(() => {
    if (visibleToolProjectId) setToolProjectMounts(current => current.has(visibleToolProjectId) ? current : new Set(current).add(visibleToolProjectId));
  }, [visibleToolProjectId]);
  const [projectDirectoryVisited, setProjectDirectoryVisited] = useState(false);
  useEffect(() => {
    if (showProjectDirectory && serverHydrated) setProjectDirectoryVisited(true);
  }, [showProjectDirectory, serverHydrated]);
  const projectExpanded = (projectId: string) => projectExpansion.get(projectId) ?? (projectId === activeProjectId);
  useEffect(() => {
    if (!activeProjectId || !serverHydrated) return;
    setProjectExpansion(current => current.has(activeProjectId) ? current : new Map(current).set(activeProjectId, true));
  }, [activeProjectId, serverHydrated]);
  const [visitedProjectIds, setVisitedProjectIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    // Cold project tabs stay in the strip while their workspace loads on demand.
    setVisitedProjectIds((current) => {
      const next = new Set(projectTabs.filter(tab => current.has(tab.projectId) || tab.projectId === activeProjectId).map(tab => tab.projectId));
      return next.size === current.size && [...next].every(id => current.has(id)) ? current : next;
    });
  }, [activeProjectId, projectTabs]);

  // Copy update command to clipboard and show brief confirmation.
  const [updateCopied, setUpdateCopied] = useState(false);
  const triggerUpdate = useCallback(async () => {
    const cmd = 'npx -y agentmanager@latest';
    try {
      await navigator.clipboard.writeText(cmd);
      setUpdateCopied(true);
      setTimeout(() => setUpdateCopied(false), 4000);
    } catch {
      // Fallback: select from prompt
      window.prompt('Copy this command and run it in your terminal:', cmd);
    }
  }, []);

  const [platformSection, setPlatformSection] = useState<PlatformSection | null>(null);
  const canReadNotices=hasPermission(permissionsQuery.data,'agent_api') && featureAllowed(permissionsQuery.data,'notifications');
  const notifications=useQuery({queryKey:['notifications',authUser.id],queryFn:()=>notificationApi.list(),enabled:canReadNotices});
  const showPlatformCenter = platformSection !== null;
  const navigatePhone = useCallback((page: PhonePage) => {
    setMobilePanel(null);
    setPhonePage(page);
    setShowHome(true);
    setPlatformSection(page==='mine' ? 'account' : null);
  }, []);
  const phoneBack=useCallback(()=>{
    if(mobilePanel) setMobilePanel(null);
    else navigatePhone(phonePage==='mine'?'agents':phonePage);
  },[mobilePanel,phonePage,navigatePhone]);
  usePhoneWorkspace(mobile,workspaceLayout,phoneBack);
  const closePlatformCenter = useCallback(() => {
    setPhonePage(page=>page==='mine'?'agents':page);
    setPlatformSection(null);
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }, []);

  useEffect(() => {
    setQueryClient(queryClient);
    connectStream();
  }, [queryClient]);

  const workspaceState = useWorkspaceState(authUser.id);
  const phoneAgents=useMemo(()=>{
    const groups=new Map<string,Session[]>();
    if(!handset)return groups;
    const hidden=new Set<string>();
    for(const {projectId} of projectTabs){
      const saved=workspaceState.data?.state['project:'+projectId] as {hiddenSessionIds?:string[]}|undefined;
      if(Array.isArray(saved?.hiddenSessionIds))for(const id of saved.hiddenSessionIds)hidden.add(id);
    }
    for(const session of sessions){
      const id=session.project_id;
      if(!id || !isPhoneAgent(session,hidden))continue;
      if(!groups.has(id))groups.set(id,[]);
      groups.get(id)!.push(session);
    }
    return groups;
  },[handset,sessions,projectTabs,workspaceState.data]);
  const usedDirectories = new Set(channelTabs.data?.tabs.map(channelDirectoryFor));
  const channelDirectories = CHANNEL_DIRECTORIES.filter(directory => usedDirectories.has(directory.id)
    || workspaceState.data?.state[channelDirectoryKey(directory.id)] === true);
  const availableDirectories = (canWriteChannels || canManageChannels || canManagePersonalChannels)
    ? CHANNEL_DIRECTORIES.filter(directory => !channelDirectories.includes(directory)) : [];
  async function saveChannelDirectory(id: ChannelDirectoryId) {
    const key = channelDirectoryKey(id);
    await api.userState.set(key, true);
    queryClient.setQueryData<typeof workspaceState.data>([...WORKSPACE_STATE_QUERY_KEY, authUser.id],
      current => current && {state: {...current.state, [key]: true}});
    void workspaceState.refetch();
    setChannelEditor(null);
  }
  useEffect(() => {
    if (serverHydrated || !workspaceState.isSuccess) return;
    if (!savedState?.pendingSync) {
      const serverApp = workspaceState.data.state?.app as Partial<AppState> | undefined;
      if (Array.isArray(serverApp?.projectTabs)) {
        const seen = new Set<string>();
        const tabs = serverApp.projectTabs.filter(tab => {
          if (!tab || typeof tab.projectId !== 'string' || seen.has(tab.projectId)) return false;
          seen.add(tab.projectId);
          return true;
        });
        setProjectTabs(tabs);
        setProjectOrder(normalizeOrder(serverApp.projectOrder));
        const active = serverApp.activeTab;
        const activeProject = tabs.find(tab => `project-${tab.projectId}` === active);
        const previousProject = tabs.find(tab => tab.projectId === serverApp.lastProjectId);
        setLastProjectId((activeProject ?? previousProject)?.projectId);
        if (typeof serverApp.toolProjectId === 'string') setToolProjectId(current => current ?? serverApp.toolProjectId);
        if (active === 'home' || active === PROJECT_DIRECTORY_VIEW || activeProject
          || (typeof active === 'string' && (isChannelWorkspace(active) || workspaceToolFor(active)))) {
          setActiveTab(current => current === initialAppStateRef.current.activeTab ? (active ?? 'home') : current);
          if (activeProject && active !== initialAppStateRef.current.activeTab) {
            setProjectExpanded(activeProject.projectId, true);
          }
        }
      } else {
        api.userState.set('app', initialAppStateRef.current).catch(() => {});
      }
    }
    setServerHydrated(true);
  }, [serverHydrated, workspaceState.data, workspaceState.isSuccess, savedState?.pendingSync, setProjectExpanded]);

  // Debounced write-back of the shared tab set to the server (after hydration).
  useEffect(() => {
    if (!serverHydrated || (handset && (!projectsLoaded || homeVisible))) return;
    // Retain the browser's selection if it reloads before the shared write completes.
    const state = { projectTabs:sharedTabs, activeTab, projectOrder, lastProjectId: activeProjectId ?? lastProject?.projectId ?? null, toolProjectId: toolProject?.id };
    saveAppState(authUser.id, state, true);
    let cancelled = false;
    const timeout = setTimeout(() => {
      api.userState.set('app', state).then(() => {
        if (!cancelled) saveAppState(authUser.id, state, false);
      }).catch(() => {});
    }, 500);
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [authUser.id, serverHydrated, handset, homeVisible, projectsLoaded, sharedTabs, activeTab, projectOrder, activeProjectId, lastProject, toolProject?.id]);

  const reorderProjectTabs = useCallback((targetProjectId: string) => {
    if (!draggingProjectTabId || draggingProjectTabId === targetProjectId) return;
    setProjectTabs((current) => moveItemByKey(
      current,
      draggingProjectTabId,
      targetProjectId,
      (tab) => tab.projectId,
    ));
  }, [draggingProjectTabId]);

  const activateChannel = useCallback((id: string, chatId?: string) => {
    setAgentSearch(null);
    if (chatId) {
      setChannelConversationIds(current => new Map(current).set(id, chatId));
      try { sessionStorage.setItem(channelConversationKey(id), chatId); }
      catch { /* Browser storage is optional. */ }
    }
    setShowHome(false);
    setActiveTab(channelWorkspaceTab(id));
    setChannelEditor(null);
    setPlatformSection(null);
    setMobilePanel(null);
  }, []);
  async function renameChannel(tabId: string, name: string, chatId?: string) {
    await platformAiApi.saveChannelTab(chatId ? {conversation:{id:chatId, title:name}} : {name}, tabId);
    await queryClient.cancelQueries({queryKey:channelTabsKey});
    queryClient.setQueryData<typeof channelTabs.data>([...channelTabsKey,authUser.id], previous => previous && ({
      tabs:previous.tabs.map(tab => tab.id !== tabId ? tab : chatId
        ? {...tab,conversations:tab.conversations.map(chat => chat.id === chatId ? {...chat,title:name} : chat)}
        : {...tab,name}),
    }));
    void queryClient.invalidateQueries({queryKey:channelTabsKey});
    void queryClient.invalidateQueries({queryKey:['platform-ai-project-notifications']});
  }
  const deleteChannelChat = useMutation({
    mutationFn: ({id}: {tabId:string;id:string}) => platformAiApi.deleteConversation(id),
    onSuccess: async (_, {tabId,id}) => {
      await queryClient.cancelQueries({queryKey:channelTabsKey});
      queryClient.setQueryData<typeof channelTabs.data>([...channelTabsKey,authUser.id], previous => previous && ({
        tabs:previous.tabs.filter(tab => tab.id !== tabId || tab.channel_id)
          .map(tab => tab.id === tabId ? {...tab,conversations:tab.conversations.filter(chat => chat.id !== id)} : tab),
      }));
      setChannelConversationIds(current => {
        if (current.get(tabId) !== id) return current;
        const next = new Map(current);
        next.delete(tabId);
        return next;
      });
      try {
        if (loadChannelConversation(tabId) === id) sessionStorage.removeItem(channelConversationKey(tabId));
      } catch { /* Browser storage is optional. */ }
      setChannelToDelete(null);
      void queryClient.invalidateQueries({queryKey:channelTabsKey});
      void queryClient.invalidateQueries({queryKey:['platform-ai-project-notifications']});
      void queryClient.invalidateQueries({queryKey:['scheduled-tasks']});
    },
  });

  function showChannels() {
    setAgentSearch(null);
    if (mobileProjectsOpen) { setMobilePanel('channels'); return; }
    if (!channelsView) {
      const last = channelTabs.data?.tabs.find(tab => tab.id === lastChannelTabId.current);
      setActiveTab(last ? channelWorkspaceTab(last.id) : CHANNELS_VIEW);
    }
    setPlatformSection(null);
  }

  function showProjects() {
    if (mobileProjectsOpen) { setMobilePanel(handset?'picker':'projects'); return; }
    setActiveTab(activeProjectId ? activeTab : lastProjectTab);
    setChannelEditor(null);
    setPlatformSection(null);
  }

  function openProjectDirectory() {
    setShowHome(false);
    setActiveTab(PROJECT_DIRECTORY_VIEW);
    setChannelEditor(null);
    setPlatformSection(null);
    setMobilePanel(null);
  }

  const toolsModule = useQuery({...workspaceToolsModule, enabled:!!activeTool && !fileTool});
  const WorkspaceToolsPanel = toolsModule.data?.WorkspaceToolsPanel;
  const mayWarmSkills = projectsLoaded && !permissionsQuery.isPending && !handset &&
    availableTools.some(tool=>tool.id==='skills');
  useEffect(()=>{
    if(!mayWarmSkills)return;
    return prepareWhenIdle(cancelled=>{
      void queryClient.prefetchQuery(workspaceToolsModule);
      void prepareWorkspaceSkills(queryClient,projects,authUser.id,cancelled);
    },350);
  },[mayWarmSkills,queryClient,projects,authUser.id]);
  function prepareWorkspaceTool(tool: WorkspaceTool) {
    if (tool === 'explorer' || tool === 'git' || activeTool === tool) return;
    // Data requests do not depend on the panel's code chunk.
    void queryClient.prefetchQuery(workspaceToolsModule);
    if (tool === 'skills') prepareSkills(queryClient, projects, authUser.id);
  }

  function openWorkspaceTool(tool: WorkspaceTool) {
    if (tool === 'explorer' || tool === 'git') setToolProjectId(toolProject?.id);
    if (tool === 'explorer' && toolProject) revealFileTree(toolProject.id);
    setActiveTab(`tool-${tool}`);
    setChannelEditor(null);
    setPlatformSection(null);
    setMobilePanel(null);
  }
  function revealFileTree(projectId: string) {
    setFileTreeReveal(current => ({ projectId, key: (current?.key ?? 0) + 1 }));
  }
  const openWorkspaceFiles = useCallback((projectId: string) => {
    setToolProjectId(projectId);
    setActiveTab('tool-explorer');
    setMobilePanel(null);
  }, []);
  const activateProject = useCallback((projectId: string) => {
    setAgentSearch(null);
    setLastProjectId(projectId);
    setShowHome(false);
    setActiveTab(`project-${projectId}`);
    setChannelEditor(null);
    setPlatformSection(null);
    setMobilePanel(null);
  }, []);

  const activateSearchResult = useCallback((projectId: string) => {
    setProjectExpanded(projectId, true);
    activateProject(projectId);
  }, [activateProject, setProjectExpanded]);

  const activateFromNavigation = agentFilter ? activateSearchResult : activateProject;

  const refreshWorkspaceState = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: [...WORKSPACE_STATE_QUERY_KEY, authUser.id],
    }, { cancelRefetch: false });
  }, [queryClient, authUser.id]);

  const handleOpenProject = useCallback((
    projectId: string,
    projectName: string,
    quickLaunch?: 'session',
    cliType?: string,
  ) => {
    setPlatformSection(null);
    if (quickLaunch) {
      const access = projects.find((project) => project.id === projectId)?.tool_access;
      const modeAllowed = !access || access.can_session;
      const cliAllowed = !access || access.session_clients.includes(cliType ?? 'claude');
      if (!modeAllowed || !cliAllowed) return;
    }
    if (!projectTabs.some(tab => tab.projectId === projectId)) refreshWorkspaceState();
    setProjectTabs((prev) => prev.some((tab) => tab.projectId === projectId)
      ? prev
      : [...prev, { projectId, projectName }]);
    activateProject(projectId);
    if (quickLaunch) {
      const suffix = cliType ? `_${cliType}` : '';
      setFocusSessionId(`__voice_create_${quickLaunch}${suffix}`);
    }
  }, [activateProject, projectTabs, projects, refreshWorkspaceState]);

  const openWorkspaceSession = (session: Session) => {
    const project = projects.find(item => item.id === session.project_id);
    if (!project) return;
    setConversationTarget(null);
    handleOpenProject(project.id, project.name);
    setFocusSessionId(session.id);
  };

  const [focusHarnessProjectId, setFocusHarnessProjectId] = useState<string | null>(null);
  const clearHarnessFocus = useCallback(() => setFocusHarnessProjectId(null), []);
  const openHarnessProject = useCallback((projectId: string, name: string) => {
    handleOpenProject(projectId, name);
    setFocusSessionId(null);
    setFocusHarnessProjectId(projectId);
  }, [handleOpenProject]);

  const openNotification=useCallback((notification:Notification)=>{
    if(!notification.project_id || (phoneProjectIds && !phoneProjectIds.has(notification.project_id)))return;
    handleOpenProject(notification.project_id,notification.project_name);
    setConversationTarget({sessionId:notification.session_id,focus:{...notificationFocus(notification),view:'chat'}});
    setFocusSessionId(notification.session_id);
  },[handleOpenProject,phoneProjectIds]);

  const [openSessionIds, setOpenSessionIds] = useState<Record<string, string[]>>({});
  const handleSessionTabsChanged = useCallback((projectId: string, ids: string[]) => {
    setOpenSessionIds(current => {
      const previous = current[projectId];
      return previous?.length === ids.length && previous.every((id, index) => id === ids[index])
        ? current : { ...current, [projectId]: ids };
    });
  }, []);
  const [confirmClose, setConfirmClose] = useState<{ projectId: string; count: number } | null>(null);

  const [checkingProjectId, setCheckingProjectId] = useState<string | null>(null);
  const checkingProjectRef = useRef(false);
  const removeProjectTab = useCallback((projectId: string) => {
    cleanupProjectStorage(authUser.id, projectId);
    setOpenSessionIds(current => {
      if (!(projectId in current)) return current;
      const next = { ...current };
      delete next[projectId];
      return next;
    });
    setProjectTabs(prev => prev.filter(tab => tab.projectId !== projectId));
    setActiveTab(current => current === `project-${projectId}` ? 'home' : current);
    setProjectExpansion(current => {
      if (!current.has(projectId)) return current;
      const next = new Map(current);
      next.delete(projectId);
      return next;
    });
  }, [authUser.id]);

  const closeProjectTab = useCallback(async (projectId: string) => {
    if (checkingProjectRef.current) return;
    checkingProjectRef.current = true;
    setCheckingProjectId(projectId);
    // Fetch fresh session list — cached data may be stale (e.g. right after quick-launch)
    let runningSessions = sessions.filter(
      (s) => s.project_id === projectId && !s.tab_closed && isActiveSessionStatus(s.status)
    );
    try {
      const fresh = await api.sessions.list(undefined, projectId, undefined, 'summary');
      runningSessions = (fresh.sessions || []).filter(
        (s) => s.project_id === projectId && !s.tab_closed && isActiveSessionStatus(s.status)
      );
    } catch { /* cached sessions remain the fallback */ }
    finally {
      checkingProjectRef.current = false;
      setCheckingProjectId(null);
    }

    if (runningSessions.length > 0) {
      setConfirmClose({ projectId, count: runningSessions.length });
      return;
    }

    const projectPath = projects.find((project) => project.id === projectId)?.path;
    if (projectPath && !confirmDiscardProject(projectPath)) return;

    removeProjectTab(projectId);
  }, [projects, removeProjectTab, sessions]);

  // ── Inline tab rename ──────────────────────────────────────────────
  const beginTabRename = useCallback((tab: ProjectTab) => {
    setEditingTabId(tab.projectId);
    setEditingTabValue(tab.customName?.trim() || tab.projectName);
  }, []);

  const commitTabRename = useCallback((projectId: string) => {
    setProjectTabs((prev) =>
      prev.map((t) =>
        t.projectId === projectId
          ? { ...t, customName: editingTabValue.trim() || undefined }
          : t,
      ),
    );
    setEditingTabId(null);
    setEditingTabValue('');
  }, [editingTabValue]);

  const cancelTabRename = useCallback(() => {
    setEditingTabId(null);
    setEditingTabValue('');
  }, []);

  async function confirmCloseProject() {
    if (!confirmClose) return;
    const { projectId } = confirmClose;
    const projectPath = projects.find((project) => project.id === projectId)?.path;
    if (projectPath && !confirmDiscardProject(projectPath)) return;

    // Fetch fresh state and stop every process-bearing session before unmounting
    // the project. A failed stop leaves the tab open and visible.
    let runningSessions = sessions.filter(
      (s) => s.project_id === projectId && !s.tab_closed && isActiveSessionStatus(s.status)
    );
    try {
      const fresh = await api.sessions.list(undefined, projectId, undefined, 'summary');
      const freshRunning = (fresh.sessions || []).filter(
        (s) => s.project_id === projectId && !s.tab_closed && isActiveSessionStatus(s.status)
      );
      runningSessions = freshRunning;
    } catch { /* cached sessions remain the fallback */ }

    try {
      await Promise.all(runningSessions.map((s) => api.sessions.kill(s.id)));
    } catch {
      throw new Error('部分会话未能停止，项目仍保持打开，请重试。');
    }
    removeProjectTab(projectId);
    setConfirmClose(null);
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
  }

  function dismissMobilePanel(event: React.KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || !mobilePanel ||
        !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    setMobilePanel(null);
    mobileToggle.current?.focus();
  }

  // The shared workspace only opens a tab when the first agent starts.
  // Until then remember just the IDs and resolve them against the user's current projects.
  const pendingKey = `agentmanager-phone-new-projects:${authUser.id}`;
  const [pendingIds, setPendingIds] = useState<string[]>(() => {
    try { return normalizeOrder(JSON.parse(localStorage.getItem(pendingKey) ?? '[]')); }
    catch { return []; }
  });
  const pendingProjects = handset ? pendingIds.flatMap(id => ownedProjects.find(p => p.id === id) ?? []) : [];
  function savePendingProjects(ids: string[]) {
    setPendingIds(ids);
    try {
      if (ids.length) localStorage.setItem(pendingKey, JSON.stringify(ids));
      else localStorage.removeItem(pendingKey);
    } catch { /* Private browsing can disable storage. */ }
  }
  function addPhoneProject(project: Project) {
    queryClient.setQueryData<typeof projectsData>(['projects'], current => {
      if (current?.projects.some(item => item.id === project.id)) return current;
      return { ...current, projects: [{ ...project, agent_catalog: current?.agents }, ...(current?.projects ?? [])] };
    });
    savePendingProjects([project.id, ...pendingProjects.map(item => item.id)]);
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
  }

  const phoneProjects = handset ? projectTabs.flatMap(tab => {
    const project = projects.find(p => p.id === tab.projectId);
    return project ? [{...project, name:tab.customName?.trim() || project.name}] : [];
  }) : [];
  return (
    <WorkspaceSearch.Provider value={searchWorkspace}><div data-home={homeVisible} data-handset={handset} className="workspace-root h-dvh flex flex-col" style={{ background: 'var(--bg-primary)' }}>
      {handset && <PhoneHome userId={authUser.id} openNotification={openNotification} visible={homeVisible} page={phonePage} navigate={navigatePhone}
        onProjectCreated={hasPermission(permissionsQuery.data, 'projects_create', 'write') ? addPhoneProject : undefined}
        onProjectDeleted={id => {
          savePendingProjects(pendingIds.filter(pending => pending !== id));
          removeProjectTab(id);
        }}
        pendingProjects={pendingProjects}
        createAgent={setCreateSessionProjectId} projects={phoneProjects} sessions={sessions} channels={canReadChannels?channelTabs.data?.tabs:undefined} channelLoading={canReadChannels&&channelTabs.isPending} channelError={channelTabs.isError}
        noticeHost={canReadNotices && !homeVisible ? phoneNoticeHost : null}
        activeSessionId={channelsView ? activeChannelConversation?.session_id : phoneSessionId}
        retryNotices={notifications.isError ? () => void notifications.refetch() : undefined}
        notices={canReadNotices ? notifications.data : undefined} state={workspaceState.data?.state}
        loading={(!projectsLoaded && !projectsLoadFailed)||(!sessionsData && !sessionError)||workspaceState.isPending}
        error={projectsLoadFailed||sessionError} openSession={openWorkspaceSession}
        openChannel={(id,chat,note)=>{
          setConversationTarget(note ? {sessionId:note.session_id,focus:{...notificationFocus(note),view:'chat'}} : null);
          activateChannel(id,chat);
        }} search={()=>searchWorkspace('')}
        projectPicker={available=>mobilePanel==='picker' && <SessionTabSwitcher
        projects={openProjectDirectory} activeId={activeProjectId}
        tabs={available.map(project=>({id:project.id,label:project.name,sessions:phoneAgents.get(project.id)}))}
        onClose={()=>setMobilePanel(null)} onSelect={id=>{
          const project=projects.find(item=>item.id===id);
          if(!project)return;
          handleOpenProject(id,project.name);
          setFocusSessionId(`__workspace_picker:${id}`);
        }}/>} />}
      {/* Header */}
      <header
        className="workspace-header flex items-center shrink-0"
        ref={workspaceHeader}
        data-mobile-panel={mobilePanel==='picker'?null:mobilePanel}
        onKeyDown={dismissMobilePanel}
      >
        <div className="workspace-header-primary">
          <h1 className="workspace-brand shrink-0 font-bold" aria-label="Agents">
            <span>Agent</span><span>s</span>
          </h1>
          {mobile && <div className="workspace-mobile-bar">
            {handset && <button type="button" className="phone-return-accessible"
              onClick={phoneBack}>{phonePage==='active'?'返回活跃':phonePage==='super'?'返回 Super Agent':'返回 Agent'}</button>}
            {handset && channelsView ? <button type="button" className="workspace-mobile-project-toggle"
              onClick={phoneBack}><strong>{activeChannelTab?.name || 'Super Agent'}</strong></button> :
              <button ref={mobileToggle} type="button" className="workspace-mobile-project-toggle"
                aria-label="项目导航" aria-description={mobileTitle} aria-expanded={mobileProjectsOpen||mobilePanel==='picker'} aria-controls={handset?undefined:'workspace-navigation'} aria-haspopup={handset?'dialog':undefined}
                onClick={() => setMobilePanel(mobileProjectsOpen ? null : handset?'picker':'projects')}>
                {mobileProjectsOpen ? <><X size={20} />收起</> : <>
                  {!handset && <span>项目 <ChevronDown size={14} /></span>}<strong>{mobileTitle}</strong>
                  {handset && activeProjectId && <PhoneProjectCounts sessions={phoneAgents.get(activeProjectId)??[]}/>}
                </>}
              </button>}
            <div ref={setSessionSwitcherHost} className="workspace-compact-session-host"
              onClick={() => setMobilePanel(null)} />
            {handset ? <>
              {channelsView && activeChannelConversation?.title && activeChannelConversation.title!==activeChannelTab?.name &&
                <button type="button" onClick={phoneBack}><strong>{activeChannelConversation.title}</strong></button>}
              {!homeVisible && authUser.id !== 'local' && <PhoneDailyUsage userId={authUser.id} />}
              {!homeVisible && canReadNotices && <div ref={setPhoneNoticeHost} className="phone-notice-host" />}
            </> : <>
            {canReadChannels && <button type="button" className="workspace-mobile-channels"
              aria-label="切换 superAgent" aria-expanded={mobilePanel === 'channels'} aria-controls="workspace-navigation"
              onClick={() => setMobilePanel('channels')}>
              <span>superAgent <ChevronDown size={14} /></span>
              {channelsView && <strong>{activeChannelConversation?.title || activeChannelTab?.name || '选择会话'}</strong>}
            </button>}
            <button type="button" className="workspace-mobile-more" aria-label="工作区工具"
              aria-expanded={mobileToolsOpen} onClick={() => setMobilePanel(mobileToolsOpen ? null : 'tools')}>
              {mobileToolsOpen ? <X size={22} /> : <Ellipsis size={22} />}
            </button>
            </>}
          </div>}
          <button type="button" className="workspace-subtab-action workspace-project-directory-button"
            aria-label="项目列表" aria-pressed={showProjectDirectory} title="项目列表" onClick={openProjectDirectory}>
            <FolderOpen size={16} aria-hidden="true" />
          </button>
          <button className="workspace-subtab-action" type="button" title="全局搜索 (⌘ / Ctrl + K)" aria-label="全局搜索" aria-keyshortcuts="Meta+k Control+k" onClick={()=>{setMobilePanel(null);searchWorkspace('');}}>
            <Search size={16} aria-hidden/>
          </button>
          <div className="workspace-header-project-tools">
            <div className="workspace-project-toolbar">
              <div role="toolbar" aria-label="项目工具栏" className="workspace-project-tools">
                {lastProject && <button type="button" title="对话" aria-label="对话" aria-pressed={!!activeProjectId}
                  className="workspace-project-tool workspace-global-tool rounded"
                  onClick={() => { activateProject(activeProjectId ?? lastProject.projectId); setFocusSessionId('__workspace_conversation'); }}>
                  <Monitor size={16} aria-hidden="true" />
                </button>}
                {availableTools.map(({ id, title, icon: Icon }) => <button key={id} type="button" title={title} aria-label={title}
                  aria-pressed={activeTool === id} className="workspace-project-tool workspace-global-tool rounded"
                  onPointerEnter={() => prepareWorkspaceTool(id)} onFocus={() => prepareWorkspaceTool(id)}
                  onDragOver={id === 'explorer' ? event => {
                    if (!toolProject || !isFileDrag(event.dataTransfer)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'copy';
                    openWorkspaceTool('explorer');
                  } : undefined}
                  onDrop={id === 'explorer' ? event => {
                    if (!toolProject || !isFileDrag(event.dataTransfer)) return;
                    event.preventDefault();
                    const files = droppedFiles(event.dataTransfer);
                    openWorkspaceTool('explorer');
                    setWorkspaceUpload(previous => ({ projectId: toolProject.id, request: { ...files, key: (previous?.request.key ?? 0) + 1 } }));
                  } : undefined}
                  onClick={() => openWorkspaceTool(id)}><Icon size={16} aria-hidden="true" /></button>)}
              </div>
              <div ref={setProjectToolbarHost} className="workspace-session-tools-host"
                onClick={event => {
                  if ((event.target as Element).closest('.session-pane-switch > button[aria-pressed]')) setMobilePanel(null);
                }} />
            </div>
          </div>
        </div>
        <div className="workspace-header-providers" role="region" aria-label="Agent Provider 状态" tabIndex={0}>
          <NotificationCenter projectIds={phoneProjectIds} userId={authUser.id} onOpen={openNotification} onDetailChange={setNotificationDetailOpen}/>
          <AgentProviderStatuses agents={projectsData?.agents} isAdmin={authUser.role==='admin'} canReadAgents={hasPermission(permissionsQuery.data,'agent_api')} canReadSettings={hasPermission(permissionsQuery.data,'settings')}/>
        </div>
        <div className="workspace-header-tools">
          {hasPermission(permissionsQuery.data, 'monitor') && <ServerResourceIndicator />}
          <div className="workspace-account">
            <button
              onClick={() => { setMobilePanel(null); setPlatformSection('account'); }}
              className="workspace-header-button workspace-header-chip border font-medium transition-colors hover:opacity-80"
              style={{ color: 'var(--text-primary)', borderColor: 'var(--border)' }}
              title="My account"
            >
              <span role="status" aria-label={connected ? 'Connected' : 'Disconnected'} title={connected ? 'Connected' : 'Disconnected · reconnecting'} className="h-1.5 w-1.5 shrink-0 rounded-full" style={{background:connected?'var(--success)':'var(--error)'}} />
              <UserRound className="workspace-account-icon" size={14} aria-hidden="true" />
              <span className="workspace-account-name">{authUser.display_name || authUser.username}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Update available banner */}
      {versionData?.updateAvailable && !updateDismissed && (
        <div
          className="flex items-center justify-between px-4 py-1.5 text-xs shrink-0"
          style={{ background: 'rgba(96, 165, 250, 0.1)', borderBottom: '1px solid rgba(96, 165, 250, 0.2)' }}
        >
          <div className="flex items-center gap-2">
            <ArrowUpCircle className="w-3.5 h-3.5 shrink-0" style={{ color: '#60a5fa' }} />
            <span style={{ color: 'var(--text-secondary)' }}>
              <strong style={{ color: 'var(--text-primary)' }}>Agents v{versionData.latest}</strong>
              {versionData.prerelease && <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ background: 'rgba(250, 204, 21, 0.15)', color: '#facc15' }}>pre-release</span>}
              {' '}is available
              {versionData.name && <span> &mdash; {versionData.name}</span>}
            </span>
            <button
              onClick={() => triggerUpdate()}
              className="px-2 py-0.5 rounded text-[10px] font-medium transition-colors hover:brightness-110"
              style={{ background: 'rgba(96, 165, 250, 0.2)', color: '#60a5fa' }}
            >
              {updateCopied ? 'Copied — paste in terminal!' : 'Copy Update Command'}
            </button>
            {versionData.url && (
              <a
                href={versionData.url}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-0.5 rounded text-[10px] font-medium"
                style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)' }}
              >
                Release Notes
              </a>
            )}
          </div>
          <button
            onClick={() => setUpdateDismissed(true)}
            className="p-0.5 rounded hover:opacity-80"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      <div className="workspace-app-layout" ref={workspaceLayout} data-drawer={mobileProjectsOpen} data-tools={mobileToolsOpen}>
        {handset && <span className="phone-quote-indicator" aria-hidden="true"><Quote size={19} strokeWidth={1.75} fill="currentColor"/></span>}
        {mobileProjectsOpen && <button type="button" className="workspace-drawer-backdrop"
          aria-label="返回当前对话" onClick={() => { setMobilePanel(null); mobileToggle.current?.focus(); }} />}
        <aside id="workspace-navigation" className="workspace-navigation" aria-label="工作区导航"
          onKeyDown={dismissMobilePanel} data-collapsed={sidebarCollapsed} data-mobile-open={mobileProjectsOpen}>
          <button type="button" className="workspace-subtab-action workspace-sidebar-toggle"
            aria-expanded={!sidebarCollapsed} aria-controls="workspace-navigation-content"
            aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
            onClick={() => setSidebarCollapsed(collapsed => !collapsed)}>
            {sidebarCollapsed ? <PanelLeftOpen size={16} aria-hidden="true" /> : <PanelLeftClose size={16} aria-hidden="true" />}
          </button>
          <nav id="workspace-navigation-content" aria-label={channelNavigation ? '渠道导航' : '项目导航'} className="workspace-project-navigation">
            <div className="workspace-project-navigation-header">
              <div role="group" aria-label="工作区视图" className="workspace-view-selector">
                <button type="button" className="workspace-tab-button workspace-tab-standalone rounded"
                  aria-label="Projects" title="Projects"
                  aria-current={!channelNavigation && (mobileProjectsOpen || !showProjectDirectory) ? 'page' : undefined}
                  onClick={showProjects}>
                  <LayoutGrid size={14} aria-hidden="true" />
                  <span>Projects</span>
                </button>
                {canReadChannels && <button type="button" className="workspace-tab-button workspace-tab-standalone rounded"
                  aria-label="SuperAgent" title="SuperAgent"
                  aria-current={channelNavigation ? 'page' : undefined} onClick={showChannels}>
                  <Radio size={14} aria-hidden="true" />
                  <span>SuperAgent</span>
                </button>}
              </div>
              {!mobile && !channelNavigation && projectTabs.length > 0 && <button ref={searchToggle} type="button"
                className="workspace-subtab-action"
                aria-label={searchOpen ? '关闭 agent 搜索' : '搜索 agent'} aria-expanded={searchOpen}
                title={searchOpen ? '关闭 agent 搜索' : '搜索已打开项目中的 agent'}
                onClick={() => setAgentSearch(searchOpen ? null : '')}>
                {searchOpen ? <X size={14} aria-hidden="true" /> : <Search size={14} aria-hidden="true" />}
              </button>}
              {channelNavigation && availableDirectories.length > 0 && <button type="button"
                className="workspace-project-create flex shrink-0 items-center justify-center rounded-md"
                aria-label="添加渠道目录" title="添加渠道目录" onClick={() => setChannelEditor({kind:'directory'})}>
                <Plus size={16} aria-hidden="true" />
              </button>}
            </div>
            {searchOpen && <form className="workspace-session-search" onSubmit={event => {
              event.preventDefault();
              projectList.current?.querySelector<HTMLButtonElement>('button[data-search-match="true"]')?.click();
            }}>
              <input autoFocus={!mobile} type="search" aria-label={mobile ? '搜索项目和 agent' : '搜索 agent'}
                placeholder={mobile ? '搜索项目和 agent' : '搜索已打开项目中的 agent'}
                value={agentSearch ?? ''} onChange={event => setAgentSearch(event.target.value)}
                onKeyDown={event => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (mobile && !agentFilter) setMobilePanel(null);
                  setAgentSearch(null);
                  (mobile ? mobileToggle : searchToggle).current?.focus();
                }} />
            </form>}
            {mobilePanel === 'projects' && projectTabs.length === 0 && <button type="button"
              className="p-4 text-sm text-[var(--accent)]" onClick={openProjectDirectory}>从项目列表打开项目</button>}
            <div ref={projectList} className="workspace-project-tabs" hidden={channelNavigation} data-searching={!!agentFilter}>
              {agentFilter && <div className="workspace-session-empty workspace-search-status" role="status">
                <span>{mobile ? '没有匹配的项目或 agent' : '没有匹配的 agent'}</span>
                <span className="search-pending">正在搜索…</span>
                <span className="search-error">部分 agent 暂时无法加载</span>
              </div>}
              {/* Project tabs */}
              {projectTabs.map((tab) => {
                const tabId = `project-${tab.projectId}`;
                const isActive = activeTab === tabId;
                const expanded = !!agentFilter || projectExpanded(tab.projectId);
                const label = tab.customName?.trim() || tab.projectName;
                const saved = workspaceState.data?.state?.[`project:${tab.projectId}`] as {
                  terminalInstances?: Array<{ id: string }>; hiddenSessionIds?: string[];
                } | undefined;
                const open = openSessionIds[tab.projectId];
                const ids = new Set(open ?? saved?.terminalInstances?.map(({id}) => id));
                const hidden = new Set(saved?.hiddenSessionIds);
                const tabSessions = sessions.filter(session => session.project_id === tab.projectId && !session.tab_closed
                  && (ids.has(session.id) || (!open && isActiveSessionStatus(session.status) && !hidden.has(session.id))));
                const project = projects.find((candidate) => candidate.id === tab.projectId);

                return (
                  <div key={tab.projectId} className="workspace-project-item">
                    <div
                      draggable={!agentFilter && editingTabId !== tab.projectId}
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', tab.projectId);
                        setDraggingProjectTabId(tab.projectId);
                      }}
                      onDragEnd={() => {
                        setDraggingProjectTabId(null);
                        setProjectTabDropTargetId(null);
                      }}
                      className="workspace-tab workspace-project-row group"
                      onContextMenu={project?.owner_id===authUser.id?event=>{event.preventDefault();setNoticeScope({project:tab.projectId})}:undefined}
                      data-active={isActive}
                      onDragOver={(event) => {
                        const source = draggingAgents?.source ?? draggingProjectTabId;
                        if (!source || source === tab.projectId) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        setProjectTabDropTargetId(tab.projectId);
                      }}
                      onDrop={(event) => {
                        event.preventDefault();
                        if (draggingAgents && draggingAgents.source!==tab.projectId) {
                          setAgentMove({...draggingAgents,target:tab.projectId});
                          setDraggingAgents(null);
                        } else reorderProjectTabs(tab.projectId);
                        setDraggingProjectTabId(null);
                        setProjectTabDropTargetId(null);
                      }}
                      style={{
                        outline: projectTabDropTargetId === tab.projectId ? '1px solid var(--accent)' : '1px solid transparent',
                      }}
                    >
                      {!agentFilter && <button
                        type="button"
                        className="workspace-project-disclosure"
                        aria-label={`${expanded ? '收起' : '展开'} ${label} 的 agent`}
                        aria-expanded={expanded}
                        aria-controls={`project-session-branch-${tab.projectId}`}
                        onClick={() => {
                          if (!expanded && !isActive && !visitedProjectIds.has(tab.projectId)) refreshWorkspaceState();
                          setProjectExpanded(tab.projectId, !expanded);
                        }}
                      >
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>}
                      {editingTabId === tab.projectId ? (
                        <div className="workspace-tab-button">
                          <input
                            autoFocus
                            value={editingTabValue}
                            onChange={(e) => setEditingTabValue(e.target.value)}
                            onFocus={(e) => e.target.select()}
                            onBlur={() => {
                              if (skipTabBlurCommitRef.current) { skipTabBlurCommitRef.current = false; return; }
                              commitTabRename(tab.projectId);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                              else if (e.key === 'Escape') { e.preventDefault(); skipTabBlurCommitRef.current = true; cancelTabRename(); }
                            }}
                            className="w-full min-w-0 max-w-[120px] bg-transparent outline-none border-b text-xs font-medium"
                            style={{ color: 'var(--text-primary)', borderColor: 'var(--accent)' }}
                          />
                        </div>
                      ) : (
                        <button
                          data-search-match={projectMatch(tab) || undefined}
                          onClick={() => activateFromNavigation(tab.projectId)}
                          onKeyDown={event=>{if(event.key==='F10'&&event.shiftKey&&project?.owner_id===authUser.id){event.preventDefault();setNoticeScope({project:tab.projectId})}}}
                          aria-current={isActive ? 'page' : undefined}
                          onDoubleClick={() => beginTabRename(tab)}
                          className="workspace-tab-button"
                          title="双击重命名"
                        >
                          <ProjectTabLabel label={label} sessions={tabSessions} fallbackAt={project?.updated_at ?? project?.created_at} />
                          {!!notifications.data?.unread_by_project[tab.projectId]&&<span className="notification-tab-count" aria-label={`${notifications.data.unread_by_project[tab.projectId]} 条未读通知`}>{notifications.data.unread_by_project[tab.projectId]}</span>}
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          closeProjectTab(tab.projectId);
                        }}
                        className="workspace-tab-close"
                        style={{ color: 'var(--text-secondary)' }}
                        title="关闭项目"
                        aria-busy={checkingProjectId === tab.projectId}
                        disabled={checkingProjectId !== null}
                      >
                        {checkingProjectId === tab.projectId
                          ? <Loader2 aria-label="正在检查项目会话" className="w-3 h-3 animate-spin" />
                          : <X className="w-3 h-3" />}
                      </button>
                      <button
                        type="button"
                        className="workspace-subtab-action workspace-project-history"
                        aria-label={`${label} 的会话记录`}
                        title="会话记录"
                        onClick={() => {
                          activateProject(tab.projectId);
                          setFocusSessionId(`__workspace_history:${tab.projectId}`);
                        }}
                      >
                        <Clock size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="workspace-subtab-action workspace-project-create"
                        aria-label={`在 ${label} 新建 agent`}
                        aria-haspopup="dialog"
                        title="新建 agent"
                        disabled={!project || projectOpenModes(project, harnessUrl).length === 0}
                        onClick={() => setCreateSessionProjectId(tab.projectId)}
                      >
                        <Plus size={14} aria-hidden="true" />
                      </button>
                    </div>
                    <ProjectSessionBranch projectId={tab.projectId} expanded={expanded} onHostChange={setSessionNavigationHost} />
                  </div>
                );
              })}
              {otherMatches.map(project => <button type="button" key={project.id}
                className="workspace-unopened-project" data-search-match="true"
                onClick={() => handleOpenProject(project.id, project.name)}>
                <FolderOpen size={17} /><span className="truncate">{project.name}</span>打开
              </button>)}
            </div>
            {channelNavigation && <ChannelNavigation directories={channelDirectories} tabs={channelTabs.data?.tabs ?? []}
              activeTab={activeChannelTab} activeChatId={activeChannelConversation?.id} canWrite={canWriteChannels} canAdd={canAddChannel}
              onAdd={directory => setChannelEditor({kind:'add', directory})} onOpen={activateChannel}
              onRename={canWriteChannels ? renameChannel : undefined}
              canManageConnection={canManageChannel}
              onSettings={tabId => setChannelEditor({kind:'bot', tabId})}
              onBind={tabId => setChannelEditor({kind:'binding', tabId})}
              onDelete={featureAllowed(permissionsQuery.data,'platform_ai','delete') ? (tabId, chat) => {
                deleteChannelChat.reset();
                setChannelToDelete({tabId,id:chat.id,title:chat.title,web:chat.kind === 'web'});
              } : undefined} />}
            {mobileProjectsOpen && <button type="button" className="workspace-drawer-account" aria-label="我的账号"
              onClick={() => { setMobilePanel(null); setPlatformSection('account'); }}>
              <UserRound size={20} /><span className="truncate">{authUser.display_name || authUser.username}</span>
              <Ellipsis size={20} />
            </button>}
          </nav>
        </aside>
        <NavigationResizeHandle layout={workspaceLayout} storageKey={`agentmanager-navigation-width:${authUser.id}`} />

      {/* Keep visited workspaces mounted to preserve conversation state. */}
      <main inert={mobileProjectsOpen} className="workspace-tool-main flex-1 min-w-0 min-h-0 overflow-hidden relative isolate">
        {activeTab === 'home' && (serverHydrated || workspaceState.isError) && (
          <p className="h-full grid place-items-center p-4 text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
            {mobile ? <button type="button" className="p-3 text-sm underline" onClick={openProjectDirectory}>打开项目列表</button>
              : '暂无打开的项目，点击顶部的「项目列表」选择项目。'}
          </p>
        )}
        {(projectDirectoryVisited || showProjectDirectory) && (serverHydrated || workspaceState.isError) && (
          <Activity mode={showProjectDirectory ? 'visible' : 'hidden'}>
            <div className="h-full">
              <ErrorBoundary label="项目列表">
                <Suspense fallback={<div className="h-full" style={{ background: 'var(--bg-primary)' }} />}>
                  <ProjectDashboard ownerId={handset?authUser.id:undefined}
                    onOpenProject={handleOpenProject}
                    onOpenHarness={openHarnessProject}
                    onOpenSession={(projectId, sessionId) => {
                      const project = projects.find((item) => item.id === projectId);
                      if (!project) return;
                      handleOpenProject(projectId, project.name);
                      setFocusSessionId(sessionId);
                    }}
                    projectOrder={projectOrder}
                    onProjectOrderChange={setProjectOrder}
                  />
                </Suspense>
              </ErrorBoundary>
            </div>
          </Activity>
        )}
        {activeChannelTab && <ErrorBoundary key={activeChannelTab.id} label="渠道工作区">
          <Suspense fallback={<div className="h-full" />}><ChannelWorkspace active={!homeVisible} controlsHost={projectToolbarHost} target={conversationTarget} tab={activeChannelTab} selected={activeChannelConversation} canWrite={canWriteChannels} userId={authUser.id}
          onRenameChat={canWriteChannels ? (chatId, name) => renameChannel(activeChannelTab.id, name, chatId) : undefined}
          onEdit={canEditChannelChat ? () => setChannelEditor({kind:'conversation', tabId:activeChannelTab.id, chatId:activeChannelConversation?.id})
            : undefined} /></Suspense>
        </ErrorBoundary>}
        {channelsView && !activeChannelTab && (channelTabs.isError
          ? <PageError message="无法加载渠道列表，请重试。" pending={channelTabs.isFetching} retry={() => void channelTabs.refetch()} />
          : <div className="p-4 text-sm" style={{color:'var(--text-secondary)'}}>
              {channelTabs.isPending ? <p role="status">正在加载渠道…</p> : <><p className="mb-2">还没有 superAgent 或渠道。</p>
                {canReadChannels && <Suspense><ChannelRecords /></Suspense>}</>}
            </div>)}
        {activeTool && !fileTool && <div className="h-full">
          <ErrorBoundary key={activeTool} label={workspaceTools.find(tool => tool.id === activeTool)?.title ?? '工作区工具'}>
            <Suspense fallback={<div role="status" className="p-3 text-xs">正在加载工具…</div>}>
              {WorkspaceToolsPanel ? <WorkspaceToolsPanel tool={activeTool} projects={projects} userId={authUser.id}
                workspaceState={workspaceState.data?.state} channelTabs={channelTabs.data?.tabs} onOpenSession={openWorkspaceSession} />
                : toolsModule.isError ? <div role="alert">工具加载失败 <button onClick={()=>void toolsModule.refetch()}>重试</button></div>
                : <div role="status" className="p-3 text-xs">正在加载工具…</div>}
            </Suspense>
          </ErrorBoundary>
        </div>}
        {fileTool && <div className="workspace-tool-project-bar">
          {toolProject ? <>
            <WorkspaceProjectPicker key={fileTool} projects={ownedProjects} selected={toolProject} onSelect={projectId => {
              setToolProjectId(projectId);
              if (fileTool === 'explorer') revealFileTree(projectId);
            }} />
            {fileTool === 'explorer' && <div ref={setFileToolbarHost} className="workspace-file-controls" role="group" aria-label="文件操作" />}
          </> : <p role="status">{projectsLoadFailed ? '无法加载项目' : projectsLoaded ? '你还没有创建项目' : '正在加载项目…'}</p>}
        </div>}
        {[...mountedProjectTabs, ...projects.filter(project => (toolProjectMounts.has(project.id) || project.id === visibleToolProjectId)
          && !mountedProjectTabs.some(tab => tab.projectId === project.id)).map(project => ({ projectId: project.id, projectName: project.name }))].map((tab) => {
          const tabId = `project-${tab.projectId}`;
          const isActive = activeTab === tabId;
          const workspaceMode = tab.projectId === visibleToolProjectId ? fileTool : undefined;
          const expanded = projectExpanded(tab.projectId);
          const searchOnly = !isActive && !workspaceMode && !expanded && !visitedProjectIds.has(tab.projectId) && !toolProjectMounts.has(tab.projectId);
          if (searchOnly && (!agentFilter || !projectsLoaded)) return null;
          const project = projects.find((p) => p.id === tab.projectId);
          const projectPath = project?.path || '';
          const projectName = tab?.projectName || project?.name || 'Project';

          return (
            <div
              key={tab.projectId}
              className={workspaceMode ? 'workspace-tool-project' : 'h-full'}
              style={{ display: isActive || workspaceMode ? 'block' : 'none' }}
            >
              <ErrorBoundary label={`项目「${projectName}」`}>
                <Suspense fallback={<div className="h-full" style={{ background: 'var(--bg-primary)' }} />}>
                  <ProjectView
                    currentUserId={authUser.id}
                    projectId={tab.projectId}
                    projectPath={projectPath}
                    projectName={projectName}
                    active={(isActive || !!workspaceMode) && !showPlatformCenter && !notificationDetailOpen && !homeVisible}
                    workspaceMode={workspaceMode}
                    fileToolbarHost={workspaceMode === 'explorer' ? fileToolbarHost : undefined}
                    fileTreeReveal={fileTreeReveal?.projectId === tab.projectId ? fileTreeReveal.key : undefined}
                    workspaceUpload={workspaceUpload?.projectId === tab.projectId ? workspaceUpload.request : undefined}
                    onOpenWorkspaceFiles={project?.owner_id === authUser.id ? openWorkspaceFiles : undefined}
                    onDragAgents={authUser.role==='admin' ? dragAgents : undefined}
                    onMoveAgents={authUser.role==='admin' ? setAgentMove : undefined}
                    onActiveSessionChange={handset && isActive ? setPhoneSessionId : undefined}
                    onSessionTabsChanged={searchOnly ? undefined : handleSessionTabsChanged}
                    toolbarHost={isActive ? projectToolbarHost : null}
                    phoneAgents={handset && isActive ? phoneAgents.get(tab.projectId) : undefined}
                    sessionSwitcherHost={isActive ? sessionSwitcherHost : null}
                    sessionNavigationHost={sessionNavigationHosts.get(tab.projectId) ?? null}
                    sessionNavigationExpanded={expanded}
                    navigationFilter={agentFilter}
                    matchProject={projectMatch(tab)}
                    navigationOnly={searchOnly}
                    onActivateProject={activateFromNavigation}
                    conversationTarget={conversationTarget}
                    notificationUnread={notifications.data?.unread_by_session}
                    focusSessionId={isActive ? focusSessionId : null}
                    onFocusSessionHandled={handleFocusSessionHandled}
                    configuredHarnessUrl={harnessUrl}
                    configuredHarnessModel={harnessModelSelection(appSettings?.settings)}
                    focusHarness={isActive && focusHarnessProjectId === tab.projectId}
                    onFocusHarnessHandled={clearHarnessFocus}
                  />
                </Suspense>
              </ErrorBoundary>
            </div>
          );
        })}
      </main>
      </div>

      <Suspense fallback={null}>
        {channelNavigation && channelEditor?.kind === 'directory' && <ChannelDirectoryDialog directories={availableDirectories}
          onClose={() => setChannelEditor(null)} onSave={saveChannelDirectory} />}
        {showChannelSettings && <ChannelSettings key={[channelSettingsMode, editChannelTab?.id, editChannelChat?.id, addChannelDirectory?.id].join(':')}
          mode={channelSettingsMode} tab={editChannelTab} directory={addChannelDirectory}
          chat={editChannelChat} userId={authUser.id}
          canWriteTab={canWriteChannels}
          canManageConnections={channelSettingsMode === 'add' ? !!addChannelDirectory && canAddChannel(addChannelDirectory) : canManageChannel(editChannelTab)}
          canBindOtherUsers={canManageChannels}
          onClose={() => setChannelEditor(null)} onSaved={activateChannel} />}
      </Suspense>

      {channelToDelete && <ConfirmModal title={`删除「${channelToDelete.title}」？`}
        message={channelToDelete.web
          ? '将停止这个 agent，并永久删除它的会话历史、项目订阅和定时任务。'
          : '这条渠道会话的历史和项目订阅将永久删除。关联的 agent 会停止，指向它的定时任务也会删除。'}
        confirmLabel={deleteChannelChat.isPending ? '正在删除…' : channelToDelete.web ? '删除 agent' : '删除会话'} cancelLabel="取消"
        confirmDisabled={deleteChannelChat.isPending}
        onCancel={() => {if (!deleteChannelChat.isPending) setChannelToDelete(null);}}
        onConfirm={() => {if (!deleteChannelChat.isPending) deleteChannelChat.mutate(channelToDelete);}}>
        {deleteChannelChat.error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{deleteChannelChat.error.message}</p>}
      </ConfirmModal>}

      {noticeScope&&<NoticeSettings {...noticeScope} onClose={()=>setNoticeScope(undefined)}/>}
      {agentMove && <MoveAgentsDialog onNotices={()=>{setNoticeScope({project:agentMove.source,ids:agentMove.items.map(a=>a.id)});setAgentMove(null)}} move={agentMove} projects={projects} onClose={()=>setAgentMove(null)}
        onFinish={async (last,target)=>{
          const refresh = [['platform-ai-project-notifications'],['sessions'],['project-sessions',agentMove.source],WORKSPACE_STATE_QUERY_KEY];
          refresh.push(['project-sessions',target]);
          await Promise.all(refresh.map(queryKey=>queryClient.invalidateQueries({queryKey})));
          if (last?.project_id) {
            setProjectExpanded(last.project_id,true);
            openWorkspaceSession(last);
          }
        }}/>}
      {confirmClose && (
        <CloseTabModal
          label={projectTabs.find((t) => t.projectId === confirmClose.projectId)?.projectName || 'Project'}
          sessionCount={confirmClose.count}
          onStop={confirmCloseProject}
          onCancel={() => setConfirmClose(null)}
        />
      )}

      <Suspense fallback={null}>
        {createSessionProject && <ProjectSessionCreateDialog
          key={createSessionProject.id}
          project={createSessionProject}
          phone={handset ? {userId:authUser.id,sessions} : undefined}
          title="新建 agent"
          harnessUrl={harnessUrl}
          onClose={() => setCreateSessionProjectId(null)}
          onSessionCreated={(session) => {
            if(handset)setConversationTarget(null);
            if (handset && pendingIds.includes(createSessionProject.id)) {
              savePendingProjects(pendingIds.filter(id => id !== createSessionProject.id));
              handleOpenProject(createSessionProject.id, createSessionProject.name);
            } else activateProject(createSessionProject.id);
            setProjectExpanded(createSessionProject.id, true);
            setFocusSessionId(session.id);
          }}
          onHarnessOpen={() => {
            setProjectExpanded(createSessionProject.id, true);
            openHarnessProject(createSessionProject.id, createSessionProject.name);
          }}
        />}
      </Suspense>

      <Suspense fallback={null}>
        {platformSection && <PlatformCenter agents={projectsData?.agents} phoneAppearance={phoneAppearance} fromPhoneHome={homeVisible} currentUser={authUser} onLogout={onLogout} initialSection={platformSection} onClose={closePlatformCenter} onOpenSession={(projectId, sessionId) => {
          const project = projects.find((value) => value.id === projectId);
          if (!project) return;
          handleOpenProject(projectId, project.name);
          setFocusSessionId(sessionId);
          closePlatformCenter();
        }} /> }
      </Suspense>
      <ExportTransferOverlay />
      {globalQuery!==null&&<Suspense fallback={null}><GlobalSearch initial={globalQuery} projects={projects} sessions={sessions} user={authUser.id}
        tabs={canReadChannels?channelTabs.data?.tabs:undefined} onClose={()=>searchWorkspace(null)}
        go={({project,session,tab,chat,native,message})=>{
          searchWorkspace(null);
          setAgentSearch(null);
          setConversationTarget(session&&message?{sessionId:session,focus:{messageId:message,nativeId:native??'',view:'chat',requestId:Date.now(),sourceId:'search'}}:null);
          if(project){handleOpenProject(project.id,project.name);setFocusSessionId(session??null)}
          else if(tab)activateChannel(tab,chat);
        }}/></Suspense>}
    </div></WorkspaceSearch.Provider>
  );
}

export default function App() {
  // Fast Refresh preserves mounted query observers. Keep stream updates and
  // session switch receipts on the same client for the life of this root.
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary label={window.location.pathname === '/share' ? '共享对话' : undefined}>
        {window.location.pathname === '/share'
          ? <Suspense fallback={<p role="status" className="p-4 text-sm">正在打开共享对话…</p>}><SharedTabPage /></Suspense>
          : <AuthGate>{(user, logout) => <Dashboard authUser={user} onLogout={logout} />}</AuthGate>}
      </ErrorBoundary>
    </QueryClientProvider>
  );
}

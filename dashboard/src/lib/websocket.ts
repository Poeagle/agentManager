import { applyWorkspaceTabState, WORKSPACE_STATE_QUERY_KEY } from './workspace-state';
import { create } from 'zustand';
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { api, type Event, type Session } from './api';
import { cacheServerResources, SERVER_RESOURCE_QUERY_KEY, type ServerResourceResponse } from './server-resource-cache';
import {cacheSessionRuntimes, switchingLocally, type RuntimeUpdate} from './session-runtime-cache';

let queryClientRef: QueryClient | null = null;
export const DAILY_USAGE_QUERY_KEY = ['daily-user-usage'] as const;
let dailyUsageTimer: ReturnType<typeof setTimeout> | undefined;
const providerTimers=new Map<string,ReturnType<typeof setTimeout>>();
const codexQueryGroups = {
  account: [['agent-weekly-quota', 'codex'], ['codex-reset-credits'], ['codex-engine-balance'], ['claude-balance']],
  insights: [['codex-insights'], ['codex-group-insights'], DAILY_USAGE_QUERY_KEY],
} as const;
type CodexQueryGroup = keyof typeof codexQueryGroups;
const codexRefreshTimers: Partial<Record<CodexQueryGroup, ReturnType<typeof setTimeout>>> = {};

// An invalidated but unobserved result would otherwise render on the next
// open before its replacement arrives. Removing it also cancels late reads.
function discardPrepared(client:QueryClient, queryKey:readonly unknown[]){
  client.removeQueries({queryKey,predicate:q=>q.getObserversCount()===0});
}

// A steady stream of receipts can outpace the read. Finish the current
// snapshot and collapse all intervening notices into one trailing refresh.
const pendingUsageRefresh=new WeakSet<Promise<unknown>>();
function refreshUsage(queryKey:readonly unknown[],discard=false){
  const client=queryClientRef;
  if(!client)return;
  if(discard)discardPrepared(client,queryKey);
  for(const query of client.getQueryCache().findAll({queryKey,type:'active'})){
    // Expanded days follow the calendar's date revisions. Invalidating all
    // of them here would re-fetch closed history on every minute tick.
    if(query.meta?.publishedDetail)continue;
    const pending=query.promise;
    if(!pending||query.state.fetchStatus!=='fetching'||pendingUsageRefresh.has(pending))continue;
    pendingUsageRefresh.add(pending);
    const refresh=()=>{
      if(queryClientRef!==client||!query.isActive()||client.getQueryCache().get(query.queryHash)!==query)return;
      void client.invalidateQueries({queryKey:query.queryKey,exact:true,
        refetchType:focusManager.isFocused()?'active':'none'},{cancelRefetch:false});
    };
    void pending.then(refresh,refresh);
  }
  void client.invalidateQueries({queryKey,predicate:q=>!q.meta?.publishedDetail,refetchType:focusManager.isFocused()?'active':'none'},{cancelRefetch:false});
}

function refreshDailyUsage(userId?: string) {
  refreshUsage(userId ? [...DAILY_USAGE_QUERY_KEY,userId] : DAILY_USAGE_QUERY_KEY,true);
}

function refreshCodexQueries(group: CodexQueryGroup) {
  clearTimeout(codexRefreshTimers[group]);
  delete codexRefreshTimers[group];
  for (const queryKey of codexQueryGroups[group]) {
    if(group==='insights'){
      refreshUsage(queryKey,queryKey===DAILY_USAGE_QUERY_KEY);
      continue;
    }
    void queryClientRef?.cancelQueries({ queryKey });
    void queryClientRef?.invalidateQueries({ queryKey });
  }
}

function scheduleCodexRefresh(group: CodexQueryGroup) {
  // Combine updates from accounts collected together without postponing the refresh.
  codexRefreshTimers[group] ??= setTimeout(() => refreshCodexQueries(group), 50);
}

let knowledgeCardsTimer: ReturnType<typeof setTimeout> | undefined;
const knowledgeTabs = new Set<string>();
const knowledgeProjects = new Set<string>();
let refreshAllKnowledgeCards = false;

// Keep the first observation immediate. The active chat receives every event
// directly, while bursts from a workspace restore update each list once more.
const pendingRuntimes: RuntimeUpdate[] = [];
let runtimeTimer: ReturnType<typeof setTimeout> | undefined;

function flushRuntimes() {
  clearTimeout(runtimeTimer);
  runtimeTimer = undefined;
  const updates = pendingRuntimes.splice(0);
  if (queryClientRef && updates.length) cacheSessionRuntimes(queryClientRef, updates);
}

function publishRuntime(update: RuntimeUpdate) {
  if (!queryClientRef) return;
  if (runtimeTimer === undefined) {
    runtimeTimer = setTimeout(flushRuntimes, 16);
    cacheSessionRuntimes(queryClientRef, [update]);
  } else {
    pendingRuntimes.push(update);
    if (pendingRuntimes.length >= 256) flushRuntimes();
  }
}

export function setQueryClient(qc: QueryClient) {
  clearTimeout(runtimeTimer);
  runtimeTimer = undefined;
  pendingRuntimes.length = 0;
  for(const timer of providerTimers.values())clearTimeout(timer);
  providerTimers.clear();
  clearKnowledgeCardsRefresh();
  clearTimeout(dailyUsageTimer);
  dailyUsageTimer = undefined;
  for (const group of ['account', 'insights'] as const) {
    clearTimeout(codexRefreshTimers[group]);
    delete codexRefreshTimers[group];
  }
  queryClientRef = qc;
}

export interface LiveSessionState {
  processState: 'busy' | 'idle' | 'waiting_for_input';
  promptType: 'choice' | 'confirmation' | 'text' | null;
  isPermission: boolean;
  at: number;
}

interface StreamState {
  events: Event[];
  connected: boolean;
  // Live per-session process-state, pushed via the `session.state` stream message.
  // Drives the tab signal lights without polling or refetching the sessions list.
  liveStates: Record<string, LiveSessionState>;
  activityAt: Record<string, number>;
  addEvent: (event: Event) => void;
  setLiveState: (sessionId: string, state: LiveSessionState) => void;
  setActivity: (sessionId: string, at: number) => void;
  setConnected: (connected: boolean) => void;
  clearEvents: () => void;
}

export const useStreamStore = create<StreamState>((set) => ({
  events: [],
  connected: false,
  liveStates: {},
  activityAt: {},
  addEvent: (event) =>
    set((state) => ({
      events: [event, ...state.events].slice(0, 500), // Keep last 500
    })),
  setLiveState: (sessionId, live) =>
    set((state) => ({
      liveStates: { ...state.liveStates, [sessionId]: live },
    })),
  setActivity: (sessionId, at) =>
    set((state) => (state.activityAt[sessionId] ?? 0) >= at
      ? state
      : { activityAt: { ...state.activityAt, [sessionId]: at } }),
  setConnected: (connected) => set({ connected, liveStates: {} }),
  clearEvents: () => set({ events: [] }),
}));

const logReaders = new Set<(run?:string, stage?:number)=>void>();
export function watchProgramLogs(reader:(run?:string, stage?:number)=>void) {
  logReaders.add(reader);
  return () => { logReaders.delete(reader); };
}

let ws: WebSocket | null = null;
let lastMessageAt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogInstalled = false;
const rowUpdates = new Set(['conversation_new','session.final','session.title','session.identity','session.environment','session_resume','session_reconnect','session_reload']);

async function refreshSessionRow(client:QueryClient,id:string,projectId?:string,switching=false) {
  const lists = client.getQueriesData<{sessions:Session[]}>({predicate: query =>
    query.queryKey[0]==='sessions' || query.queryKey[0]==='project-sessions' && (!projectId || query.queryKey[1]===projectId),
  });
  // A first read has no row to patch. Discard a response captured before
  // the switch, and restart only those lists still awaiting initial data.
  if (switching) for (const [queryKey,data] of lists) {
    if (data || client.getQueryState(queryKey)?.fetchStatus!=='fetching') continue;
    const filter={queryKey,exact:true};
    void client.cancelQueries(filter);
    void client.invalidateQueries(filter);
  }
  const cached=lists.filter(([,data])=>data?.sessions.some(session=>session.id===id));
  if (!cached.length) return;
  // Switch events may carry just the session ID. Preserve the workspace
  // projection when replacing an already visible project row.
  const workspace = cached.find(([key])=>key[0]==='project-sessions' && key.length===2);
  if (!projectId && typeof workspace?.[0][1]==='string') projectId=workspace[0][1];
  const view = cached.some(([key]) => key[2] === 'previews') ? undefined
    : projectId && workspace ? 'workspace' : 'summary';
  const includeUsage = cached.some(([key]) => key[2] === 'summary');
  const queryKey = ['workspace-session-update', id];
  // Cancel an older read that may have started before this event.
  await client.cancelQueries({queryKey,exact:true});
  const {sessions:[row]} = await client.fetchQuery({
    queryKey,
    queryFn:({signal})=>includeUsage
      ? api.sessions.list(undefined,projectId,signal,view,id,true)
      : api.sessions.list(undefined,projectId,signal,view,id),
    staleTime:0,
    gcTime:0,
    retry:false,
  });
  for (const [key] of cached) {
    client.setQueryData<{sessions:Session[]}>(key, previous=>{
      const index = previous?.sessions.findIndex(session=>session.id===id) ?? -1;
      if (!previous || index < 0) return previous;
      const sessions = [...previous.sessions];
      if (!row) sessions.splice(index,1);
      else {
        const {recorded_usage, ...session} = row;
        sessions[index] = key[2] === 'summary' ? {...session, recorded_usage} : session;
      }
      return {...previous,sessions};
    }, { updatedAt: client.getQueryState(key)?.dataUpdatedAt });
  }
}

// The server sends a heartbeat every ~25s. If nothing arrives for this long the
// socket is treated as silently dead (e.g. an idle tunnel dropped it without a
// close frame) and recycled.
const STALE_MS = 60_000;
const lifecycleEvents = new Set([
  'session_start', 'session_end', 'session_resume', 'session_reconnect',
  'session_reload', 'session_adopt', 'conversation_new', 'session.memory_cleanup', 'session.lifecycle',
  'session.identity', 'session.started', 'session.ended', 'session.completed', 'session.environment',
  'session.access.changed',
]);

function refreshSessionLists(client: QueryClient, cancelInFlight: boolean, projectId?: string) {
  for (const queryKey of [['sessions'], projectId ? ['project-sessions', projectId] : ['project-sessions']]) {
    // An in-flight initial read may have captured the row before this event.
    if (cancelInFlight) void client.cancelQueries({ queryKey });
    void client.invalidateQueries({ queryKey });
  }
}

function refreshScheduledTasks(client: QueryClient, pushed = false) {
  // The editor reconciles all lists on settlement, including failed writes.
  // A check-only mutation has no such refresh. Run events must still arrive.
  const saving = pushed && client.isMutating({
    mutationKey: ['scheduled-task-save'], predicate: m => m.state.variables === false,
  });
  for (const queryKey of [['scheduled-tasks'], ['scheduled-task-runs']]) {
    if (saving && queryKey[0] === 'scheduled-tasks') continue;
    void client.cancelQueries({ queryKey });
    void client.invalidateQueries({ queryKey });
  }
}

function clearKnowledgeCardsRefresh() {
  clearTimeout(knowledgeCardsTimer);
  knowledgeCardsTimer = undefined;
  knowledgeTabs.clear();
  knowledgeProjects.clear();
  refreshAllKnowledgeCards = false;
}

function refreshTabKnowledgeChanges(client: QueryClient, affected?: (key: readonly unknown[]) => boolean) {
  const filter = { queryKey: ['tab-knowledge-changes'], predicate: (query: { queryKey: readonly unknown[] }) =>
    !affected || affected(query.queryKey) };
  // The first list request may still be returning the state before the save.
  void client.cancelQueries(filter);
  void client.invalidateQueries(filter);
}

function scheduleKnowledgeCardsRefresh(target: { tabId?: string; projectId?: string }) {
  if (target.tabId) knowledgeTabs.add(target.tabId);
  else if (target.projectId) knowledgeProjects.add(target.projectId);
  else refreshAllKnowledgeCards = true;
  if (knowledgeCardsTimer) return;
  knowledgeCardsTimer = setTimeout(() => {
    const all = refreshAllKnowledgeCards;
    const tabs = new Set(knowledgeTabs);
    const projects = new Set(knowledgeProjects);
    clearKnowledgeCardsRefresh();
    if (queryClientRef) refreshTabKnowledgeChanges(queryClientRef, key =>
      all || tabs.has(String(key[1])) || projects.has(String(key[3])));
  }, 25);
}

let reconnectAttempt = 0;
function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(3000, 500 * 2 ** reconnectAttempt) + Math.floor(Math.random() * 250);
  reconnectAttempt = Math.min(3, reconnectAttempt + 1);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectStream();
  }, delay);
}

/** Reconnect if the socket is missing/closed, or recycle it if it's gone stale. */
function ensureFresh() {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    connectStream();
  } else if (ws.readyState === WebSocket.OPEN && Date.now() - lastMessageAt > STALE_MS) {
    try { ws.close(); } catch { /* noop */ } // onclose schedules the reconnect
  }
}

function installWatchdog() {
  if (watchdogInstalled || typeof window === 'undefined') return;
  watchdogInstalled = true;
  // Catch silent drops even while the tab sits idle.
  setInterval(ensureFresh, 20_000);
  // Reconnect promptly when the user returns to the tab or the network is back —
  // these are exactly the moments a tunnel-dropped socket needs recovering.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') ensureFresh();
  });
  window.addEventListener('online', ensureFresh);
}

export function connectStream() {
  installWatchdog();

  // Already connected or connecting — nothing to do.
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  // Drop any half-dead socket before opening a new one.
  if (ws) { try { ws.onclose = null; ws.onerror = null; ws.close(); } catch { /* noop */ } ws = null; }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${protocol}//${window.location.host}/api/stream`;

  ws = new WebSocket(url);
  lastMessageAt = Date.now();

  ws.onopen = () => {
    reconnectAttempt = 0;
    lastMessageAt = Date.now();
    useStreamStore.getState().setConnected(true);
    for (const reader of logReaders) reader();
    void queryClientRef?.invalidateQueries({ queryKey: SERVER_RESOURCE_QUERY_KEY });
    void queryClientRef?.invalidateQueries({ queryKey: ['notifications'] });
    if (queryClientRef) refreshScheduledTasks(queryClientRef);
    clearKnowledgeCardsRefresh();
    if (queryClientRef) refreshTabKnowledgeChanges(queryClientRef);
    void queryClientRef?.invalidateQueries({ queryKey: ['session-feedback'] });
    void queryClientRef?.invalidateQueries({ queryKey: ['session-feedback-detail'] });
    void queryClientRef?.invalidateQueries({ queryKey: ['tab-knowledge-change'] });
    if(queryClientRef)for(const key of ['shared-knowledge','skill-library','skills']){
      discardPrepared(queryClientRef,[key]);
      void queryClientRef.invalidateQueries({queryKey:[key]});
    }
    void queryClientRef?.invalidateQueries({ queryKey: ['conversation-controls'] });
    void queryClientRef?.invalidateQueries({ queryKey: ['tab-usage'] });
    refreshCodexQueries('account');
    refreshCodexQueries('insights');
    clearTimeout(dailyUsageTimer);
    dailyUsageTimer = undefined;
    refreshDailyUsage();
    if (queryClientRef) refreshSessionLists(queryClientRef, true);
    void queryClientRef?.invalidateQueries({ queryKey: ['native-agent-children'] });
    void queryClientRef?.invalidateQueries({
      queryKey: WORKSPACE_STATE_QUERY_KEY, predicate: query => query.state.status === 'error',
    });
  };

  ws.onmessage = (msg) => {
    lastMessageAt = Date.now();
    try {
      const event = JSON.parse(msg.data);

      // Heartbeat / handshake frames are keepalive only — nothing to render.
      if (event.type === 'ping' || event.type === 'connected') return;
      if (event.type === 'codex.account-status.updated') {
        scheduleCodexRefresh('account');
        return;
      }
      if (event.type === 'codex.insights.updated') {
        scheduleCodexRefresh('insights');
        return;
      }
      if(event.type==='provider.usage.updated'){
        const {agent,environment}=JSON.parse(event.data||'{}');
        if(agent==='claude'&&typeof environment==='string'&&!providerTimers.has(environment)){
          providerTimers.set(environment,setTimeout(()=>{
            providerTimers.delete(environment);
            const queryKey=['claude-insights',environment];
            void queryClientRef?.cancelQueries({queryKey});
            void queryClientRef?.invalidateQueries({queryKey,refetchType:focusManager.isFocused()?'active':'none'});
          },1500));
        }
        return;
      }
      if (event.type === 'user.daily-usage') {
        const {user_id: userId} = JSON.parse(event.data || '{}');
        if (typeof userId === 'string' && !dailyUsageTimer) dailyUsageTimer = setTimeout(() => {
          dailyUsageTimer = undefined;
          refreshDailyUsage(userId);
        }, 1500);
        return;
      }
      if(event.type==='notification.changed'){
        void queryClientRef?.invalidateQueries({queryKey:['notifications']});return;
      }
      if (event.type === 'program-log.changed') {
        const {run_id, stage} = JSON.parse(event.data);
        for (const reader of logReaders) reader(run_id,stage);
        return;
      }
      if (event.type === 'scheduled-task.changed') {
        if (queryClientRef) refreshScheduledTasks(queryClientRef, true);
        return;
      }
      if (event.type === 'feedback.changed' && event.session_id) {
        const queryKey = ['session-feedback', event.session_id];
        void queryClientRef?.cancelQueries({ queryKey });
        void queryClientRef?.invalidateQueries({ queryKey });
        void queryClientRef?.invalidateQueries({ queryKey: ['session-feedback-detail', event.session_id] });
        return;
      }
      if(event.type==='knowledge.changed' && event.session_id){
        scheduleKnowledgeCardsRefresh({ tabId: event.session_id });
        void queryClientRef?.invalidateQueries({ queryKey: ['tab-knowledge-change'] });
        return;
      }
      if (event.type === 'knowledge.published') {
        const data = JSON.parse(event.data || '{}');
        const projectId = data.scope === 'project' || data.scope === 'private-project' ? data.project_id : undefined;
        scheduleKnowledgeCardsRefresh({ projectId });
        const queryKey = projectId ? ['shared-knowledge', projectId] : ['shared-knowledge'];
        if (queryClientRef) {
          discardPrepared(queryClientRef,queryKey);
          void queryClientRef.cancelQueries({queryKey});
          void queryClientRef.invalidateQueries({queryKey});
        }
        if (data.kind !== 'memory') {
          if(queryClientRef)discardPrepared(queryClientRef,['skill-library']);
          void queryClientRef?.invalidateQueries({ queryKey: ['skill-library'] });
          void queryClientRef?.invalidateQueries({ queryKey: ['skill-package'], predicate: query =>
            typeof query.queryKey[2] === 'string' && new URLSearchParams(query.queryKey[2].split('?')[1]).has('owner_id') });
        }
        return;
      }
      if (event.type === 'session.record-deletion') {
        const client = queryClientRef;
        if (!client) return;
        const { state, project_pending: projectPending } = JSON.parse(event.data || '{}');
        if (!event.session_id || !['deleted', 'failed'].includes(state) || typeof projectPending !== 'boolean') {
          // Older workers report only the user and session. Refresh until those workers are upgraded.
          void client.invalidateQueries({ queryKey: ['project-sessions'] });
          void client.invalidateQueries({ queryKey: ['sessions'] });
          void client.invalidateQueries({ queryKey: ['admin-monitor'] });
          return;
        }
        const id: string = event.session_id;
        const keys = typeof event.project_id === 'string'
          ? [['project-sessions', event.project_id], ['sessions']]
          : [['sessions']];
        for (const queryKey of keys) {
          for (const [key, cached] of client.getQueriesData<{ sessions: Session[] }>({ queryKey })) {
            if (!cached?.sessions.some(session => session.id === id)) continue;
            // A response captured before the deletion cannot replace this result.
            void client.cancelQueries({ queryKey: key, exact: true });
            client.setQueryData<{ sessions: Session[] }>(key, current => current && ({
              ...current,
              sessions: state === 'deleted'
                ? current.sessions.filter(session => session.id !== id)
                : current.sessions.map(session => session.id === id ? { ...session, record_deletion: 'failed' } : session),
            }));
          }
          if (!projectPending) void client.invalidateQueries({ queryKey });
        }
        if (state === 'deleted') {
          client.removeQueries({ queryKey: ['session-record', id], exact: true });
        }
        if (!projectPending) void client.invalidateQueries({ queryKey: ['admin-monitor'] });
        return;
      }
      if (event.type === 'session.controls' && event.session_id) {
        void queryClientRef?.invalidateQueries({ queryKey: ['conversation-controls', event.session_id], exact: true });
        return;
      }
      if(event.type==='session.native-children' && event.session_id){
        void queryClientRef?.invalidateQueries({queryKey:['native-agent-children',event.session_id]});return;
      }
      if(event.type==='session.environment'&&event.session_id){
        void queryClientRef?.invalidateQueries({queryKey:['conversation-controls',event.session_id],exact:true});
        void queryClientRef?.invalidateQueries({queryKey:['session-environments',event.session_id],exact:true});
      }
      if(event.type==='session.tab-usage'&&event.session_id){
        void queryClientRef?.invalidateQueries({queryKey:['tab-usage',event.session_id],exact:true});
        void queryClientRef?.invalidateQueries({queryKey:['conversation-usage-intervals',event.session_id]});
        return;
      }
      if(event.type==='session.retry')return;
      if(event.type==='session.runtime'&&event.session_id){
        const {runtime}=JSON.parse(event.data||'{}');if(!runtime?.session_id||!runtime.observed_at)return;
        publishRuntime({id:event.session_id,runtime});
        window.dispatchEvent(new CustomEvent('agentmanager:session-runtime',{detail:{sessionId:event.session_id,runtime}}));return;
      }

      if (event.type === 'server.resources') {
        const data = event.data ? JSON.parse(event.data) as ServerResourceResponse : null;
        if (queryClientRef && data?.server_resources) cacheServerResources(queryClientRef, data);
        return;
      }

      // Live process-state: update the per-session map directly. This is a
      // high-frequency, ephemeral signal — keep it out of the event feed and
      // don't trigger a sessions refetch.
      if (event.type === 'session.state') {
        if (event.session_id) {
          let d: { processState?: 'busy' | 'idle' | 'waiting_for_input'; promptType?: 'choice' | 'confirmation' | 'text' | null; isPermission?: boolean; lastActivity?: number } = {};
          try { d = event.data ? JSON.parse(event.data) : {}; } catch { /* ignore malformed state payload */ }
          if (Number.isFinite(d.lastActivity)) useStreamStore.getState().setActivity(event.session_id, Number(d.lastActivity));
          if (d.processState) {
            useStreamStore.getState().setLiveState(event.session_id, {
              processState: d.processState,
              promptType: d.promptType ?? null,
              isPermission: !!d.isPermission,
              at: Date.now(),
            });
            queryClientRef?.invalidateQueries({ queryKey: ['admin-monitor'] });
          }
        }
        return;
      }

      if (event.type === 'session.activity') {
        if (event.session_id) {
          let d: { lastActivity?: number } = {};
          try { d = event.data ? JSON.parse(event.data) : {}; } catch { /* ignore malformed activity payload */ }
          if (Number.isFinite(d.lastActivity)) useStreamStore.getState().setActivity(event.session_id, Number(d.lastActivity));
        }
        return;
      }

      if (event.type === 'user.tab_state') {
        let detail: Record<string, unknown> = {};
        try { detail = event.data ? JSON.parse(event.data) : {}; } catch { /* ignore malformed tab payload */ }
        applyWorkspaceTabState(queryClientRef, detail);
        queryClientRef?.invalidateQueries({ queryKey: ['admin-monitor'] });
        if (detail.action === 'delete' || detail.action === 'move') {
          queryClientRef?.invalidateQueries({ queryKey: ['sessions'] });
          queryClientRef?.invalidateQueries({ queryKey: detail.projectId ? ['project-sessions',detail.projectId] : ['project-sessions'] });
        }
        return;
      }

      if (event.type === 'rbac.changed') {
        for (const key of ['skills','skill-library','skill-package','shared-knowledge','daily-user-usage'])
          void queryClientRef?.resetQueries({queryKey:[key]});
        void queryClientRef?.invalidateQueries({queryKey:['notifications']});
        for (const key of ['rbac-me', 'rbac-roles', 'rbac-assignable-roles', 'user-features', 'user-engine-access', 'auth-status', 'users', 'projects', 'project-access', 'session-access']) {
          void queryClientRef?.invalidateQueries({ queryKey: [key] });
        }
        return;
      }

      if(event.type==='project.access.changed'){
        const client=queryClientRef;
        if(client){
          if(event.project_id){
            for(const key of ['skills','shared-knowledge'])
              void client.resetQueries({queryKey:[key,event.project_id]});
          }
          void client.invalidateQueries({queryKey:['projects']});
          void client.invalidateQueries({queryKey:['project-access',event.project_id]});
          refreshSessionLists(client,true,event.project_id);
        }
        return;
      }
      if(event.type==='session.access.changed'&&event.session_id){
        void queryClientRef?.invalidateQueries({queryKey:['session-access',event.session_id]});
      }

      useStreamStore.getState().addEvent(event);
      const lifecycleChanged = lifecycleEvents.has(event.type);
      const rowChanged = rowUpdates.has(event.type);
      if (!lifecycleChanged && !rowChanged) return;
      if (lifecycleChanged || rowChanged) flushRuntimes();
      if (lifecycleChanged && event.session_id) {
        useStreamStore.setState((state) => {
          if (!state.liveStates[event.session_id]) return state;
          const states = { ...state.liveStates };
          delete states[event.session_id];
          return { liveStates: states };
        });
      }
      const client = queryClientRef;
      if (!client) return;
      const localSwitch = event.session_id && switchingLocally(client, event.session_id) &&
        (event.type === 'session.lifecycle' || event.type === 'session_resume' || event.type === 'conversation_new');
      if (!localSwitch && rowChanged && event.session_id) {
        void refreshSessionRow(client, event.session_id, event.project_id, event.type==='conversation_new').catch(() => {
          // A later event or reconnect reconciles a failed read.
        });
      } else if (!localSwitch && lifecycleChanged) {
        refreshSessionLists(client, true, event.project_id);
      }
      if (event.session_id) {
        const filter = { queryKey: ['session-record', event.session_id], exact: true };
        if (lifecycleChanged) void client.cancelQueries(filter);
        void client.invalidateQueries(filter);
      }
      void client.invalidateQueries({ queryKey: ['admin-monitor'] });
    } catch {
      // Ignore parse errors
    }
  };

  ws.onclose = () => {
    flushRuntimes();
    useStreamStore.getState().setConnected(false);
    ws = null;
    scheduleReconnect();
  };

  ws.onerror = () => {
    try { ws?.close(); } catch { /* noop */ }
  };
}

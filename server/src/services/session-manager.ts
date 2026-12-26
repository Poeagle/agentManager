import {stopSessionRuntimeWatch} from './session-runtime-watch.js';
import {userInfo as hostUserInfo} from 'os';
import {isManagedAgentActive,attachManagedAgent,detachManagedAgent} from './agents/host.js';
import {storeAgentNativeId} from './agents/identity-store.js';
import {agentForSession,getAgent,agentDescriptors} from './agents/index.js';
import {checkProjectMove, finishProjectMove, type ProjectMove} from './project-move.js';
import {canTransferTo, prepareEngineHistory, saveEngineHistory, type EngineTransfer} from './engine-transfer.js';
import {
  canHandoffSessionAccount,canReplaceAgentConversation,presentAgentSession,saveManagedKnowledgeContext,sessionAgentContext,
  sessionAgentHost,sessionHandoffTargets,sessionPlatformTools,sessionWorkspacePath,trySessionHandoffTargets,
} from './agents/session.js';
import {runtimeNames} from './runtime-namespace.js';
import {fork,execFile,execFileSync,spawn,type ChildProcess} from 'child_process';
import {promisify} from 'util';
import {createRequire} from 'module';
import {readFile,readdirSync,readFileSync,writeFileSync as fsWriteFileSync,existsSync,appendFileSync,unlinkSync} from 'fs';
import {join,dirname,resolve} from 'path';
import {homedir} from 'os';
import {fileURLToPath} from 'url';
import {getDb} from '../db/index.js';
import {insertEvent,broadcastEphemeral} from './event-store.js';
import {config} from '../config.js';
import {getSetting} from '../routes/settings.js';
import {nanoid} from 'nanoid';
import type {WebSocket} from 'ws';
import {getOrCreateTracker,getTracker,removeTracker,recoverFromBuffer} from './session-state.js';
import {inaccessibleProjectPaths,readOnlyProjectPaths,isAdmin,sessionAccessChanged,userCanUseSessionTool,userCanUseToolForProject} from '../auth.js';
import {withPreparingConversation} from './agent-docs.js';
import {tmuxCursorRestoreSequence} from '../lib/terminal-cursor.js';
import {tmuxClientArgs} from '../lib/terminal-environment.js';

import {snapshotConversation,activateFreshConversation,restoreConversationSnapshot} from './conversation-history.js';
import {captureTabConversationMemory,finishTabConversation,removeTabConversationMemory,transferTabConversationMemory} from './tab-conversation-memory.js';
import {retainDeletedChildUsage,retainTabUsage} from './session-tab-usage.js';
import {completeSessionRecordArchive,enqueueRecipientClosures,enqueueSessionRecordDeletion,sessionRecordArchiveState,sessionRecordArchiveTarget,sessionRecordDeletion,sessionRecordDeletionState} from './session-record-deletion.js';
import {hasEnabledScheduledTasks, removeSessionTabs, scheduledTabCloseConflict} from './session-tabs.js';
import {beginSessionAction,flushSessionFactsBeforeDelete, recordSessionBinding} from './session-statistics.js';
import {assertEnvironmentUse,canControlEnvironment} from './agents/environment-access.js';
import {AgentAccountHandoffError,AgentSubmissionError} from './agents/submission.js';


import {cliTypeFromArgv,nativeConversationId} from './session-identity.js';
import {procTree,procArgs} from './agents/process.js';

const nodeRequire = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = nodeRequire('@xterm/headless') as { Terminal: any };
const { SerializeAddon } = nodeRequire('@xterm/addon-serialize') as { SerializeAddon: any };

const execFileAsync = promisify(execFile);
const readFileAsync = promisify(readFile);

const TIMING_LOG = process.env.AGENTMANAGER_TIMING_LOG?.trim() || null;
function tlog(s: string): void {
  if (!TIMING_LOG) return;
  try { appendFileSync(TIMING_LOG, `[${new Date().toISOString()}] ${s}\n`); } catch {}
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/* ================================================================
   Restart storm detection & session spawn guard
   ================================================================ */

const restartLogPath = () => join(dirname(config.dbPath), 'restart-timestamps.json');
/** Max server starts within RESTART_WINDOW_MS before we skip auto-resume */
const RESTART_STORM_THRESHOLD = 3;
const RESTART_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
/** Max concurrent active sessions (workers). Generous to allow power users. */
const MAX_ACTIVE_SESSIONS = 30;
/** Max sessions to auto-reconnect concurrently (prevents thundering herd) */
const RECONNECT_BATCH_SIZE = 5;
/** Max times a single session can be auto-resumed before giving up */
const MAX_SESSION_RESUMES = 3;
export const PROCESS_BEARING_SESSION_STATUSES = new Set([
  'pending',
  'launching',
  'running',
  'detached',
  'released',
]);

export function sessionStatusMayHaveProcess(status: string): boolean {
  return PROCESS_BEARING_SESSION_STATUSES.has(status);
}

export function shouldDetachSessionOnShutdown(
  useTmux: boolean,
  useDtach: boolean,
  externalSocket?: string,
): boolean {
  return useTmux || useDtach || !!externalSocket;
}

export function markSessionCancelledIfProcessBearing(sessionId: string): boolean {
  const db = getDb();
  const result = db.prepare(`
    UPDATE sessions SET status = 'cancelled', completed_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND status IN ('pending', 'launching', 'running', 'detached', 'released')
  `).run(sessionId);
  if (result.changes > 0) {
    stopSessionRuntimeWatch(sessionId);
    broadcastSessionLifecycle(sessionId);
    return true;
  }
  const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as { status: string } | undefined;
  return row?.status === 'cancelled';
}

export function broadcastSessionLifecycle(sessionId: string): void {
  const row = getDb().prepare('SELECT project_id FROM sessions WHERE id = ?').get(sessionId) as { project_id: string | null } | undefined;
  if (row) broadcastEphemeral({ type: 'session.lifecycle', session_id: sessionId, project_id: row.project_id ?? undefined });
}

function recordServerStart(): void {
  let timestamps: number[] = [];
  try {
    timestamps = JSON.parse(readFileSync(restartLogPath(), 'utf-8'));
  } catch { /* first run or corrupt */ }
  const now = Date.now();
  timestamps.push(now);
  // Keep only timestamps within the window
  timestamps = timestamps.filter(ts => now - ts < RESTART_WINDOW_MS);
  try { fsWriteFileSync(restartLogPath(), JSON.stringify(timestamps)); } catch {}
}

function isRestartStorm(): boolean {
  let timestamps: number[] = [];
  try {
    timestamps = JSON.parse(readFileSync(restartLogPath(), 'utf-8'));
  } catch { return false; }
  const now = Date.now();
  const recent = timestamps.filter(ts => now - ts < RESTART_WINDOW_MS);
  return recent.length >= RESTART_STORM_THRESHOLD;
}

/**
 * Check if spawning another session would exceed the active session cap.
 * Returns true if the spawn should be blocked.
 */
export function isAtSessionLimit(): boolean {
  return activeSessions.size >= MAX_ACTIVE_SESSIONS;
}

/** Path to the PTY worker script — resolved relative to this file */
const WORKER_SCRIPT = join(__dirname, 'pty-worker.js');
/** For tsx dev mode, use the .ts source directly */
const WORKER_SCRIPT_TS = join(__dirname, 'pty-worker.ts');

function getWorkerScript(): string {
  // In dev (tsx), use .ts source. In production (compiled), use .js.
  if (existsSync(WORKER_SCRIPT)) return WORKER_SCRIPT;
  return WORKER_SCRIPT_TS;
}

/* ================================================================
   OpenClaw system event push — notify the main session of significant
   session lifecycle events. Fire-and-forget, concise messages only.
   ================================================================ */

function pushSystemEvent(text: string): void {
  execFile('openclaw', ['system', 'event', '--text', text, '--mode', 'now'], (err) => {
    if (err) {
      // OpenClaw may not be running — silently ignore
    }
  });
}

export interface Session {
  private_knowledge_state?: string;
  agent_environment_id?: string | null;
  agent_session_host?: 'terminal' | 'managed' | null;
  can_recover_on_open?: boolean;
  id: string;
  project_id: string | null;
  task: string;
  status: string;
  pid: number | null;
  mode: 'session' | 'terminal' | null;
  created_by_user_id: string | null;
  parent_session_id?: string | null;
  claude_session_id: string | null;
  codex_session_id: string | null;
  cli_type?: string;
  agent_id?:string|null;native_session_id?:string|null;agent?:import('./agents/types.js').AgentDescriptor;
  started_at: string | null;
  completed_at: string | null;
  exit_code: number | null;
  created_at: string;
  updated_at: string;
  terminal_cols: number | null;
  terminal_rows: number | null;
}

interface ActiveSession {
  auxiliary?: boolean;
  worker: ChildProcess;
  businessReady: boolean;
  lifecycleReady: Promise<void>;
  resolveLifecycleReady: () => void;
  rejectLifecycleReady: (error: Error) => void;
  subscribers: Set<WebSocket>;
  seq: number; // monotonic counter for pty_output rows
  cols: number; // last known terminal column width
  rows: number; // last known terminal row height
  task: string; // 'Terminal' for plain shells, task description for session
  cliType?: string; // Registered terminal agent identifier
  externalSocket?: string; // external dtach socket (adopted sessions)
  replayBuffer: string[];  // ring buffer of recent output chunks for instant replay
  replayBytes: number;     // total bytes in replayBuffer
  displaySeq: number; // monotonic cursor for the browser-facing attached stream
  displayReplay: Array<{ seq: number; data: string }>;
  displayReplayBytes: number;
  wsPendingData: string | null; // batched WS output waiting to be sent
  wsPendingCursor: number | null;
  wsFlushTimer: ReturnType<typeof setTimeout> | null;
}

const activeSessions = new Map<string, ActiveSession>();
const sessionRecoveryPromises = new Map<string, Promise<boolean>>();
const sessionLifecyclePromises = new Map<string, Promise<unknown>>();
const purgingSessionRecords = new Set<string>();
const cancelledSessionLifecycles = new Set<string>();
type SessionLifecycleListener = (active: boolean) => void;
const sessionLifecycleListeners = new Map<string, Set<SessionLifecycleListener>>();

// Keep every WebSocket frame bounded and disconnect clients that cannot drain.
// 64K UTF-16 code units are at most ~256KB of UTF-8 payload.
const MAX_WS_OUTPUT_CHARS = 64 * 1024;
const MAX_WS_BUFFERED_BYTES = 1024 * 1024;
const MAX_DISPLAY_REPLAY_BYTES = 4 * 1024 * 1024;
const MAX_DISPLAY_REPLAY_FRAMES = 4000;

function sendTerminalOutput(ws: WebSocket, sessionId: string, data: string, cursor?: number): boolean {
  if (data.length === 0) {
    try {
      ws.send(JSON.stringify({ type: 'output', sessionId, data: '', ...(cursor !== undefined ? { cursor } : {}) }));
      return true;
    } catch {
      return false;
    }
  }
  for (let offset = 0; offset < data.length; offset += MAX_WS_OUTPUT_CHARS) {
    if (ws.readyState !== 1) return false;
    const chunk = data.slice(offset, offset + MAX_WS_OUTPUT_CHARS);
    if (ws.bufferedAmount + Buffer.byteLength(chunk) > MAX_WS_BUFFERED_BYTES) {
      try { ws.close(1013, 'Terminal client is too slow'); } catch { /* already closed */ }
      return false;
    }
    try {
      const isLastChunk = offset + MAX_WS_OUTPUT_CHARS >= data.length;
      ws.send(JSON.stringify({
        type: 'output',
        sessionId,
        data: chunk,
        ...(isLastChunk && cursor !== undefined ? { cursor } : {}),
      }));
    } catch {
      return false;
    }
  }
  return true;
}

function flushWebSocketOutput(sessionId: string, active: ActiveSession): void {
  if (active.wsFlushTimer) clearTimeout(active.wsFlushTimer);
  active.wsFlushTimer = null;
  const data = active.wsPendingData;
  const cursor = active.wsPendingCursor;
  active.wsPendingData = null;
  active.wsPendingCursor = null;
  if (!data) return;
  for (const ws of active.subscribers) {
    if (!sendTerminalOutput(ws, sessionId, data, cursor ?? undefined)) active.subscribers.delete(ws);
  }
}

function queueWebSocketOutput(sessionId: string, active: ActiveSession, data: string, cursor: number): void {
  // Flush full chunks immediately so the main-process batch itself is bounded.
  active.wsPendingData = (active.wsPendingData || '') + data;
  active.wsPendingCursor = cursor;
  while ((active.wsPendingData?.length || 0) >= MAX_WS_OUTPUT_CHARS) {
    const pending: string = active.wsPendingData ?? '';
    const chunk = pending.slice(0, MAX_WS_OUTPUT_CHARS);
    active.wsPendingData = pending.slice(MAX_WS_OUTPUT_CHARS) || null;
    const chunkCursor = active.wsPendingData ? undefined : active.wsPendingCursor ?? undefined;
    if (!active.wsPendingData) active.wsPendingCursor = null;
    for (const ws of active.subscribers) {
      if (!sendTerminalOutput(ws, sessionId, chunk, chunkCursor)) active.subscribers.delete(ws);
    }
  }
  if (!active.wsFlushTimer && active.wsPendingData) {
    active.wsFlushTimer = setTimeout(() => {
      if (activeSessions.get(sessionId) === active) flushWebSocketOutput(sessionId, active);
    }, 16);
  }
}

export function sensitiveHostPathsForSandbox(dbPath: string, userHome: string, codexSocket?:string): string[] {
  return [
    dirname(resolve(dbPath)),
    `-${join(userHome, '.ssh')}`,
    `-${join(userHome, '.gnupg')}`,
    `-${join(userHome, '.aws')}`,
    `-${join(userHome, '.kube')}`,
    `-${join(userHome, '.config', 'gh')}`,
    `-${join(userHome, '.netrc')}`,
    `-${join(userHome, '.npmrc')}`,
    ...(codexSocket?[`-${dirname(resolve(codexSocket))}`]:[]),
  ];
}

function hostUserHome():string{try{return hostUserInfo().homedir;}catch{return homedir();}}

function workerSandboxPolicy(createdByUserId: string | null | undefined): {
  inaccessiblePaths: string[];
  readOnlyPaths: string[];
  sandboxRequired: boolean;
} {
  if (!createdByUserId || isAdmin(createdByUserId)) {
    return { inaccessiblePaths: [],readOnlyPaths:[], sandboxRequired: false };
  }
  return {
    inaccessiblePaths: [...new Set([
      ...inaccessibleProjectPaths(createdByUserId),
      ...sensitiveHostPathsForSandbox(config.dbPath,hostUserHome(),process.env.AGENTMANAGER_CODEX_STREAM_SOCKET),
      ...sensitiveHostPathsForSandbox(config.dbPath, homedir(),process.env.AGENTMANAGER_CODEX_STREAM_SOCKET),
    ])],
    readOnlyPaths:readOnlyProjectPaths(createdByUserId),
    sandboxRequired: true,
  };
}

function clearWebSocketOutput(active: ActiveSession): void {
  if (active.wsFlushTimer) clearTimeout(active.wsFlushTimer);
  active.wsFlushTimer = null;
  active.wsPendingData = null;
  active.wsPendingCursor = null;
}

/** Serialize worker creation for one session. Concurrent callers wait for the
 * same operation instead of forking competing PTY workers. */
function runSessionLifecycle<T>(
  sessionId: string,
  operation: () => Promise<T>,
  afterExisting: () => T,
): Promise<T> {
  if (isSessionRecordDeleting(sessionId)) return Promise.resolve(afterExisting());
  const existing = sessionLifecyclePromises.get(sessionId);
  if (existing) return existing.then(afterExisting);

  cancelledSessionLifecycles.delete(sessionId);
  const promise = Promise.resolve().then(operation);
  sessionLifecyclePromises.set(sessionId, promise);
  return promise.finally(() => {
    if (sessionLifecyclePromises.get(sessionId) === promise) {
      sessionLifecyclePromises.delete(sessionId);
      cancelledSessionLifecycles.delete(sessionId);
      notifySessionLifecycleListeners(sessionId, isSessionActive(sessionId));
    }
  });
}

function rejectCancelledLifecycle(sessionId: string, worker: ChildProcess): void {
  if (!cancelledSessionLifecycles.has(sessionId)) return;
  try { worker.kill('SIGKILL'); } catch { /* worker already exited */ }
  throw new Error('Session was cancelled while its PTY worker was starting');
}

function notifySessionLifecycleListeners(sessionId: string, active: boolean): void {
  const listeners = sessionLifecycleListeners.get(sessionId);
  if (!listeners) return;
  sessionLifecycleListeners.delete(sessionId);
  for (const listener of listeners) {
    try { listener(active); } catch { /* isolate websocket listeners */ }
  }
}

/** Wait for an in-flight spawn/reconnect, if any. Used by concurrent WebSocket
 * attaches that lost the pending-spawn race. */
export async function waitForSessionLifecycle(sessionId: string): Promise<boolean> {
  const existing = sessionLifecyclePromises.get(sessionId);
  if (existing) {
    try { await existing; } catch { return false; }
  }
  return isSessionActive(sessionId);
}

/* Pending spawns: sessions created via REST API that await terminal dimensions
   from the first WebSocket connection before actually starting. */
interface PendingSpawn {
  projectPath: string;
  task: string;
  mode: 'session' | 'terminal' | 'adopt';
  projectId?: string;
  socketPath?: string;  // for adopt mode
  cliType?: string;
}
const pendingSpawns = new Map<string, PendingSpawn>();

/** Subscribe once to completion of a pending spawn/reconnect lifecycle. The
 * returned cleanup must be called when the waiting socket closes. */
export function subscribeSessionLifecycle(
  sessionId: string,
  listener: SessionLifecycleListener,
): () => void {
  let subscribed = true;
  const invoke = (active: boolean) => {
    if (!subscribed) return;
    subscribed = false;
    listener(active);
  };

  let listeners = sessionLifecycleListeners.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    sessionLifecycleListeners.set(sessionId, listeners);
  }
  listeners.add(invoke);

  // Re-check after registering so completion cannot be lost between the
  // route's pending-spawn check and this subscription.
  if (isSessionActive(sessionId)) {
    listeners.delete(invoke);
    if (listeners.size === 0) sessionLifecycleListeners.delete(sessionId);
    queueMicrotask(() => invoke(true));
  } else if (!pendingSpawns.has(sessionId) && !sessionLifecyclePromises.has(sessionId)) {
    listeners.delete(invoke);
    if (listeners.size === 0) sessionLifecycleListeners.delete(sessionId);
    queueMicrotask(() => invoke(false));
  }

  return () => {
    if (!subscribed) return;
    subscribed = false;
    const current = sessionLifecycleListeners.get(sessionId);
    current?.delete(invoke);
    if (current?.size === 0) sessionLifecycleListeners.delete(sessionId);
  };
}

export {codexBindingPath,watchCodexSessionBinding} from './agents/codex/binding.js';

/* ================================================================
   Plain-terminal CLI identity detection

   A user can start `claude` or `codex` manually inside a Terminal tab. Those
   launches bypass the managed command builders above, so monitor the terminal's
   foreground process tree and dynamically bind the same AgentManager session
   row to the native CLI conversation.
   ================================================================ */

interface DetectedCliIdentity {
  cliType: string;
  nativeId: string;
  pid: number;
}

const terminalCliMonitorTimers = new Map<string, ReturnType<typeof setTimeout>>();
const terminalCliMonitorIdentities = new Map<string, DetectedCliIdentity>();

function findCliProcess(rootPid: number): { pid: number; cliType: string; args: string[] } | null {
  // Breadth-first order chooses the top-level CLI, not one of its descendants
  // such as codex-code-mode-host.
  for (const pid of procTree(rootPid)) {
    const args = procArgs(pid);
    const cliType = cliTypeFromArgv(args);
    if (cliType) return { pid, cliType, args };
  }
  return null;
}

async function terminalRootPid(sessionId: string, allowStoredPid = true): Promise<number | null> {
  if (config.useTmux) {
    try {
      const { stdout } = await execFileAsync('tmux', [
        '-L', TMUX_SERVER, 'display-message', '-p', '-t', tmuxSessionName(sessionId), '#{pane_pid}',
      ], { encoding: 'utf8', timeout: 2_000 });
      const pid = parseInt(stdout.trim(), 10);
      if (pid > 0) return pid;
    } catch { /* fall through */ }
  }
  if (config.useDtach) {
    try {
      const { stdout } = await execFileAsync('fuser', [dtachSocket(sessionId)], { encoding: 'utf8', timeout: 2_000 });
      const pid = stdout.trim().split(/\s+/).map(Number).find((value) => value > 0);
      if (pid) return pid;
    } catch { /* fall through */ }
  }
  if (!allowStoredPid) {
    const worker = activeSessions.get(sessionId)?.worker;
    return worker?.exitCode === null && worker.signalCode === null ? worker.pid ?? null : null;
  }
  try {
    const row = getDb().prepare('SELECT pid FROM sessions WHERE id = ?').get(sessionId) as { pid: number | null } | undefined;
    return row?.pid && row.pid > 0 ? row.pid : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the process that owns a session's actual terminal workload.
 * For tmux this is the pane shell (not the short-lived attach client); for
 * direct sessions it uses the current worker when one is tracked.
 * Used by the administrator resource monitor.
 */
export async function getSessionProcessRootPid(sessionId: string): Promise<number | null> {
  return terminalRootPid(sessionId, false);
}

/** Fresh process check before routing natural-language input to a terminal tab. */
export async function getLiveWorkAgent(sessionId: string): Promise<string | null> {
  // A managed stream can be active with no PTY. Only a ready terminal
  // worker can own a pane, dtach socket or child CLI for this session.
  if (!activeSessions.get(sessionId)?.businessReady) return null;
  const rootPid = await terminalRootPid(sessionId);
  return rootPid ? findCliProcess(rootPid)?.cliType || null : null;
}

function persistTerminalCliIdentity(sessionId: string, identity: DetectedCliIdentity): void {
  const db = getDb();
  const row = db.prepare(`
    SELECT * FROM sessions WHERE id = ?
  `).get(sessionId) as Session | undefined;
  if (!row || row.task !== 'Terminal') return;
  const oldNativeId = nativeConversationId(row);
  if (row.cli_type === identity.cliType && oldNativeId === identity.nativeId) return;

  const adapter=getAgent(identity.cliType);
  const context=sessionAgentContext({...row,id:sessionId,agent_id:identity.cliType,cli_type:identity.cliType});
  db.transaction(()=>{
    if(oldNativeId)retainTabUsage(row);
    storeAgentNativeId(context.session as import('./agents/types.js').AgentSession&{id:string},identity.nativeId);
  })();
  void adapter.lifecycle.bind(context,identity.nativeId).catch(()=>{});

  const active = activeSessions.get(sessionId);
  if (active) active.cliType = identity.cliType;
  insertEvent({
    session_id: sessionId,
    project_id: row.project_id || undefined,
    type: 'session.identity',
    data: { cliType: identity.cliType, nativeSessionId: identity.nativeId, source: 'terminal-process', pid: identity.pid },
  });
  console.log(`  Bound Terminal ${sessionId} to ${identity.cliType} conversation ${identity.nativeId}`);
}

async function inspectTerminalCli(sessionId: string, projectPath: string): Promise<void> {
  const rootPid = await terminalRootPid(sessionId);
  if (!rootPid) return;
  const cli = findCliProcess(rootPid);
  if (!cli) {
    terminalCliMonitorIdentities.delete(sessionId);
    return;
  }
  const previous = terminalCliMonitorIdentities.get(sessionId);
  if (previous?.pid === cli.pid && previous.cliType === cli.cliType) return;
  const context=sessionAgentContext({...getSession(sessionId)!,agent_id:cli.cliType,cli_type:cli.cliType},{projectPath});
  const nativeId=await getAgent(cli.cliType).identity.discoverTerminal?.(context,cli.pid,cli.args);
  if (!nativeId) return;
  const identity = { ...cli, nativeId };
  persistTerminalCliIdentity(sessionId, identity);
  terminalCliMonitorIdentities.set(sessionId, identity);
}

function stopTerminalCliMonitor(sessionId: string): void {
  const timer = terminalCliMonitorTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  terminalCliMonitorTimers.delete(sessionId);
  terminalCliMonitorIdentities.delete(sessionId);
}

function startTerminalCliMonitor(sessionId: string, projectPath: string): void {
  if (terminalCliMonitorTimers.has(sessionId)) return;
  const tick = async () => {
    if (!activeSessions.has(sessionId)) {
      stopTerminalCliMonitor(sessionId);
      return;
    }
    try { await inspectTerminalCli(sessionId, projectPath); } catch { /* retry */ }
    if (!activeSessions.has(sessionId)) {
      stopTerminalCliMonitor(sessionId);
      return;
    }
    const timer = setTimeout(tick, 1000);
    timer.unref();
    terminalCliMonitorTimers.set(sessionId, timer);
  };
  const timer = setTimeout(tick, 250);
  timer.unref();
  terminalCliMonitorTimers.set(sessionId, timer);
}

export function registerPendingSpawn(sessionId: string, info: PendingSpawn): void {
  pendingSpawns.set(sessionId, info);
}

export function getPendingSpawn(sessionId: string): PendingSpawn | undefined {
  return pendingSpawns.get(sessionId);
}

export function consumePendingSpawn(sessionId: string): PendingSpawn | undefined {
  const info = pendingSpawns.get(sessionId);
  if (info) pendingSpawns.delete(sessionId);
  return info;
}

/* ================================================================
   SQLite-backed PTY output storage (replaces in-memory buffer)
   ================================================================ */

import type Database from 'better-sqlite3';
let _insertStmt: Database.Statement | null = null;
function getInsertStmt(): Database.Statement {
  if (!_insertStmt) {
    _insertStmt = getDb().prepare(
      'INSERT OR IGNORE INTO pty_output (session_id, seq, data) VALUES (?, ?, ?)'
    );
  }
  return _insertStmt;
}

export interface PendingPtyInsert {
  sessionId: string;
  seq: number;
  data: string;
}

/** Byte-bounded per-session batches. Failed commits leave this buffer intact;
 * explicit cancellation can discard exactly one session without affecting the
 * accounting for other terminals. */
export class PendingPtyInsertBuffer {
  private batches = new Map<string, PendingPtyInsert[]>();
  private bytes = 0;

  constructor(readonly maxBytes: number) {}

  enqueue(row: PendingPtyInsert): boolean {
    const bytes = Buffer.byteLength(row.data);
    if (bytes > this.maxBytes - this.bytes) return false;
    let batch = this.batches.get(row.sessionId);
    if (!batch) {
      batch = [];
      this.batches.set(row.sessionId, batch);
    }
    batch.push(row);
    this.bytes += bytes;
    return true;
  }

  discard(sessionId: string): void {
    const batch = this.batches.get(sessionId);
    if (!batch) return;
    for (const row of batch) this.bytes -= Buffer.byteLength(row.data);
    this.batches.delete(sessionId);
  }

  coalesced(): PendingPtyInsert[] {
    const rows: PendingPtyInsert[] = [];
    for (const [sessionId, batch] of this.batches) {
      let output: PendingPtyInsert | null = null;
      for (const row of batch) {
        // Resize/control markers are ordering boundaries. Combining across one
        // would turn the marker into ordinary output and corrupt replay.
        if (row.data.charCodeAt(0) === 0) {
          if (output) rows.push(output);
          output = null;
          rows.push(row);
        } else if (output) {
          output = { sessionId, seq: row.seq, data: output.data + row.data };
        } else {
          output = { ...row };
        }
      }
      if (output) rows.push(output);
    }
    return rows;
  }

  clear(): void {
    this.batches.clear();
    this.bytes = 0;
  }

  has(sessionId: string): boolean { return this.batches.has(sessionId); }
  get size(): number { return this.batches.size; }
  get byteLength(): number { return this.bytes; }
}

export function commitPendingPtyInserts(
  buffer: PendingPtyInsertBuffer,
  commit: (rows: PendingPtyInsert[]) => void,
): boolean {
  const rows = buffer.coalesced();
  if (rows.length === 0) {
    buffer.clear();
    return true;
  }
  try {
    commit(rows);
    buffer.clear();
    return true;
  } catch {
    return false;
  }
}

// Batch insert buffer: accumulate chunks and flush every 250ms.
const MAX_PENDING_INSERT_BYTES = 16 * 1024 * 1024;
const pendingInserts = new PendingPtyInsertBuffer(MAX_PENDING_INSERT_BYTES);
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let lastPendingInsertWarning = 0;
const PTY_FLUSH_RETRY_MS = 1000;
const sessionReplayFinalizers = new Map<string, Promise<void>>();

// Maximum rows to keep per session in pty_output (prevents unbounded growth)
const MAX_PTY_ROWS_PER_SESSION = 2000;
// Maximum number of ended-session final-screen snapshots to retain.
const MAX_SESSION_SNAPSHOTS = 200;
let pruneCounter = 0;

function queuePtyInsert(sessionId: string, seq: number, data: string): void {
  if (!pendingInserts.enqueue({ sessionId, seq, data })) {
    const now = Date.now();
    if (now - lastPendingInsertWarning > 10_000) {
      lastPendingInsertWarning = now;
      console.error(`PTY output persistence queue reached ${MAX_PENDING_INSERT_BYTES} bytes; dropping replay-only data until SQLite recovers`);
    }
    return;
  }

  if (!flushTimer) {
    flushTimer = setTimeout(flushPtyInserts, 250);
  }
}

function flushPtyInserts(): boolean {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  let db;
  let stmt: Database.Statement;
  try {
    db = getDb();
    stmt = getInsertStmt();
  } catch (err) {
    console.error('Failed to prepare pty_output flush:', err);
    if (!flushTimer) flushTimer = setTimeout(flushPtyInserts, PTY_FLUSH_RETRY_MS);
    return false;
  }

  const committed = commitPendingPtyInserts(pendingInserts, (rows) => {
    db.transaction(() => {
      for (const row of rows) {
        stmt.run(row.sessionId, row.seq, row.data);
      }
    })();
  });
  if (!committed) {
    console.error('Failed to flush pty_output inserts');
    // Keep the bounded queue and retry even if no further PTY data arrives.
    if (!flushTimer) flushTimer = setTimeout(flushPtyInserts, PTY_FLUSH_RETRY_MS);
    return false;
  }

  // Prune old rows every ~240 flushes (~60s) as a safety net.
  // Primary cleanup happens immediately on session kill/exit and at startup.
  pruneCounter++;
  if (pruneCounter >= 240) {
    pruneCounter = 0;
    prunePtyOutput();
  }
  return true;
}

function discardPendingPtyOutput(sessionId: string): void {
  pendingInserts.discard(sessionId);
  if (pendingInserts.size === 0 && flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

export async function finalizeReplayThroughSeq(
  maxSeq: number,
  capture: (maxSeq: number) => Promise<boolean>,
  remove: (maxSeq: number) => void,
): Promise<boolean> {
  if (!(await capture(maxSeq))) return false;
  remove(maxSeq);
  return true;
}

function finalizeSessionReplayAfterExit(sessionId: string, cols: number, rows: number): Promise<void> {
  const existing = sessionReplayFinalizers.get(sessionId);
  if (existing) return existing;

  const finalizer = (async () => {
    while (pendingInserts.has(sessionId) && !flushPtyInserts()) {
      await new Promise<void>((resolvePromise) => {
        const retry = setTimeout(resolvePromise, PTY_FLUSH_RETRY_MS + 10);
        retry.unref();
      });
    }
    const maxSeq = (getDb().prepare(
      'SELECT MAX(seq) AS maxSeq FROM pty_output WHERE session_id = ?',
    ).get(sessionId) as { maxSeq: number | null }).maxSeq;
    if (maxSeq == null) return;
    let finalized = false;
    while (!finalized) {
      finalized = await finalizeReplayThroughSeq(
        maxSeq,
        (boundary) => captureFinalSnapshot(sessionId, cols, rows, boundary),
        (boundary) => {
          getDb().prepare('DELETE FROM pty_output WHERE session_id = ? AND seq <= ?')
            .run(sessionId, boundary);
        },
      );
      if (!finalized) {
        await new Promise<void>((resolvePromise) => {
          const retry = setTimeout(resolvePromise, PTY_FLUSH_RETRY_MS);
          retry.unref();
        });
      }
    }
  })().finally(() => {
    if (sessionReplayFinalizers.get(sessionId) === finalizer) {
      sessionReplayFinalizers.delete(sessionId);
    }
  });
  sessionReplayFinalizers.set(sessionId, finalizer);
  return finalizer;
}

export async function waitForSessionReplayFinalization(sessionId: string): Promise<void> {
  const finalizer = sessionReplayFinalizers.get(sessionId);
  if (finalizer) await finalizer;
}

/** Synchronously drain queued PTY output. Graceful shutdown calls this before
 * exiting so the final sub-250ms output batch is not silently lost. */
export function flushPendingPtyOutput(): boolean {
  if (pendingInserts.size === 0) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    return true;
  }
  return flushPtyInserts();
}

export async function flushPendingPtyOutputWithRetry(
  attempts = 4,
  retryDelayMs = 250,
  flush: () => boolean = flushPendingPtyOutput,
): Promise<boolean> {
  const count = Math.max(1, Math.floor(attempts));
  for (let attempt = 1; attempt <= count; attempt++) {
    try {
      if (flush()) return true;
    } catch (err) {
      if (attempt === count) {
        console.error('Final PTY output flush failed:', err);
      }
    }
    if (attempt < count) {
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, retryDelayMs));
    }
  }
  return false;
}

/** Delete old pty_output rows beyond the per-session cap */
function prunePtyOutput(): void {
  try {
    const db = getDb();
    // For active sessions, keep only the last MAX_PTY_ROWS_PER_SESSION rows
    db.prepare(`
      DELETE FROM pty_output WHERE rowid IN (
        SELECT p.rowid FROM pty_output p
        JOIN sessions s ON p.session_id = s.id
        WHERE s.status IN ('running', 'detached')
        AND p.seq <= (
          SELECT MAX(p2.seq) - ? FROM pty_output p2 WHERE p2.session_id = p.session_id
        )
      )
    `).run(MAX_PTY_ROWS_PER_SESSION);
  } catch (err) {
    console.error('Failed to prune pty_output:', err);
  }
}

/** Read last N chunks from SQLite for a session, ordered by seq */
function readRecentOutput(sessionId: string, limit: number): string[] {
  const db = getDb();
  const rows = db.prepare(
    'SELECT data FROM pty_output WHERE session_id = ? ORDER BY seq DESC LIMIT ?'
  ).all(sessionId, limit) as { data: string }[];
  // Reverse so they're in chronological order
  return rows.reverse().map(r => r.data);
}

/**
 * Render stored pipe-pane output through a HeadlessTerminal + SerializeAddon.
 * Returns a serialized string that can be written to an xterm.js terminal to
 * perfectly restore the visual state. Handles resize markers so the headless
 * terminal dimensions match the original session at each point.
 */
async function serializeSessionOutput(
  sessionId: string,
  cols: number,
  rows: number,
  opts?: { serializeScrollback?: number; maxSeq?: number },
): Promise<string | null> {
  const db = getDb();
  // Read up to 5000 chunks (enough for most sessions, caps processing time)
  const dbRows = opts?.maxSeq == null
    ? db.prepare(
      'SELECT data FROM pty_output WHERE session_id = ? ORDER BY seq ASC LIMIT 5000',
    ).all(sessionId) as { data: string }[]
    : db.prepare(
      'SELECT data FROM pty_output WHERE session_id = ? AND seq <= ? ORDER BY seq ASC LIMIT 5000',
    ).all(sessionId, opts.maxSeq) as { data: string }[];
  if (dbRows.length === 0) return null;

  // Find first resize marker for initial dimensions
  let initCols = cols;
  let initRows = rows;
  for (const row of dbRows) {
    if (row.data.startsWith(RESIZE_MARKER)) {
      const parts = row.data.slice(RESIZE_MARKER.length).split(',');
      initCols = parseInt(parts[0], 10) || cols;
      initRows = parseInt(parts[1], 10) || rows;
      break;
    }
  }

  const term = new HeadlessTerminal({
    cols: initCols,
    rows: initRows,
    scrollback: 10000,
    reflowCursorLine: true,
    allowProposedApi: true,
  });
  const serializeAddon = new SerializeAddon();
  term.loadAddon(serializeAddon);

  // Process chunks in batches with async write callbacks (HeadlessTerminal
  // has an internal write queue that needs to drain for large data volumes).
  const MAX_BATCH = 512 * 1024;
  await new Promise<void>((resolve) => {
    let idx = 0;

    function processNext() {
      let batchData = '';
      while (idx < dbRows.length) {
        const row = dbRows[idx];
        if (row.data.startsWith(RESIZE_MARKER)) {
          if (batchData) { term.write(batchData); batchData = ''; }
          const parts = row.data.slice(RESIZE_MARKER.length).split(',');
          const newCols = parseInt(parts[0], 10);
          const newRows = parseInt(parts[1], 10);
          if (newCols > 0 && newRows > 0) term.resize(newCols, newRows);
          idx++;
          continue;
        }
        // Skip null-byte prefixed entries (other markers)
        if (row.data.charCodeAt(0) === 0) { idx++; continue; }
        batchData += row.data;
        idx++;
        if (batchData.length >= MAX_BATCH) {
          term.write(batchData, () => processNext());
          return;
        }
      }
      term.write(batchData, () => resolve());
    }

    processNext();
  });

  // Resize to the target dimensions before serializing
  if (term.cols !== cols || term.rows !== rows) {
    term.resize(cols, rows);
  }

  const result = opts?.serializeScrollback != null
    ? serializeAddon.serialize({ scrollback: opts.serializeScrollback })
    : serializeAddon.serialize();
  term.dispose();

  // Strip trailing blank lines (headless terminal captures all visible rows)
  const lines = result.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].replace(/\x1b\[[0-9;]*m/g, '').trim() === '') {
    lines.pop();
  }
  // Convert \n → \r\n for xterm.js (bare \n = LF-only → staircase)
  const cleaned = lines.join('\r\n');
  return cleaned || null;
}

/**
 * Capture a bounded final-screen snapshot of a session's terminal — rendered
 * from its stored pty_output — into session_snapshots. Called right before the
 * replay data is deleted at session end, so an ended session can later be
 * reopened and restored to how it looked when it closed. Bounded scrollback
 * keeps the stored string small; the total number of snapshots is capped.
 */
export async function captureFinalSnapshot(
  sessionId: string,
  cols?: number,
  rows?: number,
  maxSeq?: number,
): Promise<boolean> {
  try {
    const db = getDb();
    let c = cols;
    let r = rows;
    if (!c || !r) {
      const s = db.prepare('SELECT terminal_cols, terminal_rows FROM sessions WHERE id = ?').get(sessionId) as
        | { terminal_cols?: number; terminal_rows?: number }
        | undefined;
      c = s?.terminal_cols || 120;
      r = s?.terminal_rows || 40;
    }
    const rendered = await serializeSessionOutput(sessionId, c, r, { serializeScrollback: 1000, maxSeq });
    if (!rendered) return true; // no renderable replay data left
    db.prepare(`
      INSERT OR REPLACE INTO session_snapshots (session_id, cols, rows, rendered, created_at)
      VALUES (?, ?, ?, ?, datetime('now'))
    `).run(sessionId, c, r, rendered);
    // Bound total snapshots — keep only the most recent ones.
    db.prepare(`
      DELETE FROM session_snapshots WHERE session_id IN (
        SELECT session_id FROM session_snapshots ORDER BY created_at DESC LIMIT -1 OFFSET ?
      )
    `).run(MAX_SESSION_SNAPSHOTS);
    return true;
  } catch (err) {
    console.error('Failed to capture final snapshot for', sessionId, err);
    return false;
  }
}

/** The stored final-screen snapshot for an ended session, or null. */
export function getSessionSnapshot(sessionId: string): { rendered: string; cols: number; rows: number } | null {
  try {
    const row = getDb().prepare(
      'SELECT rendered, cols, rows FROM session_snapshots WHERE session_id = ?'
    ).get(sessionId) as { rendered: string; cols: number; rows: number } | undefined;
    return row || null;
  } catch { return null; }
}

/** Paginated output query: chunks before a given seq (or from the end if no before) */
export function querySessionOutput(
  sessionId: string,
  opts: { before?: number; limit: number }
): { chunks: { seq: number; data: string }[]; hasMore: boolean; oldestSeq: number | null } {
  const db = getDb();
  const limit = Math.min(opts.limit, 500000);

  let rows: { seq: number; data: string }[];
  if (opts.before != null) {
    rows = db.prepare(
      'SELECT seq, data FROM pty_output WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?'
    ).all(sessionId, opts.before, limit + 1) as { seq: number; data: string }[];
  } else {
    rows = db.prepare(
      'SELECT seq, data FROM pty_output WHERE session_id = ? ORDER BY seq DESC LIMIT ?'
    ).all(sessionId, limit + 1) as { seq: number; data: string }[];
  }

  const hasMore = rows.length > limit;
  if (hasMore) rows = rows.slice(0, limit);

  // Reverse to chronological order
  rows.reverse();

  return {
    chunks: rows,
    hasMore,
    oldestSeq: rows.length > 0 ? rows[0].seq : null,
  };
}

/** Query output chunks after a given seq cursor (for incremental polling) */
export function querySessionOutputSince(
  sessionId: string,
  opts: { since?: number; limit: number }
): { chunks: { seq: number; data: string }[]; hasMore: boolean; latestSeq: number | null; cursorReset?: boolean } {
  const db = getDb();
  const limit = Math.min(opts.limit, 500000);

  let rows: { seq: number; data: string }[];
  if (opts.since != null) {
    rows = db.prepare(
      'SELECT seq, data FROM pty_output WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
    ).all(sessionId, opts.since, limit + 1) as { seq: number; data: string }[];
  } else {
    // No cursor — return the last `limit` chunks (most recent)
    rows = db.prepare(
      'SELECT seq, data FROM pty_output WHERE session_id = ? ORDER BY seq DESC LIMIT ?'
    ).all(sessionId, limit + 1) as { seq: number; data: string }[];
    const hasMore = rows.length > limit;
    if (hasMore) rows = rows.slice(0, limit);
    rows.reverse();
    return {
      chunks: rows,
      hasMore,
      latestSeq: rows.length > 0 ? rows[rows.length - 1].seq : null,
    };
  }

  const hasMore = rows.length > limit;
  if (hasMore) rows = rows.slice(0, limit);

  if (rows.length === 0) {
    const highWater = (db.prepare('SELECT MAX(seq) AS seq FROM pty_output WHERE session_id=?').get(sessionId) as {seq: number | null}).seq;
    const cursorReset = highWater != null && highWater < opts.since;
    return {chunks: [], hasMore: false, latestSeq: cursorReset ? highWater : opts.since, ...(cursorReset ? {cursorReset: true} : {})};
  }
  return {
    chunks: rows,
    hasMore,
    latestSeq: rows.length > 0 ? rows[rows.length - 1].seq : null,
  };
}

/* ================================================================
   tmux helpers — only used for status checks in the main process.
   All blocking tmux operations (create, attach, pipe-pane) are in
   the worker process.
   ================================================================ */

const runtime = runtimeNames();
const TMUX_SERVER = runtime.tmuxServer;
const tmuxBaseArgs = tmuxClientArgs(TMUX_SERVER);

function tmuxSessionName(sessionId: string): string {
  return `of-${sessionId}`;
}

/** Get tmux args for the server that actually hosts a session (checks legacy servers) */
function tmuxArgsForSession(sessionId: string): string[] {
  const name = tmuxSessionName(sessionId);
  for (const server of [TMUX_SERVER]) {
    try {
      execFileSync('tmux', [...tmuxClientArgs(server), 'has-session', '-t', name], { stdio: 'ignore' });
      return tmuxClientArgs(server);
    } catch { /* try next */ }
  }
  return tmuxBaseArgs;
}

/** Inspect only the current terminal screen; never return its contents. */
export async function terminalReconnectTimedOut(sessionId:string):Promise<boolean|null>{
  if(!config.useTmux)return null;
  try{
    const {stdout}=await execFileAsync('tmux',[...tmuxBaseArgs,'capture-pane','-t',tmuxSessionName(sessionId),'-p','-T'],{encoding:'utf8',timeout:3000,maxBuffer:1024*1024});
    return /Automatic reconnect timed out/i.test(stdout)&&/Reconnect failed/i.test(stdout);
  }catch{return null;}
}

/** Check if a tmux session is alive on the tmux server */
async function tmuxExistsAsync(sessionId: string): Promise<boolean> {
  const name = tmuxSessionName(sessionId);
  for (const server of [TMUX_SERVER]) {
    try {
      await execFileAsync('tmux', [...tmuxClientArgs(server), 'has-session', '-t', name]);
      return true;
    } catch { /* try next */ }
  }
  return false;
}

/** List all AgentManager tmux session IDs that are still alive (checks legacy servers too) */
function tmuxListAgentmanagerSessionIds(): string[] {
  const ids = new Set<string>();
  for (const server of [TMUX_SERVER]) {
    try {
      const output = execFileSync('tmux', [...tmuxClientArgs(server), 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
      output
        .trim()
        .split('\n')
        .filter(name => name.startsWith('of-'))
        .map(name => name.replace('of-', ''))
        .forEach(id => ids.add(id));
    } catch { /* server not running */ }
  }
  return [...ids];
}

/* ================================================================
   dtach helpers — only used for status checks in the main process.
   ================================================================ */

const DTACH_PREFIXES = [runtime.socketPrefix];

/** Find the dtach socket for a session, checking all name prefixes */
function dtachSocket(sessionId: string): string {
  // Check legacy prefixes first (existing sessions), then new prefix
  for (const prefix of DTACH_PREFIXES) {
    const sock = `/tmp/${prefix}${sessionId}.sock`;
    if (existsSync(sock)) return sock;
  }
  // Default to new prefix for new sessions
  return `/tmp/${runtime.socketPrefix}${sessionId}.sock`;
}

function dtachExists(sessionId: string): boolean {
  const sock = dtachSocket(sessionId);
  if (!existsSync(sock)) return false;
  try {
    const stdout = execFileSync('fuser', [sock], { encoding: 'utf8' });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** Check if a dtach socket is alive (async, non-blocking) */
async function dtachExistsAsync(sessionId: string): Promise<boolean> {
  const sock = dtachSocket(sessionId);
  if (!existsSync(sock)) return false;
  try {
    const { stdout } = await execFileAsync('fuser', [sock], { encoding: 'utf8' });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** List all AgentManager dtach sessions that are still alive (checks legacy prefixes too) */
function dtachListAgentmanagerSessions(): string[] {
  const ids = new Set<string>();
  try {
    const files = readdirSync('/tmp');
    for (const prefix of DTACH_PREFIXES) {
      files
        .filter(f => f.startsWith(prefix) && f.endsWith('.sock'))
        .forEach(f => {
          const sessionId = f.replace(prefix, '').replace('.sock', '');
          if (dtachExists(sessionId)) {
            ids.add(sessionId);
          }
        });
    }
  } catch { /* /tmp read failed */ }
  return [...ids];
}

/* ================================================================
   Worker lifecycle — fork a child process per session
   ================================================================ */

export {snapshotClaudeSessionFiles} from './agents/claude/identity.js';

// Trackers that already have a dashboard-stream broadcast listener attached, so
// reconnects (which reuse the same tracker) don't stack duplicate listeners.
const broadcastWiredTrackers = new WeakSet<object>();
const dashboardActivityBroadcasters = new WeakMap<object, (at: number) => void>();

/**
 * Fork a PTY worker and wire up IPC message handlers.
 * The worker runs in a separate process, isolating all blocking PTY/tmux
 * operations from the main Fastify event loop.
 */
function wireWorker(sessionId: string, worker: ChildProcess, projectPath?: string, preSpawnFiles?: Set<string>, auxiliary = false): ActiveSession {
  const tracker = auxiliary ? null : getOrCreateTracker(sessionId);
  let readySettled = false;
  let resolveReadyPromise!: () => void;
  let rejectReadyPromise!: (error: Error) => void;
  let readyTimeout: ReturnType<typeof setTimeout>;
  const lifecycleReady = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveReadyPromise = resolvePromise;
    rejectReadyPromise = rejectPromise;
  });
  const resolveLifecycleReady = () => {
    if (readySettled) return;
    readySettled = true;
    clearTimeout(readyTimeout);
    resolveReadyPromise();
  };
  const rejectLifecycleReady = (error: Error) => {
    if (readySettled) return;
    readySettled = true;
    clearTimeout(readyTimeout);
    rejectReadyPromise(error);
  };
  readyTimeout = setTimeout(
    () => rejectLifecycleReady(new Error('PTY lifecycle timed out before ready')),
    30_000,
  );
  readyTimeout.unref();

  if (projectPath && tracker) {
    tracker.setProjectPath(projectPath, preSpawnFiles);
  }

  // Broadcast live process-state changes to the dashboard stream so session tabs
  // can show real-time signal lights (busy / waiting / idle). Wire once per
  // tracker instance (getOrCreateTracker may return an existing one on reconnect).
  if (tracker && !broadcastWiredTrackers.has(tracker)) {
    broadcastWiredTrackers.add(tracker);
    let projectId: string | null | undefined; // undefined = not yet resolved
    let lastActivityBroadcastAt = 0;
    const resolveProjectId = () => {
      if (projectId === undefined) {
        try {
          projectId = (getDb().prepare('SELECT project_id FROM sessions WHERE id = ?').get(sessionId) as { project_id: string | null } | undefined)?.project_id ?? null;
        } catch { projectId = null; }
      }
      return projectId;
    };
    const broadcastActivity = (lastActivity: number) => {
      const resolvedProjectId = resolveProjectId();
      if (!resolvedProjectId) return;
      if (lastActivity - lastActivityBroadcastAt < 5_000) return;
      lastActivityBroadcastAt = lastActivity;
      broadcastEphemeral({
        type: 'session.activity',
        session_id: sessionId,
        project_id: resolvedProjectId,
        data: { lastActivity },
      });
    };
    tracker.onStateChange((state) => {
      const resolvedProjectId = resolveProjectId();
      if (!resolvedProjectId) return; // skip until we can attribute it to a project (ownership filtering)
      broadcastEphemeral({
        type: 'session.state',
        session_id: sessionId,
        project_id: resolvedProjectId,
        data: {
          processState: state.processState,
          promptType: state.promptType,
          isPermission: state.isPermission,
          lastActivity: state.lastActivity,
        },
      });
      lastActivityBroadcastAt = Math.max(lastActivityBroadcastAt, state.lastActivity);
    });

    // Sustained output can remain in the same process state for minutes, so a
    // state-change-only signal would leave the tab timestamp stale. The worker
    // output handler below calls this throttled broadcaster for fresh output.
    dashboardActivityBroadcasters.set(tracker, broadcastActivity);
  }

  // Resume seq counter from DB to avoid collisions after reconnect
  let startSeq = 0;
  try {
    const row = getDb().prepare(
      'SELECT MAX(seq) as maxSeq FROM pty_output WHERE session_id = ?'
    ).get(sessionId) as { maxSeq: number | null } | undefined;
    if (row?.maxSeq) startSeq = row.maxSeq;
  } catch { /* fresh session */ }

  const active: ActiveSession = {
    worker, auxiliary,
    businessReady: false,
    lifecycleReady,
    resolveLifecycleReady,
    rejectLifecycleReady,
    subscribers: new Set(),
    seq: startSeq,
    cols: 120,
    rows: 40,
    task: '',  // set by caller (spawnSession/spawnTerminal/reconnectSession)
    replayBuffer: [],
    replayBytes: 0,
    displaySeq: 0,
    displayReplay: [],
    displayReplayBytes: 0,
    wsPendingData: null,
    wsPendingCursor: null,
    wsFlushTimer: null,
  };

  activeSessions.set(sessionId, active);

  const identityContext=sessionAgentContext({...getSession(sessionId)!,project_path:projectPath});
  const identityPort=agentForSession(identityContext.session).identity;
  if (!auxiliary) identityPort.watchTerminal?.(identityContext,preSpawnFiles);

  // Handle IPC messages from the worker
  worker.on('message', (msg: any) => {
    // Ignore late messages from a worker that was released, killed, or replaced.
    if (activeSessions.get(sessionId) !== active) return;
    switch (msg.type) {
      case 'output': {
        // tmux has two output paths with deliberately separate jobs:
        // the attached-client stream drives the live browser, while pipe-pane
        // supplies durable replay. Direct/dtach output performs both jobs.
        if (msg.persist !== false) {
          active.seq++;
          if (!auxiliary) queuePtyInsert(sessionId, active.seq, msg.data);

          // Maintain replay buffer (last ~200KB) for instant replay without tmux capture-pane
          active.replayBuffer.push(msg.data);
          active.replayBytes += msg.data.length;
          while (active.replayBytes > 200_000 && active.replayBuffer.length > 1) {
            const removed = active.replayBuffer.shift()!;
            active.replayBytes -= removed.length;
          }
        }

        if (msg.track && tracker) {
          tracker.onData(msg.data);
          dashboardActivityBroadcasters.get(tracker)?.(tracker.state.lastActivity);
          identityPort.captureTerminal?.(identityContext);
        }

        if (msg.display !== false) {
          active.displaySeq++;
          active.displayReplay.push({ seq: active.displaySeq, data: msg.data });
          active.displayReplayBytes += Buffer.byteLength(msg.data);
          while (
            active.displayReplay.length > 1
            && (active.displayReplayBytes > MAX_DISPLAY_REPLAY_BYTES || active.displayReplay.length > MAX_DISPLAY_REPLAY_FRAMES)
          ) {
            const removed = active.displayReplay.shift()!;
            active.displayReplayBytes -= Buffer.byteLength(removed.data);
          }
          // Batch to ~60fps, bound frame size, and evict clients whose socket
          // buffer exceeds the explicit high-water mark.
          queueWebSocketOutput(sessionId, active, msg.data, active.displaySeq);
        }
        break;
      }

      case 'ready': {
        if (auxiliary) {
          active.businessReady = true;
          active.resolveLifecycleReady();
          break;
        }
        // Worker has spawned the PTY
        const db = getDb();
        const result = db.prepare(`
          UPDATE sessions SET status = 'running', pid = ?, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
          WHERE id = ? AND status IN ('pending', 'detached', 'launching', 'running')
        `).run(msg.pid, sessionId);
        if (result.changes === 0) {
          // The pending watchdog or a user cancellation won while spawn was
          // blocked. Do not resurrect the completed row or leak its worker.
          try { worker.send({ type: 'kill' }); } catch { /* worker already gone */ }
          activeSessions.delete(sessionId);
          clearWebSocketOutput(active);
          removeTracker(sessionId);
          stopTerminalCliMonitor(sessionId);
          active.rejectLifecycleReady(new Error('Session was cancelled before PTY became ready'));
        } else {
          active.businessReady = true;
          active.resolveLifecycleReady();
        }
        break;
      }

      case 'exit': {
        active.rejectLifecycleReady(new Error('PTY exited before ready'));
        if (auxiliary) {
          closeAuxiliaryTerminal(sessionId, active);
          break;
        }
        flushWebSocketOutput(sessionId, active);
        // Capture a final-screen snapshot BEFORE deleting the replay data, so
        // this session can be reopened later and restored to how it looked when
        // it closed. Covers the OOM-kills-tmux case too: when the tmux server
        // dies, the attach client exits code 0 and lands here. The pty_output
        // DELETE is deferred into the snapshot's continuation so the serialize
        // reads the rows first.
        // A failed SQLite flush retains its in-memory batch and defers this
        // finalization. That prevents both tail loss and retry resurrection.
        void finalizeSessionReplayAfterExit(sessionId, active.cols, active.rows).catch((err) => {
          console.error(`Failed to finalize replay for ${sessionId}:`, err);
        });
        removeTracker(sessionId);
        activeSessions.delete(sessionId);
        clearWebSocketOutput(active);
        stopTerminalCliMonitor(sessionId);

        const db = getDb();
        const status = msg.exitCode === 0 ? 'completed' : 'failed';
        db.prepare(`
          UPDATE sessions SET status = ?, exit_code = ?, completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status NOT IN ('detached', 'cancelled', 'released')
        `).run(status, msg.exitCode, sessionId);

        stopSessionRuntimeWatch(sessionId);
        insertEvent({
          session_id: sessionId,
          project_id: getSession(sessionId)?.project_id ?? undefined,
          type: 'session_end',
          data: { exitCode: msg.exitCode, signal: msg.signal },
        });

        const taskSnippet = (() => {
          try { return (getDb().prepare('SELECT task FROM sessions WHERE id = ?').get(sessionId) as any)?.task?.slice(0, 60) ?? ''; } catch { return ''; }
        })();
        pushSystemEvent(`[Agents] Session ${sessionId} ${status} (exit ${msg.exitCode}): ${taskSnippet}`);

        for (const ws of active.subscribers) {
          try {
            ws.send(JSON.stringify({ type: 'exit', sessionId, exitCode: msg.exitCode, signal: msg.signal }));
          } catch { /* ignore */ }
        }
        break;
      }

      case 'killed': {
        // Worker acknowledged kill
        break;
      }

      case 'error': {
        console.error(`[WORKER] Error for session ${sessionId}: ${msg.message}`);
        active.rejectLifecycleReady(new Error(msg.message || 'PTY lifecycle failed'));
        break;
      }

      case 'worker-ready': {
        // Worker process started, ready to receive spawn/reconnect messages
        break;
      }
    }
  });

  // Handle worker process exit (crash, disconnect)
  worker.on('exit', async (code, _signal) => {
    active.rejectLifecycleReady(new Error(`PTY worker exited before ready (${code ?? -1})`));
    if (activeSessions.get(sessionId) === active) {
      if (auxiliary) {
        closeAuxiliaryTerminal(sessionId, active);
        return;
      }
      // Worker died unexpectedly — clean up
      if (pendingInserts.has(sessionId)) {
        flushPtyInserts();
      }
      removeTracker(sessionId);
      activeSessions.delete(sessionId);
      clearWebSocketOutput(active);
      stopTerminalCliMonitor(sessionId);

      // Check if the underlying tmux/dtach session is still alive (async to avoid blocking)
      const tmuxAlive = config.useTmux ? await tmuxExistsAsync(sessionId) : false;
      const dtachAlive = config.useDtach ? await dtachExistsAsync(sessionId) : false;

      const db = getDb();
      const result = tmuxAlive || dtachAlive
        ? db.prepare(`
          UPDATE sessions SET status = 'detached', updated_at = datetime('now')
          WHERE id = ? AND status = 'running'
        `).run(sessionId)
        : db.prepare(`
          UPDATE sessions SET status = 'failed', exit_code = ?, completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status NOT IN ('detached', 'cancelled', 'completed', 'released')
        `).run(code ?? -1, sessionId);
      if (result.changes) {
        if (!tmuxAlive && !dtachAlive) stopSessionRuntimeWatch(sessionId);
        broadcastSessionLifecycle(sessionId);
      }

      for (const ws of active.subscribers) {
        try {
          ws.send(JSON.stringify({ type: 'exit', sessionId, exitCode: code ?? -1 }));
        } catch { /* ignore */ }
      }
    }
  });

  worker.on('error', (err) => {
    active.rejectLifecycleReady(err);
    console.error(`[WORKER] Process error for session ${sessionId}:`, err);
  });

  return active;
}

/**
 * Fork a new PTY worker process. Returns a promise that resolves once
 * the worker signals it's ready to receive messages.
 */
function forkWorker(): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const script = getWorkerScript();

    // fork() inherits process.execPath and process.execArgv from the parent.
    // When running under tsx (dev mode), this ensures the child also uses tsx
    // to handle .ts files. In production (compiled .js), plain node works.
    const worker = fork(script, [], {
      stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
    });

    const timeout = setTimeout(() => {
      reject(new Error('Worker startup timed out'));
      worker.kill('SIGKILL');
    }, 10000);

    worker.once('message', (msg: any) => {
      if (msg.type === 'worker-ready') {
        clearTimeout(timeout);
        resolve(worker);
      }
    });

    worker.once('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    worker.once('exit', (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(`Worker exited with code ${code}`));
      }
    });
  });
}

/* ================================================================
   Session lifecycle
   ================================================================ */

export function createSession(
  _projectPath: string,
  task: string,
  projectId?: string,
  cliType: string = 'claude',
  createdByUserId?: string,
  mode: 'session' | 'terminal' = 'session',
  parentSessionId?: string,
  id = nanoid(12),
): Session {
  const db = getDb();

  db.prepare(`
    INSERT INTO sessions (id, project_id, task, status, cli_type, created_by_user_id, mode, parent_session_id)
    VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
  `).run(id, projectId || null, task, cliType || 'claude', createdByUserId || null, mode || 'session', parentSessionId ?? null);

  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Session;
}

/** Resolve the configured command and always launch AI CLIs without approval gates. */
function projectCliCommand(settingKey: string, cliType: string,projectPath?:string,streamSocket?:string|null): string {
  const command = getSetting(settingKey) || cliType;
  return getAgent(cliType).commands.configure(command,projectPath,streamSocket);
}

async function spawnSessionUnlocked(sessionId: string, projectPath: string, task: string, cols = 180, rows = 40, cliType: string = 'claude',initialClientId?:string): Promise<void> {
  if (activeSessions.has(sessionId)||isManagedAgentActive(sessionId)) return;
  const creator = getDb().prepare('SELECT created_by_user_id FROM sessions WHERE id = ?').get(sessionId) as { created_by_user_id: string | null } | undefined;
  const adapter=getAgent(cliType);
  const session={...getSession(sessionId)!,cli_type:cliType,agent_id:cliType};
  const context=sessionAgentContext(session,{projectPath,sharedAccess:!creator?.created_by_user_id||isAdmin(creator.created_by_user_id),
    ...await sessionPlatformTools(session)});
  const canPreserveInitialIdentity=!!initialClientId&&!!adapter.input.supportsInitialClientIdentity;
  const launch=await adapter.launch.prepare(context,task,false,canPreserveInitialIdentity?initialClientId:undefined),streamSocket=launch.streamSocket;
  if (cancelledSessionLifecycles.has(sessionId)) {
    if (launch.nativeId) await adapter.lifecycle.discardFresh?.({...context,nativeId:launch.nativeId}).catch(()=>{});
    throw Error('会话启动已取消');
  }
  const boundInitialMessageId=launch.initialMessageId??(canPreserveInitialIdentity?adapter.input.messageId?.(initialClientId):undefined);
  if(initialClientId&&boundInitialMessageId){
    const links=await import('./conversation-input-links.js');
    links.bindInputSourceMessage(sessionId,initialClientId,boundInitialMessageId);
    if(launch.nativeId)links.rememberConversationInputMessage(sessionId,launch.nativeId,initialClientId,boundInitialMessageId);
  }
  if(launch.nativeId)storeAgentNativeId({...context.session,id:sessionId},launch.nativeId);
  const preSpawnFiles=launch.preSpawnFiles;
  if(launch.sessionHost==='managed'||sessionAgentHost(session,adapter)==='managed'){
    if(!launch.nativeId)throw Error('Agent service did not return a native identity');
    saveManagedKnowledgeContext(context, launch.nativeId);
    if (launch.sessionHost) getDb().prepare('UPDATE sessions SET agent_session_host=? WHERE id=?').run(launch.sessionHost,sessionId);
    attachManagedAgent(getSession(sessionId)!);
    insertEvent({session_id:sessionId,project_id:session.project_id??undefined,type:'session_start',data:{task,projectPath,cliType}});
    return;
  }

  const worker = await forkWorker();
  rejectCancelledLifecycle(sessionId, worker);
  const active = wireWorker(sessionId, worker, projectPath, preSpawnFiles);
  active.cols = cols;
  active.rows = rows;
  active.task = task;
  active.cliType = cliType;

  const sessionCommand = projectCliCommand(
    `session_${cliType}_command`,
    cliType,
    projectPath,
    streamSocket,
  );

  const assignSessionId=launch.nativeId,bindingPath=launch.bindingPath;

  const preparedCommand=!streamSocket&&launch.terminalInstructions?adapter.commands.withInstructions(sessionCommand,launch.terminalInstructions):sessionCommand;
  const agentCommand=adapter.commands.build({task,direct:config.useTmux,command:preparedCommand,assignId:assignSessionId,bindingPath,streamSocket});

  // Tell the worker to spawn the session
  worker.send({
    type: 'spawn',
    sessionId,
    projectPath,
    task,
    mode: 'session',
    cols,
    rows,
    useTmux: config.useTmux,
    useDtach: config.useDtach,
    sessionCommand:preparedCommand,
    agentCommand,
    cliType,
    assignSessionId,
    bindingPath: bindingPath,
    streamSocket:streamSocket,
    terminalProfile:launch.terminalProfile,
    ...workerSandboxPolicy(creator?.created_by_user_id),
  });
  await active.lifecycleReady;

  await adapter.launch.ready(context);

  insertEvent({
    session_id: sessionId,
    type: 'session_start',
    data: { task, projectPath, tmux: config.useTmux, dtach: config.useDtach },
  });

  pushSystemEvent(`[Agents] Session ${sessionId} started: ${task.slice(0, 60)}`);
}

export function spawnSession(sessionId: string, projectPath: string, task: string, cols = 180, rows = 40, cliType: string = 'claude',initialClientId?:string): Promise<void> {
  return runSessionLifecycle(
    sessionId,
    () => spawnSessionUnlocked(sessionId, projectPath, task, cols, rows, cliType,initialClientId),
    () => undefined,
  );
}

async function spawnTerminalUnlocked(sessionId: string, projectPath: string, cols = 180, rows = 40): Promise<void> {
  if (activeSessions.has(sessionId)) return;
  const worker = await forkWorker();
  rejectCancelledLifecycle(sessionId, worker);
  const active = wireWorker(sessionId, worker, projectPath);
  active.cols = cols;
  active.rows = rows;
  active.task = 'Terminal';
  const creator = getDb().prepare('SELECT created_by_user_id FROM sessions WHERE id = ?').get(sessionId) as { created_by_user_id: string | null } | undefined;

  worker.send({
    type: 'spawn',
    sessionId,
    projectPath,
    task: 'Terminal',
    mode: 'terminal',
    cols,
    rows,
    useTmux: config.useTmux,
    useDtach: config.useDtach,
    ...workerSandboxPolicy(creator?.created_by_user_id),
  });
  await active.lifecycleReady;

  startTerminalCliMonitor(sessionId, projectPath);

  insertEvent({
    session_id: sessionId,
    type: 'session_start',
    data: { task: 'Terminal', projectPath, tmux: config.useTmux, mode: 'terminal' },
  });
}

export function spawnTerminal(sessionId: string, projectPath: string, cols = 180, rows = 40): Promise<void> {
  return runSessionLifecycle(
    sessionId,
    () => spawnTerminalUnlocked(sessionId, projectPath, cols, rows),
    () => undefined,
  );
}



/**
 * Reconnect to a detached session (tmux or dtach) after a server restart.
 * Forks a new worker process that attaches to the surviving session.
 */
async function reconnectSessionUnlocked(sessionId: string, opts?: { skipPipePaneReplay?: boolean }): Promise<boolean> {
  const t0 = Date.now();
  await waitForSessionReplayFinalization(sessionId);
  if (activeSessions.has(sessionId)) return false;

  const db = getDb();
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as Session | undefined;
  if (!session || session.status !== 'detached') return false;
  const project = session.project_id
    ? db.prepare('SELECT path FROM projects WHERE id = ?').get(session.project_id) as { path: string } | undefined
    : undefined;

  // Quick check if underlying session is alive before forking a worker (async to avoid blocking)
  const tCheck = Date.now();
  const hasTmuxSession = config.useTmux ? await tmuxExistsAsync(sessionId) : false;
  const hasDtachSession = config.useDtach ? await dtachExistsAsync(sessionId) : false;
  tlog(`[RECONNECT] ${sessionId}: exists_check=${Date.now() - tCheck}ms (tmux=${hasTmuxSession}, dtach=${hasDtachSession})`);
  if (!hasTmuxSession && !hasDtachSession) return false;

  try {
    const t1 = Date.now();
    const worker = await forkWorker();
    rejectCancelledLifecycle(sessionId, worker);
    const forkTime = Date.now() - t1;
    tlog(`[RECONNECT] ${sessionId}: fork=${forkTime}ms`);

    const t2 = Date.now();
    const active = wireWorker(sessionId, worker, project?.path);
    tlog(`[RECONNECT] ${sessionId}: wireWorker=${Date.now() - t2}ms`);
    active.cols = session.terminal_cols || 120;
    active.rows = session.terminal_rows || 40;
    active.task = session.task || '';
    active.cliType = agentForSession(session as Session).descriptor.id;

    // Restore externalSocket for adopted sessions (persisted in DB column)
    if ((session as any).external_socket) {
      active.externalSocket = (session as any).external_socket;
    }

    worker.send({
      type: 'reconnect',
      sessionId,
      cols: session.terminal_cols || 120,
      rows: session.terminal_rows || 40,
      useTmux: config.useTmux,
      useDtach: config.useDtach,
    });
    await active.lifecycleReady;

    if (session.task === 'Terminal' && project?.path) {
      startTerminalCliMonitor(sessionId, project.path);
    }

    // Bootstrap state detection from the last few output chunks
    const t3 = Date.now();
    const recoveryChunks = readRecentOutput(sessionId, 20);
    if (recoveryChunks.length > 0) {
      recoverFromBuffer(sessionId, recoveryChunks);
    }
    tlog(`[RECONNECT] ${sessionId}: recovery=${Date.now() - t3}ms (${recoveryChunks.length} chunks)`);

    // Seed replay buffer for instant replay on client connect.
    // Plain terminals: render stored pipe-pane output through a HeadlessTerminal
    // + SerializeAddon to produce a clean, dimension-aware snapshot.
    // Session: fall back to tmux capture-pane (sessions redraw on SIGWINCH).
    const seedStart = Date.now();
    let seeded = false;
    if (session.task === 'Terminal' && !opts?.skipPipePaneReplay) {
      try {
        const serialized = await serializeSessionOutput(
          sessionId,
          session.terminal_cols || 120,
          session.terminal_rows || 40,
        );
        if (serialized) {
          active.replayBuffer.push(serialized);
          active.replayBytes = serialized.length;
          seeded = true;
          tlog(`[RECONNECT] ${sessionId}: serialize-seed=${Date.now() - seedStart}ms (${serialized.length} bytes)`);
        }
      } catch (err) { tlog(`[RECONNECT] ${sessionId}: serialize-seed error: ${err}`); }
    }
    if (!seeded && config.useTmux && hasTmuxSession) {
      // Fallback: capture-pane (for sessions or when DB has no data)
      try {
        const name = tmuxSessionName(sessionId);
        const { stdout: rawStdout } = await execFileAsync('tmux', [
          ...tmuxArgsForSession(sessionId), 'capture-pane', '-t', name, '-p', '-e', '-T', '-S', '-10000',
        ], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });
        const stdout = serializeTmuxPaneCapture(boundTmuxPaneCapture(rawStdout));
        if (stdout) {
          active.replayBuffer.push(stdout);
          active.replayBytes = stdout.length;
          captureCache.set(captureCacheKey(sessionId, 'history'), { data: stdout, ts: Date.now() });
        }
        tlog(`[RECONNECT] ${sessionId}: capture-seed=${Date.now() - seedStart}ms (${stdout?.length || 0} bytes)`);
      } catch { /* tmux might not be ready yet */ }
    }

    // The worker already recorded readiness. Replay preparation may have
    // yielded to a stop or exit, so never write "running" again here.
    if (activeSessions.get(sessionId) !== active || getSession(sessionId)?.status !== 'running') return false;

    insertEvent({
      session_id: sessionId,
      type: 'session_reconnect',
      data: { tmux: hasTmuxSession },
    });

    tlog(`[RECONNECT] ${sessionId}: total=${Date.now() - t0}ms`);
    return true;
  } catch (err) {
    console.error(`[RECONNECT] Failed to reconnect session ${sessionId}:`, err);
    return false;
  }
}

export function reconnectSession(sessionId: string, opts?: { skipPipePaneReplay?: boolean }): Promise<boolean> {
  return runSessionLifecycle(
    sessionId,
    () => reconnectSessionUnlocked(sessionId, opts),
    () => isSessionActive(sessionId),
  );
}

/* ================================================================
   Terminal attachment
   ================================================================ */

export function attachTerminal(sessionId: string, ws: WebSocket, options?: { skipReplay?: boolean; skipSubscribe?: boolean }): boolean {
  tlog(`[ATTACH] ${sessionId}: start (active=${activeSessions.has(sessionId)})`);
  const active = activeSessions.get(sessionId);
  if (!active?.businessReady || ws.readyState !== 1) return false;

  if (!options?.skipSubscribe) {
    active.subscribers.add(ws);
    ws.on('close', () => {
      active.subscribers.delete(ws);
      if (active.auxiliary && !active.subscribers.size) closeAuxiliaryTerminal(sessionId,active);
    });
  }

  if (!options?.skipReplay) {
    sendReplay(sessionId, ws);
  }

  tlog(`[ATTACH] ${sessionId}: done`);
  return true;
}

const MAX_INCREMENTAL_REPLAY_BYTES = 512 * 1024;

export function buildIncrementalDisplayReplay(
  frames: ReadonlyArray<{ seq: number; data: string }>,
  currentSeq: number,
  since: number,
  maxBytes = MAX_INCREMENTAL_REPLAY_BYTES,
): { data: string; cursor: number } | null {
  if (!Number.isSafeInteger(since) || since < 0 || since > currentSeq) return null;
  const missing = frames.filter((frame) => frame.seq > since);
  if (since < currentSeq && (missing.length === 0 || missing[0].seq !== since + 1)) return null;
  const bytes = missing.reduce((total, frame) => total + Buffer.byteLength(frame.data), 0);
  if (bytes > maxBytes) return null;
  return { data: missing.map((frame) => frame.data).join(''), cursor: currentSeq };
}

export function terminalGeometryMatches(sessionId: string, cols: number, rows: number): boolean {
  const active = activeSessions.get(sessionId);
  return !!active?.businessReady && active.cols === cols && active.rows === rows;
}

/**
 * Resume a browser terminal without replacing its existing xterm buffer.
 * Returns false when the cursor has fallen out of the bounded display ring,
 * the server restarted, or the PTY geometry changed; callers then send a full
 * authoritative tmux snapshot instead.
 */
export function sendIncrementalReplay(
  sessionId: string,
  ws: WebSocket,
  since: number,
  cols: number,
  rows: number,
): boolean {
  const active = activeSessions.get(sessionId);
  if (
    !active?.businessReady
    || ws.readyState !== 1
    || !Number.isSafeInteger(since)
    || since < 0
    || since > active.displaySeq
    || active.cols !== cols
    || active.rows !== rows
  ) return false;

  const replay = buildIncrementalDisplayReplay(active.displayReplay, active.displaySeq, since);
  if (!replay) return false;

  try {
    ws.send(JSON.stringify({ type: 'recovery', mode: 'incremental', cursor: replay.cursor }));
  } catch {
    return false;
  }
  if (!replay.data) return true;
  return sendTerminalOutput(ws, sessionId, replay.data, replay.cursor);
}

// Resize marker prefix stored in pty_output — allows history replay to
// resize the headless terminal at the correct points in the data stream.
export const RESIZE_MARKER = '\x00RESIZE:';

/** Send a replay of the current terminal state to a single WebSocket subscriber.
 *  Uses the in-memory replay buffer for instant replay (raw pipe-pane output).
 *  Falls back to tmux capture-pane only if the buffer is empty (e.g. freshly
 *  reconnected session before pipe-pane data arrives).
 *
 *  When `preferCapture` is true, always use tmux capture-pane instead of the raw
 *  replay buffer. This produces a correct rendering at the current terminal width,
 *  which is important for TUIs like Codex that use cursor positioning — raw replay
 *  of chunks recorded at a different width produces garbled output. */
type CaptureMode = 'screen' | 'history';

/** Frame a tmux capture for xterm. A full recovery replaces scrollback;
 * a routine screen repaint deliberately preserves it. */
export function frameTmuxCapture(mode: CaptureMode, data: string): string {
  return mode === 'history'
    ? `\x1b[H\x1b[2J\x1b[3J${data}`
    : `\x1b[H\x1b[2J${data}`;
}

export async function sendReplay(sessionId: string, ws: WebSocket, preferCapture = false, captureMode: CaptureMode = 'history'): Promise<void> {
  const active = activeSessions.get(sessionId);
  if (!active) return;

  // When tmux is available and capture is preferred (e.g. after resize),
  // use capture-pane for a pixel-perfect rendering at the current dimensions.
  if (preferCapture && config.useTmux && !active.auxiliary) {
    // Invalidate stale capture cache so we get a fresh capture at new dimensions
    captureCache.delete(captureCacheKey(sessionId, captureMode));
    tlog(`[REPLAY] ${sessionId}: preferCapture — using tmux capture-pane`);
    await requestCapture(sessionId, ws, captureMode).catch(() => {
      // A full recovery may fall back to the journal. A routine viewport
      // repaint must leave the existing browser contents intact if capture
      // fails; replaying a partial journal would erase valid scrollback.
      if (captureMode === 'history' && active.replayBuffer.length > 0) {
        sendTerminalOutput(ws, sessionId, frameTmuxCapture('history', active.replayBuffer.join('')), active.displaySeq);
      }
    });
    return;
  }

  if (active.replayBuffer.length > 0) {
    // Fast path: replay from in-memory buffer (instant, no tmux round-trip)
    const data = frameTmuxCapture('history', active.replayBuffer.join(''));
    tlog(`[REPLAY] ${sessionId}: from buffer (${active.replayBytes} bytes)`);
    sendTerminalOutput(ws, sessionId, data, active.displaySeq);
    return;
  }

  // Fallback: tmux capture-pane (only needed right after reconnect before
  // pipe-pane data arrives — typically fast at that point)
  if (!active.auxiliary) await requestCapture(sessionId, ws, captureMode).catch(() => {});
}

/** Convert a tmux pane snapshot into an xterm-safe, geometry-preserving stream. */
export function serializeTmuxPaneCapture(output: string, cursorRestore = ''): string {
  // capture-pane terminates the final screen row with a newline. Remove exactly
  // that delimiter so writing a pane with `rows` rows does not scroll xterm by
  // one line. Preserve every other blank row because it is part of TUI geometry.
  const pane = output.replace(/\r?\n$/, '').replace(/\r?\n/g, '\r\n');
  return pane + cursorRestore;
}

const MAX_RECOVERY_CAPTURE_CHARS = 4 * 1024 * 1024;

/** Keep the newest complete capture lines within the browser recovery budget. */
export function boundTmuxPaneCapture(output: string, maxChars = MAX_RECOVERY_CAPTURE_CHARS): string {
  if (output.length <= maxChars) return output;
  const firstCompleteLine = output.indexOf('\n', output.length - maxChars);
  const tail = firstCompleteLine >= 0 ? output.slice(firstCompleteLine + 1) : output.slice(-maxChars);
  // A retained line can inherit SGR state from discarded history. Reset once
  // at the new boundary so colors/styles cannot leak into the recovered pane.
  return `\x1b[0m${tail}`;
}

/** Build scrollback first, then repaint only the visible viewport from a newer capture. */
export function composeTmuxHistoryRecovery(history: string, screen: string, cursorRestore = ''): string {
  const scrollback = serializeTmuxPaneCapture(boundTmuxPaneCapture(history));
  const currentScreen = serializeTmuxPaneCapture(screen, cursorRestore);
  // ED 2 clears the visible viewport but deliberately omits ED 3, which would
  // erase the scrollback we just reconstructed.
  return `${scrollback}\x1b[H\x1b[2J${currentScreen}`;
}

/**
 * Request a fresh tmux capture-pane from the worker and send it to a WebSocket.
 * This runs the blocking capture in the worker process, not the main server.
 * Returns a promise that resolves when the capture is sent (or if no capture available).
 */
// Cache capture-pane results to avoid hammering tmux server (which is single-threaded
// and may be busy processing pipe-pane output, causing 2.5s delays).
const captureCache = new Map<string, { data: string; ts: number }>();
const CAPTURE_CACHE_TTL = 2000; // 2 seconds
function captureCacheKey(sessionId: string, mode: CaptureMode): string {
  return `${sessionId}:${mode}`;
}

export function requestCapture(sessionId: string, ws: WebSocket, mode: CaptureMode = 'history'): Promise<void> {
  const t0 = Date.now();
  if (!config.useTmux) return Promise.resolve();

  // Serve from cache if fresh
  const cacheKey = captureCacheKey(sessionId, mode);
  const cached = captureCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < CAPTURE_CACHE_TTL) {
    tlog(`[CAPTURE] ${sessionId}: from cache (${cached.data.length} bytes)`);
    const active = activeSessions.get(sessionId);
    sendTerminalOutput(
      ws,
      sessionId,
      frameTmuxCapture(mode, cached.data),
      mode === 'history' ? active?.displaySeq : undefined,
    );
    return Promise.resolve();
  }

  tlog(`[CAPTURE] ${sessionId}: requesting (spawn)`);
  const name = tmuxSessionName(sessionId);
  return new Promise((resolve) => {
    const chunks: string[] = [];
    // Active terminals recover the same 10,000-line scrollback configured in
    // xterm. Passive grid thumbnails only need the current visible pane.
    const captureArgs = [
      ...tmuxArgsForSession(sessionId), 'capture-pane', '-t', name, '-p', '-e', '-T',
      ...(mode === 'history' ? ['-S', '-10000'] : []),
    ];
    const proc = spawn('tmux', captureArgs, { stdio: ['ignore', 'pipe', 'ignore'] });

    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => chunks.push(chunk));

    proc.on('close', (code) => {
      const finalizeCapture = async () => {
        const stdout = boundTmuxPaneCapture(chunks.join(''));
        tlog(`[CAPTURE] ${sessionId}: done in ${Date.now() - t0}ms (${stdout.length} bytes, code=${code})`);
        if (code === 0 && stdout) {
          // History and an active TUI can diverge while the capture is running.
          // Fetch the visible pane again and overlay it without clearing the
          // scrollback constructed from the history capture.
          let currentScreen = stdout;
          if (mode === 'history') {
            try {
              const { stdout: screenOutput } = await execFileAsync('tmux', [
                ...tmuxArgsForSession(sessionId),
                'capture-pane', '-t', name, '-p', '-e', '-T',
              ], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });
              currentScreen = screenOutput;
            } catch {
              // The history tail remains a usable fallback if the pane exits.
            }
          }

          // capture-pane contains cell contents but not the live cursor. Query
          // tmux immediately after the current-screen capture and append an ANSI
          // cursor restore so xterm ends at the same viewport coordinates.
          let cursorRestore = '';
          try {
            const { stdout: cursorOutput } = await execFileAsync('tmux', [
              ...tmuxArgsForSession(sessionId),
              'display-message', '-p', '-t', name,
              '#{cursor_x},#{cursor_y},#{cursor_flag}',
            ], { encoding: 'utf8' });
            cursorRestore = tmuxCursorRestoreSequence(cursorOutput);
          } catch {
            // Keep the text snapshot even if the pane exits during cursor lookup.
          }
          const restored = mode === 'history'
            ? composeTmuxHistoryRecovery(stdout, currentScreen, cursorRestore)
            : serializeTmuxPaneCapture(currentScreen, cursorRestore);
          captureCache.set(cacheKey, { data: restored, ts: Date.now() });

          // Replace the replay buffer with this clean capture — prevents stale
          // raw chunks (recorded at different widths) from being replayed on
          // future reconnects and causing duplicated/garbled content.
          const active = activeSessions.get(sessionId);
          if (active) {
            active.replayBuffer.length = 0;
            active.replayBuffer.push(restored);
            active.replayBytes = restored.length;
          }

          sendTerminalOutput(
            ws,
            sessionId,
            frameTmuxCapture(mode, restored),
            mode === 'history' ? active?.displaySeq : undefined,
          );
        }
      };
      finalizeCapture().catch((err) => {
        tlog(`[CAPTURE] ${sessionId}: finalize failed: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(resolve);
    });

    proc.on('error', () => resolve());
  });
}

export function writeToSession(sessionId: string, data: string, bracketedPaste?: boolean): boolean {
  const active = activeSessions.get(sessionId);
  if (!active || typeof data !== 'string') return false;
  // Send input to the worker process via IPC
  active.worker.send({ type: 'input', data, bracketedPaste });
  if (data.length > 0) getTracker(sessionId)?.recordInput();
  return true;
}

export const TERMINAL_DIMENSIONS = {
  minCols: 2,
  maxCols: 1000,
  minRows: 1,
  maxRows: 500,
} as const;

export function isValidTerminalDimensions(cols: unknown, rows: unknown): cols is number {
  return Number.isInteger(cols)
    && Number.isInteger(rows)
    && (cols as number) >= TERMINAL_DIMENSIONS.minCols
    && (cols as number) <= TERMINAL_DIMENSIONS.maxCols
    && (rows as number) >= TERMINAL_DIMENSIONS.minRows
    && (rows as number) <= TERMINAL_DIMENSIONS.maxRows;
}

export function resizeSession(sessionId: string, cols: number, rows: number): boolean {
  const active = activeSessions.get(sessionId);
  if (!active || !isValidTerminalDimensions(cols, rows)) return false;

  // ResizeObserver and reconnect code frequently repeat the current dimensions.
  // A no-op must not emit SIGWINCH, append replay markers, or write SQLite.
  if (active.cols === cols && active.rows === rows) return true;

  // Send resize to the worker process via IPC
  active.worker.send({ type: 'resize', cols, rows });

  active.cols = cols;
  active.rows = rows;

  // Store resize event in the PTY output stream
  active.seq++;
  if(!active.auxiliary) queuePtyInsert(sessionId, active.seq, `${RESIZE_MARKER}${cols},${rows}`);

  // Persist last known dimensions
  try {
    const db = getDb();
    db.prepare('UPDATE sessions SET terminal_cols = ?, terminal_rows = ? WHERE id = ?').run(cols, rows, sessionId);
  } catch {}
  return true;
}

export function getSessionDimensions(sessionId: string): { cols: number; rows: number } {
  const active = activeSessions.get(sessionId);
  if (active) return { cols: active.cols, rows: active.rows };
  try {
    const row = getDb().prepare(
      'SELECT terminal_cols, terminal_rows FROM sessions WHERE id = ?',
    ).get(sessionId) as { terminal_cols: number | null; terminal_rows: number | null } | undefined;
    return { cols: row?.terminal_cols || 250, rows: row?.terminal_rows || 40 };
  } catch {
    return { cols: 250, rows: 40 };
  }
}

export function getSessionCols(sessionId: string): number {
  return getSessionDimensions(sessionId).cols;
}

/* ================================================================
   Kill / cleanup
   ================================================================ */

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Recursively collect all descendant PIDs of a given PID via /proc.
 */
function getDescendantPids(pid: number): number[] {
  const descendants: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    try {
      const stdout = execFileSync('pgrep', ['-P', String(parent)], { encoding: 'utf8' });
      const children = stdout.trim().split('\n').filter(Boolean).map(Number);
      for (const child of children) {
        descendants.push(child);
        queue.push(child);
      }
    } catch { /* no children */ }
  }
  return descendants.reverse();
}

function killPidTree(pid: number): void {
  const descendants = getDescendantPids(pid);
  const allPids = [...descendants, pid];
  for (const p of allPids) {
    try { process.kill(p, 'SIGTERM'); } catch { /* dead */ }
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* process group kill */ }
  setTimeout(() => {
    for (const p of allPids) {
      try { process.kill(p, 'SIGKILL'); } catch { /* dead */ }
    }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* dead */ }
  }, 3000);
}

function closeAuxiliaryTerminal(sessionId:string, active:ActiveSession) {
  if (activeSessions.get(sessionId)!==active) return;
  activeSessions.delete(sessionId);
  clearWebSocketOutput(active);
  removeTracker(sessionId);
  active.rejectLifecycleReady(Error('原始终端已关闭'));
  for (const socket of active.subscribers) {
    try { socket.close(1000,'Terminal detached'); } catch { /* Already disconnected. */ }
  }
  active.subscribers.clear();
  if (active.worker.connected) {
    try { active.worker.send({type:'kill'}); } catch { /* Worker may already have exited. */ }
  }
}

export function openManagedTerminal(sessionId:string, userId:string, cols:number, rows:number):Promise<boolean> {
  if (activeSessions.get(sessionId)?.businessReady) return Promise.resolve(true);
  if (sessionLifecyclePromises.has(sessionId))
    return waitForSessionLifecycle(sessionId).then(()=>!!activeSessions.get(sessionId)?.businessReady);
  return runSessionLifecycle(sessionId,async()=>{
    if (activeSessions.get(sessionId)?.businessReady) return true;
    const session=getSession(sessionId);
    if (!session || sessionAgentHost(session)!=='managed' || !isManagedAgentActive(sessionId)) return false;
    const adapter=agentForSession(session);
    if (!adapter.launch.prepareTerminal) return false;
    const context=sessionAgentContext(session,{actorUserId:userId});
    const plan=await adapter.launch.prepareTerminal(context);
    const thread=plan.nativeId;
    if (!thread||thread!==context.nativeId||!plan.streamSocket||!context.projectPath) return false;
    const worker=await forkWorker();
    rejectCancelledLifecycle(sessionId,worker);
    const current=getSession(sessionId);
    if (!current||nativeConversationId(current)!==thread||current.agent_environment_id!==session.agent_environment_id||!isManagedAgentActive(sessionId)) {
      worker.kill('SIGTERM');
      return false;
    }
    const active=wireWorker(sessionId,worker,context.projectPath,undefined,true);
    active.cols=cols;active.rows=rows;active.cliType=adapter.descriptor.id;
    try {
      const cliType=adapter.descriptor.id;
      const sessionCommand=projectCliCommand('session_'+cliType+'_command',cliType,context.projectPath,plan.streamSocket);
      const agentCommand=adapter.commands.build({task:'',direct:false,command:sessionCommand,resumeId:thread,streamSocket:plan.streamSocket});
      worker.send({type:'spawn',sessionId,projectPath:context.projectPath,task:'',mode:'session',cols,rows,useTmux:false,useDtach:false,
        cliType,sessionCommand,agentCommand,streamSocket:plan.streamSocket,terminalProfile:plan.terminalProfile,
        ...workerSandboxPolicy(session.created_by_user_id)});
      await active.lifecycleReady;
      // A caller can leave before connecting to the worker; bound that idle lifetime.
      const idle=setTimeout(()=>{if(!active.subscribers.size)closeAuxiliaryTerminal(sessionId,active);},5000);
      idle.unref();
      return true;
    } catch(error) {
      closeAuxiliaryTerminal(sessionId,active);
      throw error;
    }
  },()=>false);
}

const stoppingWorkers = new Map<string, ChildProcess>();

export async function killSession(sessionId: string, options?:{preserveLifecycle?:boolean; ifIdle?:()=>boolean}): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session) return false;
  // Memory cleanup is allowed only on a confirmed idle local worker. Do not
  // interrupt a native turn or wait on native I/O between the guard and stop.
  if (options?.ifIdle) {
    const active = activeSessions.get(sessionId);
    if (!active?.businessReady || active.externalSocket || sessionLifecyclePromises.has(sessionId) || !options.ifIdle()) return false;
  }
  const managed=sessionAgentHost(session)==='managed';
  const terminal=activeSessions.get(sessionId);
  if (managed&&terminal?.auxiliary) closeAuxiliaryTerminal(sessionId,terminal);
  // Ended sessions may retain an identity whose native runtime is gone.
  // Their local cleanup must not depend on contacting that old runtime.
  if(!options?.ifIdle && nativeConversationId(session) && (sessionStatusMayHaveProcess(session.status) || activeSessions.has(sessionId) || isManagedAgentActive(sessionId))) {
    const context=sessionAgentContext(session);
    const interrupt=beginSessionAction(context,'interrupt');
    try {
      await agentForSession(session).lifecycle.interrupt(context);
      interrupt('accepted');
    } catch(error) {
      interrupt('unknown');
      throw error;
    }
  }
  detachManagedAgent(sessionId);
  const active = activeSessions.get(sessionId);
  console.log(`[KILL] Killing session ${sessionId} (active=${!!active})`);
  // A pending REST-created session may not have connected its first websocket
  // yet. Remove its deferred spawn so it cannot start after being cancelled.
  const wasPending = pendingSpawns.delete(sessionId);
  if (!options?.preserveLifecycle && (wasPending || sessionLifecyclePromises.has(sessionId))) {
    cancelledSessionLifecycles.add(sessionId);
  }
  if (!active) notifySessionLifecycleListeners(sessionId, false);
  if (managed) {
    markSessionCancelledIfProcessBearing(sessionId);
    return true;
  }

  // 1. Notify all subscribers of termination
  for (const ws of active?.subscribers ?? []) {
    try {
      ws.send(JSON.stringify({ type: 'exit', exitCode: -1 }));
      ws.close(1000, 'Session closed');
    } catch { /* ignore */ }
  }
  active?.subscribers.clear();
  stopTerminalCliMonitor(sessionId);
  removeTracker(sessionId);
  captureCache.delete(captureCacheKey(sessionId, 'screen'));
  captureCache.delete(captureCacheKey(sessionId, 'history'));

  // 2. Discard any not-yet-flushed batch before deleting durable replay so the
  // scheduled flush cannot resurrect output for a cancelled session.
  discardPendingPtyOutput(sessionId);
  try {
    getDb().prepare('DELETE FROM pty_output WHERE session_id = ?').run(sessionId);
  } catch { /* ignore */ }

  // 3. Tell the worker to kill everything (non-blocking from our perspective)
  if (active) {
    if (active.worker.exitCode===null && active.worker.signalCode===null) {
      stoppingWorkers.set(sessionId,active.worker);
      active.worker.once('exit',()=>{if(stoppingWorkers.get(sessionId)===active.worker)stoppingWorkers.delete(sessionId);});
    }
    try {
      active.worker.send({ type: 'kill' });
    } catch { /* worker may be dead */ }

    // Give the worker 2s to clean up, then force-kill it
    setTimeout(() => {
      if (active.worker.connected) {
        active.worker.kill('SIGKILL');
      }
    }, 2000);

    activeSessions.delete(sessionId);
    clearWebSocketOutput(active);
    active.replayBuffer.length = 0;
    active.replayBytes = 0;
    active.displayReplay.length = 0;
    active.displayReplayBytes = 0;
  }

  // 4. Kill dtach/adopted external processes, including released sessions
  // that no longer have an in-memory worker.
  const externalSocket = active?.externalSocket || getSessionSocketPath(sessionId);
  if (externalSocket) {
    const sock = externalSocket;
    adoptedSockets.delete(sock);
    await execFileAsync('fuser', [sock]).then(({ stdout }) => {
      const pids = stdout.trim().split(/\s+/).filter(Boolean).map(Number);
      for (const pid of pids) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* dead */ }
      }
      setTimeout(() => {
        for (const pid of pids) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* dead */ }
        }
      }, 2000);
    }).catch(() => { /* fuser failed */ });
  }

  // 5. Fallback: kill the durable tmux session and DB PID when there is no
  // active worker (e.g. server restarted or the session was popped out).
  if (!active) {
    if (config.useTmux && await tmuxExistsAsync(sessionId)) {
      const name = tmuxSessionName(sessionId);
      await execFileAsync('tmux', [...tmuxArgsForSession(sessionId), 'kill-session', '-t', name]).catch(() => {});
    }
    try {
      // Ended rows retain historical PIDs which may now belong to unrelated
      // processes. Only process-bearing states can own an orphaned PID.
      if (sessionStatusMayHaveProcess(session.status) && session.pid && pidAlive(session.pid)) {
        console.log(`  Killing orphaned PID ${session.pid} for session ${sessionId}`);
        killPidTree(session.pid);
      }
    } catch { /* ignore */ }
  }

  // 8. Update DB immediately
  const db = getDb();
  const result = db.prepare(`
    UPDATE sessions SET status = 'cancelled', pid = NULL, completed_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND status IN ('running', 'pending', 'launching', 'detached', 'released')
  `).run(sessionId);
  db.prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run(sessionId);
  // Memory cleanup emits its own event once the pause reason has been recorded.
  if (result.changes && !options?.ifIdle) broadcastSessionLifecycle(sessionId);

  stopSessionRuntimeWatch(sessionId);
  console.log(`[KILL] Session ${sessionId} killed (db_updated=${result.changes > 0})`);
  // Closing an already-ended session is a successful, idempotent cleanup.
  return true;
}

export function getSession(id: string): Session | null {
  const db = getDb();
  const session=db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as Session|undefined;return session?{...session,...presentAgentSession(session)}:null;
}

export function listSessions(status?: string): Session[] {
  const db = getDb();
  if (status) {
    return db.prepare('SELECT * FROM sessions WHERE status = ? ORDER BY created_at DESC').all(status) as Session[];
  }
  // Return ALL active sessions (never drop them) plus the 50 most recent inactive ones
  return db.prepare(`
    SELECT * FROM sessions WHERE status IN ('running', 'pending', 'launching', 'detached', 'released')
    UNION ALL
    SELECT * FROM (
      SELECT * FROM sessions WHERE status NOT IN ('running', 'pending', 'launching', 'detached', 'released')
      ORDER BY created_at DESC LIMIT 50
    )
    ORDER BY created_at DESC
  `).all() as Session[];
}

/** Same list semantics as listSessions, but always applies account ownership
 * before the inactive-history limit. The regular project UI is user-scoped
 * even for administrators; global visibility belongs to /admin/monitor. */
export function listSessionsForUser(userId: string, status?: string, projectId?: string): Session[] {
  const db = getDb();
  if (projectId) {
    if (status) {
      return db.prepare('SELECT * FROM sessions WHERE created_by_user_id = ? AND project_id = ? AND status = ? ORDER BY created_at DESC').all(userId, projectId, status) as Session[];
    }
    return db.prepare('SELECT * FROM sessions WHERE created_by_user_id = ? AND project_id = ? ORDER BY created_at DESC').all(userId, projectId) as Session[];
  }
  if (status) {
    return db.prepare('SELECT * FROM sessions WHERE created_by_user_id = ? AND status = ? ORDER BY created_at DESC').all(userId, status) as Session[];
  }
  return db.prepare(`
    SELECT * FROM sessions
    WHERE created_by_user_id = ? AND status IN ('running', 'pending', 'launching', 'detached', 'released')
    UNION ALL
    SELECT * FROM (
      SELECT * FROM sessions
      WHERE created_by_user_id = ? AND status NOT IN ('running', 'pending', 'launching', 'detached', 'released')
      ORDER BY created_at DESC LIMIT 50
    )
    ORDER BY created_at DESC
  `).all(userId, userId) as Session[];
}

export function isSessionActive(sessionId: string): boolean {
  return isManagedAgentActive(sessionId)||activeSessions.get(sessionId)?.businessReady === true;
}

export function getActiveSession(sessionId: string): ActiveSession | undefined {
  return activeSessions.get(sessionId);
}

/**
 * Get the dtach socket path for a session.
 * For adopted sessions, returns the external socket path.
 * For regular sessions, returns the AgentManager dtach socket path.
 */
export function getSessionSocketPath(sessionId: string): string | null {
  const active = activeSessions.get(sessionId);
  if (active?.externalSocket) return active.externalSocket;
  const sock = dtachSocket(sessionId);
  if (existsSync(sock)) return sock;
  // Fallback: check the session's persisted external_socket column
  try {
    const row = getDb().prepare('SELECT external_socket FROM sessions WHERE id = ?').get(sessionId) as { external_socket: string | null } | undefined;
    if (row?.external_socket && existsSync(row.external_socket)) {
      return row.external_socket;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Gracefully shut down on server restart.
 * Preserves tmux sessions so they can be reconnected on next startup.
 * Only kills worker processes (they get re-forked by autoReconnectDetachedSessions).
 */
export function killAllSessions(): void {
  const db = getDb();
  flushPendingPtyOutput();
  for (const [id, active] of activeSessions) {
    const durable = shouldDetachSessionOnShutdown(config.useTmux, config.useDtach, active.externalSocket);
    if (durable) {
      // Stop only our attach worker; the tmux/dtach wrapper survives restart.
      try { active.worker.kill('SIGKILL'); } catch { /* worker already gone */ }
      try {
        db.prepare(`
          UPDATE sessions SET status = 'detached', updated_at = datetime('now')
          WHERE id = ? AND status IN ('pending', 'launching', 'running', 'detached', 'released')
        `).run(id);
      } catch { /* DB might already be closed */ }
    } else {
      // A direct PTY has nothing durable to reconnect to. Ask the worker to
      // kill its process tree and mark the row ended instead of stranding it.
      try { active.worker.send({ type: 'kill' }); } catch {
        try { active.worker.kill('SIGTERM'); } catch { /* worker already gone */ }
      }
      try {
        db.prepare(`
          UPDATE sessions SET status = 'failed', exit_code = -1,
            completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status IN ('pending', 'launching', 'running', 'detached', 'released')
        `).run(id);
      } catch { /* DB might already be closed */ }
    }

    activeSessions.delete(id);
    clearWebSocketOutput(active);
    stopTerminalCliMonitor(id);
  }
}

// killOrphanedClaudeProcesses was removed — it killed ANY claude process not on
// an AgentManager tmux PTY, which incorrectly killed: (1) adopted external sessions
// whose claude runs on the real terminal's PTY, and (2) user-launched claude
// sessions in their own terminals. Per-session cleanup in cleanupStaleRunningSessions
// handles dead AgentManager sessions individually via killOrphanedProcess.

/**
 * On server startup, handle sessions from previous run.
 */
export async function cleanupStaleRunningSessions(): Promise<void> {
  const t0 = Date.now();
  tlog(`[CLEANUP] start`);
  recordServerStart();
  const db = getDb();
  const adapterForKnownSession=(session:Session)=>{try{return agentForSession(session);}catch{return null;}};
  // A Codex SessionStart hook may have persisted its UUID milliseconds before
  // the server died. Ingest those durable files before deciding which stale
  // sessions are resumable.
  for(const descriptor of agentDescriptors())getAgent(descriptor.id).identity.recover?.();
  for(const session of db.prepare("SELECT * FROM sessions WHERE status IN ('running','detached')").all() as Session[]){const adapter=adapterForKnownSession(session);if(adapter&&sessionAgentHost(session,adapter)==='managed'&&nativeConversationId(session))try{attachManagedAgent(session);}catch{/* Persisted identity remains available for explicit reconnect. */}}

  if (config.useDtach || config.useTmux) {
    const stale = db.prepare(`
      SELECT s.*, p.path as project_path FROM sessions s
      LEFT JOIN projects p ON s.project_id = p.id
      WHERE s.status IN ('running', 'pending', 'launching', 'detached')
      OR (s.status = 'failed' AND (s.completed_at IS NULL OR s.completed_at > datetime('now', '-1 hour')))
    `).all() as Array<Session & { project_path: string | null }>;
    const terminals=stale.filter(session=>{const adapter=adapterForKnownSession(session);return adapter&&sessionAgentHost(session,adapter)==='terminal';});

    if (stale.length === 0) { tlog(`[CLEANUP] no stale sessions, done in ${Date.now() - t0}ms`); return; }

    const t1 = Date.now();
    const aliveDtach = config.useDtach ? new Set(dtachListAgentmanagerSessions()) : new Set<string>();
    const aliveTmux = config.useTmux ? new Set(tmuxListAgentmanagerSessionIds()) : new Set<string>();
    tlog(`[CLEANUP] session listing: ${Date.now() - t1}ms (${stale.length} stale, ${aliveTmux.size} tmux, ${aliveDtach.size} dtach)`);
    let detached = 0;
    let cleaned = 0;
    const cleanedIds: string[] = [];

    for (const row of terminals) {
      const { id } = row;
      const inTmux = aliveTmux.has(id);
      const inDtach = aliveDtach.has(id);
      tlog(`[CLEANUP] session ${id}: tmux=${inTmux}, dtach=${inDtach}`);
      if (inTmux || inDtach) {
        db.prepare(`
          UPDATE sessions SET status = 'detached', updated_at = datetime('now')
          WHERE id = ?
        `).run(id);
        detached++;
      } else {
        db.prepare(`
          UPDATE sessions SET status = 'failed', exit_code = -1, completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ?
        `).run(id);
        cleaned++;
        cleanedIds.push(id);
      }
    }

    // Snapshot the last screen of sessions whose tmux vanished while the server
    // was down (their pty_output survived) BEFORE the startup purge below wipes
    // it — lets them be reopened and restored to their closing state.
    for (const id of cleanedIds) {
      await captureFinalSnapshot(id);
    }

    tlog(`[CLEANUP] done in ${Date.now() - t0}ms (${detached} detached, ${cleaned} cleaned)`);
    if (detached > 0) console.log(`  Found ${detached} detached session(s) available for reconnect`);
    if (cleaned > 0) console.log(`  Cleaned up ${cleaned} dead session(s) from previous run`);

    // Preserve ended rows and their native conversation IDs for explicit resume.
    // A server restart must never create new AI CLI processes.
  } else {
    const stale = db.prepare(`
      SELECT * FROM sessions WHERE status IN ('running', 'pending', 'launching', 'detached')
    `).all() as Session[];

    const terminals=stale.filter(session=>{const adapter=adapterForKnownSession(session);return adapter&&sessionAgentHost(session,adapter)==='terminal';});
    for (const { id, pid } of terminals) {
      if (pid) killOrphanedProcess(pid, id);
    }

    for (const session of terminals) {
      await captureFinalSnapshot(session.id);
      db.prepare(`
        UPDATE sessions SET status = 'failed', exit_code = -1,
          completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?
      `).run(session.id);
    }
    if (stale.length > 0) console.log(`  Preserved ${stale.length} ended session(s) for manual resume`);
  }

  // NOTE: We no longer run killOrphanedClaudeProcesses() here.
  // That function killed ANY claude process not on an AgentManager tmux PTY,
  // which is wrong — users run claude in their own terminals, and adopted
  // sessions have claude on external PTYs. Per-session cleanup above
  // already handles dead AgentManager sessions individually.

  // Restore adoptedSockets from DB so adopted sessions aren't shown as
  // discoverable again after restart.
  try {
    const adopted = db.prepare(`
      SELECT external_socket FROM sessions
      WHERE external_socket IS NOT NULL
      AND status IN ('running', 'pending', 'detached')
    `).all() as { external_socket: string }[];
    for (const row of adopted) {
      if (existsSync(row.external_socket)) {
        adoptedSockets.add(row.external_socket);
      }
    }
    if (adoptedSockets.size > 0) {
      console.log(`  Restored ${adoptedSockets.size} adopted socket(s) from previous run`);
    }
  } catch { /* ignore */ }

  // Purge pty_output for dead sessions — keeps DB lean on startup.
  // Detached sessions are preserved (they need replay data for reconnect).
  try {
    const purged = db.prepare(`
      DELETE FROM pty_output WHERE session_id IN (
        SELECT id FROM sessions WHERE status IN ('completed', 'cancelled', 'failed')
      )
    `).run();
    if (purged.changes > 0) {
      console.log(`  Purged ${purged.changes} pty_output row(s) from dead sessions`);
    }
  } catch { /* ignore */ }
}

/* ================================================================
   Stale pending session watchdog
   ================================================================ */

/** Max time (ms) a session can stay in "pending" before being auto-failed */
const PENDING_SESSION_TIMEOUT_MS = 90_000; // 90 seconds
let _pendingWatchdogTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Start a periodic watchdog that auto-fails sessions stuck in "pending" status.
 * Sessions stay pending until the WebSocket connects and triggers the spawn.
 * If that never happens (e.g. browser tab closed, network issue, or spawn hang),
 * the session stays pending forever — blocking the user from knowing it failed.
 */
export function startPendingSessionWatchdog(): void {
  if (_pendingWatchdogTimer) return;
  _pendingWatchdogTimer = setInterval(() => {
    try {
      const db = getDb();
      const stale = db.prepare(`
        SELECT id FROM sessions
        WHERE status = 'pending'
        AND created_at < datetime('now', '-' || ? || ' seconds')
      `).all(Math.floor(PENDING_SESSION_TIMEOUT_MS / 1000)) as { id: string }[];

      for (const { id } of stale) {
        // Clean up any pending spawn record
        pendingSpawns.delete(id);
        notifySessionLifecycleListeners(id, false);
        const result = db.prepare(`
          UPDATE sessions SET status = 'failed', exit_code = -1,
            completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'pending'
        `).run(id);
        const active = activeSessions.get(id);
        if (active) {
          for (const ws of active.subscribers) {
            try { ws.send(JSON.stringify({ type: 'error', message: 'Session spawn timed out' })); } catch { /* closed */ }
          }
          try { active.worker.send({ type: 'kill' }); } catch { /* worker already gone */ }
          activeSessions.delete(id);
          clearWebSocketOutput(active);
          removeTracker(id);
          stopTerminalCliMonitor(id);
        }
        if (result.changes) broadcastSessionLifecycle(id);
        console.log(`[WATCHDOG] Auto-failed stale pending session ${id}`);
      }
    } catch { /* non-fatal */ }
  }, 30_000); // check every 30s
}

/**
 * Auto-reconnect all detached sessions (tmux or dtach) after server startup.
 * Now non-blocking: forks a worker per session in parallel.
 */
export async function autoReconnectDetachedSessions(): Promise<void> {
  const t0 = Date.now();
  tlog(`[AUTO-RECONNECT] start`);
  if (!config.useDtach && !config.useTmux) { tlog(`[AUTO-RECONNECT] skipped (no tmux/dtach)`); return; }

  // Circuit breaker: skip if restart-looping
  if (isRestartStorm()) {
    console.warn(`  [CIRCUIT BREAKER] Restart storm detected — skipping auto-reconnect to prevent runaway spawning`);
    tlog(`[AUTO-RECONNECT] skipped (restart storm)`);
    return;
  }

  const db = getDb();
  const detached = db.prepare(`
    SELECT id FROM sessions WHERE status = 'detached'
  `).all() as { id: string }[];

  if (detached.length === 0) { tlog(`[AUTO-RECONNECT] no detached sessions`); return; }
  tlog(`[AUTO-RECONNECT] reconnecting ${detached.length} sessions (batch size: ${RECONNECT_BATCH_SIZE})`);

  _reconnecting = true;
  _reconnectTotal = detached.length;
  _reconnectDone = 0;

  // Reconnect in batches to prevent thundering herd of worker spawns
  let reconnected = 0;
  for (let i = 0; i < detached.length; i += RECONNECT_BATCH_SIZE) {
    // Check session cap before each batch
    if (isAtSessionLimit()) {
      console.warn(`  [SESSION CAP] Hit ${MAX_ACTIVE_SESSIONS} active sessions — stopping auto-reconnect (${_reconnectDone}/${detached.length} done)`);
      break;
    }

    const batch = detached.slice(i, i + RECONNECT_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(({ id }) => reconnectSession(id).finally(() => { _reconnectDone++; }))
    );
    reconnected += results.filter(r => r.status === 'fulfilled' && r.value === true).length;
  }

  _reconnecting = false;
  tlog(`[AUTO-RECONNECT] done in ${Date.now() - t0}ms (${reconnected}/${detached.length} reconnected)`);
  if (reconnected > 0) {
    console.log(`  Auto-reconnected ${reconnected} detached session(s)`);
  }
}

/** Resume a crashed session by launching the CLI directly on its exact native
 * conversation. The AgentManager session id stays unchanged, so every project
 * tab continues to point at the same durable row before and after recovery. */
async function resumeCrashedSessionUnlocked(staleSession: Session, projectPath: string, skipCircuitBreaker = false, fresh = false): Promise<void> {
  const db = getDb();
  const sessionId = staleSession.id;
  await waitForSessionReplayFinalization(sessionId);
  await waitForStoppedTerminalWorker(sessionId);
  if (activeSessions.has(sessionId)) return;
  const sessionCliType=agentForSession(staleSession).descriptor.id;
  const nativeSessionId=nativeConversationId(staleSession);if(!nativeSessionId)throw Error(`No native conversation id is stored for ${sessionId}`);
  const adapter=agentForSession(staleSession);
  const context=sessionAgentContext(staleSession,{projectPath,sharedAccess:!staleSession.created_by_user_id||isAdmin(staleSession.created_by_user_id),
    // An explicit reload stops the old worker before preparing the new launch.
    ...await sessionPlatformTools({...staleSession,status:'launching'})});
  const launch=await adapter.launch.prepare(context,'',true),streamSocket=launch.streamSocket;
  if (cancelledSessionLifecycles.has(sessionId)) throw Error('会话恢复已取消');
  const task = staleSession.task;

  // Per-session circuit breaker: don't resume sessions that keep crashing.
  // Skipped for user-initiated manual resume (not a crash loop).
  const resumeCount = (db.prepare(`
    SELECT COUNT(*) as cnt FROM events
    WHERE session_id = ? AND type = 'session_resume'
      AND timestamp > datetime('now', '-5 minutes')
  `).get(sessionId) as { cnt: number })?.cnt || 0;
  if (!skipCircuitBreaker && resumeCount >= MAX_SESSION_RESUMES) {
    console.warn(`  [SESSION CIRCUIT BREAKER] Session ${sessionId} already resumed ${resumeCount} times — marking as failed to prevent crash loop`);
    db.prepare(`
      UPDATE sessions SET status = 'failed', exit_code = -1, completed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(sessionId);
    return;
  }

  console.log(`  Recovering crashed session ${sessionId} (${sessionCliType} conversation ${nativeSessionId}, attempt ${resumeCount + 1}/${MAX_SESSION_RESUMES})`);

  if (launch.sessionHost==='managed'||sessionAgentHost(staleSession,adapter)==='managed') {
    if (launch.nativeId && launch.nativeId !== nativeSessionId) throw Error('Agent resume changed the native identity');
    saveManagedKnowledgeContext(context, nativeSessionId);
    if (launch.sessionHost) getDb().prepare('UPDATE sessions SET agent_session_host=? WHERE id=?').run(launch.sessionHost,sessionId);
    attachManagedAgent(getSession(sessionId)!);
    insertEvent({ session_id: sessionId, project_id: staleSession.project_id ?? undefined, type: 'session_resume', data: {
      task, projectPath, cliType: sessionCliType, nativeSessionId, via: 'native-resume',
    } });
    return;
  }
  const preSpawnFiles=launch.preSpawnFiles;
  const worker = await forkWorker();
  rejectCancelledLifecycle(sessionId, worker);
  const active = wireWorker(sessionId, worker, projectPath, preSpawnFiles);
  active.cols = staleSession.terminal_cols || 120;
  active.rows = staleSession.terminal_rows || 40;

  getOrCreateTracker(sessionId);

  // Mark the same row alive again. The native conversation id is retained, and
  // completed/error fields from the vanished process are cleared.
  db.prepare(`
    UPDATE sessions SET status = 'running', completed_at = NULL, exit_code = NULL, updated_at = datetime('now')
    WHERE id = ?
  `).run(sessionId);

  active.cliType = sessionCliType;
  const sessionCommand = projectCliCommand(
    `session_${sessionCliType}_command`,
    sessionCliType,
    projectPath,
    streamSocket,
  );
  const preparedCommand=!streamSocket&&launch.terminalInstructions?adapter.commands.withInstructions(sessionCommand,launch.terminalInstructions):sessionCommand;
  const agentCommand=adapter.commands.build({task:fresh?'':task,direct:config.useTmux,command:preparedCommand,resumeId:fresh&&launch.freshMode!=='resume'?undefined:nativeSessionId,assignId:fresh&&launch.freshMode!=='resume'?nativeSessionId:undefined,bindingPath:launch.bindingPath,streamSocket});
  worker.send({
    type: 'spawn',
    sessionId,
    projectPath,
    task:fresh?'':task,
    mode: 'session',
    cols: active.cols,
    rows: active.rows,
    useTmux: config.useTmux,
    useDtach: config.useDtach,
    sessionCommand:preparedCommand,
    agentCommand,
    cliType: sessionCliType,
    resumeSessionId:fresh&&launch.freshMode!=='resume'?undefined:nativeSessionId,
    assignSessionId:fresh&&launch.freshMode!=='resume'?nativeSessionId:undefined,
    bindingPath:launch.bindingPath,
    streamSocket:streamSocket,
    terminalProfile:launch.terminalProfile,
    ...workerSandboxPolicy(staleSession.created_by_user_id),
  });
  await active.lifecycleReady;

  if (task === 'Terminal') startTerminalCliMonitor(sessionId, projectPath);

  await adapter.launch.ready(context);

  insertEvent({
    session_id: sessionId,
    type: 'session_resume',
    data: { task, projectPath, cliType: sessionCliType, nativeSessionId, via: 'native-resume' },
  });

  pushSystemEvent(`[Agents] Session ${sessionId} resumed after crash: ${task.slice(0, 60)}`);
}

export function resumeCrashedSession(staleSession: Session, projectPath: string, skipCircuitBreaker = false, fresh = false): Promise<void> {
  return runSessionLifecycle(
    staleSession.id,
    () => resumeCrashedSessionUnlocked(staleSession, projectPath, skipCircuitBreaker, fresh),
    () => undefined,
  );
}

/** User-initiated resume of an ended Claude or Codex conversation. */
export async function resumeSessionById(sessionId: string, skipCircuitBreaker = true, automatic = false): Promise<{ ok: boolean; error?: string }> {
  const session = getSession(sessionId);
  if (!session) return { ok: false, error: 'Session not found' };
  if (isSessionRecordDeleting(sessionId)) {
    return {ok:false,error:'会话正在后台删除'};
  }
  if (activeSessions.has(sessionId) || ['running', 'detached', 'pending', 'released'].includes(session.status)) {
    if (automatic && sessionAgentHost(session)==='managed' && isManagedAgentActive(sessionId)) return {ok:true};
    return { ok: false, error: 'Session is still active' };
  }
  const adapter=agentForSession(session);
  if (automatic && !adapter.launch.canRecoverOnOpen?.(session)) return {ok:false,error:'该会话需要手动恢复'};
  if(!adapter.descriptor.capabilities.resume)return {ok:false,error:'此 Agent 不支持恢复会话'};
  const cliType = adapter.descriptor.label;
  if (!nativeConversationId(session)) return { ok: false, error: `No ${cliType} conversation id was captured — this session cannot be resumed` };
  const workspace = sessionWorkspacePath(session);
  if (!workspace) return { ok: false, error: 'Session workspace not found' };

  const recordResume=beginSessionAction(sessionAgentContext(session),'resume');
  try {
    await runSessionLifecycle(sessionId,async()=>{
      const current=getSession(sessionId);
      if (!current || current.status!==session.status || nativeConversationId(current)!==nativeConversationId(session) ||
          current.agent_environment_id!==session.agent_environment_id || isSessionRecordDeleting(sessionId))
        throw Error('会话状态已变化，请重新读取');
      await resumeCrashedSessionUnlocked(current,workspace,skipCircuitBreaker);
    },()=>{
      const current=getSession(sessionId);
      if(automatic && current && nativeConversationId(current)===nativeConversationId(session) &&
          current.agent_environment_id===session.agent_environment_id && isManagedAgentActive(sessionId))return;
      throw Error('会话正在启动或连接，请稍后重试');
    });
    recordResume('completed');
    return { ok: true };
  } catch(error) {
    recordResume('unknown');
    throw error;
  }
}

/** A stop request can race a pending attach/reload. Let its cancellation
 * finish before attempting permanent deletion, while keeping the wait bounded. */
export async function waitForStoppedSessionLifecycle(sessionId:string):Promise<void> {
  const pending=sessionLifecyclePromises.get(sessionId);
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    if(pending)await Promise.race([pending.catch(()=>{}),new Promise<void>(resolve=>{timer=setTimeout(resolve,8000);})]);
  }
  finally{clearTimeout(timer);}
  await waitForStoppedTerminalWorker(sessionId);
}

async function waitForStoppedTerminalWorker(sessionId: string, worker = stoppingWorkers.get(sessionId)): Promise<void> {
  if(!worker)return;
  await new Promise<void>((resolve,reject)=>{
    if(worker.exitCode!==null||worker.signalCode!==null){resolve();return;}
    const done=()=>{clearTimeout(timeout);resolve();};
    const timeout=setTimeout(()=>{worker.off('exit',done);reject(Error('原终端尚未退出'));},7000);
    worker.once('exit',done);
  });
}

// The local worker reports exit directly. Only detached backends need polling.
async function stopReplacementTerminal(sessionId: string, terminalHosted: boolean) {
  const worker = terminalHosted ? activeSessions.get(sessionId)?.worker : undefined;
  await killSession(sessionId, {preserveLifecycle: true});
  if (!terminalHosted) return;
  const deadline = Date.now() + 7000;
  await waitForStoppedTerminalWorker(sessionId, worker);
  while ((config.useTmux && await tmuxExistsAsync(sessionId)) ||
         (config.useDtach && await dtachExistsAsync(sessionId))) {
    if (Date.now() >= deadline) throw Error('原终端尚未完全退出');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** Explicitly replace only this tab's terminal client. Keep the native thread,
 * saved conversation and UI identity, and wait for the old wrapper to die. */
type SessionReloadResult={ok:boolean;error?:string;client_version?:string;submission?:'rejected'|'unknown';awaiting_idle?:boolean;warning?:string};
const sessionReloads=new Map<string,Promise<SessionReloadResult>>();
export function canPromoteTerminalConversation(session:Session) {
  return session.mode==='terminal' && !!nativeConversationId(session) && !!agentForSession(session).launch.supportsPlatformTools;
}

function canPromoteForUser(session:Session,userId:string) {
  const agent=agentForSession(session).descriptor.id;
  return session.created_by_user_id===userId && userCanUseToolForProject(userId,session.project_id,'session',agent) &&
    userCanUseSessionTool(userId,session.id,agent,'session','write');
}

export function reloadAgentSessionById(sessionId:string,options:{idleOnly?:boolean;promoteForUser?:string}={}):Promise<SessionReloadResult> {
  const pending=sessionReloads.get(sessionId);if(pending)return pending;
  if(sessionLifecyclePromises.has(sessionId))return Promise.resolve({ok:false,error:'会话正在启动或连接，请稍后重载'});
  const original=getSession(sessionId);
  const promote=!!original&&!!options.promoteForUser&&canPromoteTerminalConversation(original);
  if(promote){
    if(!canPromoteForUser(original,options.promoteForUser!))return Promise.resolve({ok:false,error:'当前用户没有将此终端切换为对话的权限'});
    const adapter=agentForSession(original);
    const convert=adapter.lifecycle.promoteTerminalConversation;
    if(convert){
      const context=sessionAgentContext(original);
      const operation=(async()=>{
        try{
          const runtime=await adapter.runtime.read(context);
          if(!canReplaceAgentConversation(runtime)||await adapter.input.hasQueuedFollowUp?.(context))
            return {ok:false,error:'等待当前任务结束后切换为对话',awaiting_idle:true};
          const current=getSession(sessionId);
          if(!current||current.mode!==original.mode||nativeConversationId(current)!==context.nativeId||
             current.agent_environment_id!==original.agent_environment_id||!canPromoteForUser(current,options.promoteForUser!))
            return {ok:false,error:'会话已变化，请重新读取'};
          const result=await convert(context);
          if(result.ok)insertEvent({session_id:sessionId,type:'session_reload',data:{
            nativeSessionId:nativeConversationId(getSession(sessionId)!),conversationPromoted:true,
          }});
          return result;
        }catch(error){return {ok:false,error:error instanceof Error?error.message:'无法把旧标签切换为对话'};}
      })();
      sessionReloads.set(sessionId,operation);
      return operation.finally(()=>{if(sessionReloads.get(sessionId)===operation)sessionReloads.delete(sessionId);});
    }
  }
  const operation=runSessionLifecycle<SessionReloadResult>(sessionId,async()=>{
    const session=getSession(sessionId);
    if(!session||!nativeConversationId(session)||!agentForSession(session).descriptor.capabilities.reload)return {ok:false,error:'此 agent 没有可重载的原生会话'};
    const adapter=agentForSession(session),context=sessionAgentContext(session,{sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id)});
    const project=context.projectPath ? {path:context.projectPath} : undefined;
    if(!project?.path)return {ok:false,error:'找不到会话项目目录，原会话已保留'};
    const recordReload=beginSessionAction(context,'reload');
    try {
      const version=await adapter.lifecycle.preflight(context);
      if(cancelledSessionLifecycles.has(sessionId))throw Error('重载已取消');
      if(promote && !canReplaceAgentConversation(await adapter.runtime.read(context)))return {ok:false,error:'等待当前任务结束后切换为对话',awaiting_idle:true};
      if(!promote&&options.idleOnly&&(await adapter.runtime.read(context)).state!=='idle'){recordReload('failed');return {ok:false,error:'会话仍在执行或等待交互，已保留当前任务，请完成后再接入实时输出'};}
      await captureTabConversationMemory(context);
      if(cancelledSessionLifecycles.has(sessionId))throw Error('重载已取消');
      const terminalHosted=sessionAgentHost(session,adapter)==='terminal';
      await stopReplacementTerminal(sessionId, terminalHosted);
      if(cancelledSessionLifecycles.has(sessionId)||!getSession(sessionId))throw Error('重载已取消');
      if(promote){
        if(!canPromoteForUser(session,options.promoteForUser!))throw Error('会话权限已变化');
        getDb().prepare("UPDATE sessions SET mode='session',agent_session_host='managed',status='launching',task=CASE WHEN task='Terminal' THEN '' ELSE task END WHERE id=?").run(sessionId);
      }
      try{await resumeCrashedSessionUnlocked(getSession(sessionId)!,project.path,true);}
      catch(error){
        if(promote)getDb().prepare("UPDATE sessions SET mode=?,agent_session_host=?,status=?,task=? WHERE id=? AND status='launching'")
          .run(session.mode,session.agent_session_host??null,session.status==='running'?'failed':session.status,session.task,sessionId);
        throw error;
      }
      insertEvent({session_id:sessionId,type:'session_reload',data:{nativeSessionId:nativeConversationId(session),clientVersion:version}});
      recordReload('completed');
      return {ok:true,...version?{client_version:version}:{}};
    }catch(error){recordReload('unknown');return {ok:false,error:error instanceof Error?error.message:'重载失败，历史已保留，请重试'};}
  },()=>({ok:false,error:'会话正在启动或连接，请稍后重载'}));
  sessionReloads.set(sessionId,operation);
  return operation.finally(()=>{if(sessionReloads.get(sessionId)===operation)sessionReloads.delete(sessionId);});
}

export const reloadCodexSessionById=reloadAgentSessionById;

/** A terminal-only legacy engine writes text only on completion. Upgrade it
 * after an explicit chat send, before submitting that input, while idle. The
 * caller has already received notLoaded from the shared engine, so no user
 * input has been accepted there. Never load the same thread in two engines. */
export {CodexStreamingUpgradeError,ensureCodexConversationStreaming} from './agents/codex/upgrade.js';

/** Explicit operations on this tab only; share the existing lifecycle lock. */
export function compactSessionConversation(sessionId:string,expectedNativeId?:string):Promise<SessionReloadResult> {
  if(sessionLifecyclePromises.has(sessionId))return Promise.resolve({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'});
  return runSessionLifecycle(sessionId,async()=>{
    const session=getSession(sessionId);
    if(!session||!nativeConversationId(session))return {ok:false,error:'请先连接原生会话'};
    if(expectedNativeId&&nativeConversationId(session)!==expectedNativeId)return {ok:false,error:'原生会话已变化，请重新检查后再压缩',submission:'rejected'};
    const adapter=agentForSession(session),context=sessionAgentContext(session,{sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id)});
    const recordCompact=beginSessionAction(context,'compact');
    try {
      await captureTabConversationMemory(context);
      if(cancelledSessionLifecycles.has(sessionId))throw Error('压缩已取消');
      await adapter.lifecycle.compact(context);
      recordCompact('accepted');return {ok:true};
    }
    catch(error){const submission=(error as {submission?:'rejected'|'unknown'})?.submission||'rejected';recordCompact(submission==='unknown'?'unknown':'failed');return {ok:false,error:error instanceof Error?error.message:'压缩请求失败',submission};}
  },()=>({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'}));
}

export function newSessionConversation(
  sessionId:string,
  preference?:import('./agents/types.js').ModelPreference,
  replacement?:{
    environmentId?:string;
    copiesHistory?:boolean;
    promoteToConversation?:boolean;
    prepare:(context:import('./agents/types.js').AgentContext)=>Promise<string>;
  },
  expectedNativeId?:string,
  targetEnvironmentId?:string,
  options?:{
    automated?:boolean;
    verifySource?:()=>Promise<void>;
    deferArchive?:boolean;
    brief?:boolean;
    preparationMs?:number;
    autoHandoffUserId?:string;
    transfer?: EngineTransfer;
    move?: ProjectMove;
  },
):Promise<SessionReloadResult&{
  history_id?:string;
  previous_conversation_deletion?:'pending'|'failed';
  account_handoff?:{native_id:string;environment_id:string};
}> {
  if(sessionLifecyclePromises.has(sessionId))return Promise.resolve({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'});
  return runSessionLifecycle(sessionId,async()=>{
    const started = performance.now();
    const session=getSession(sessionId);
    if(!session||!nativeConversationId(session))return {ok:false,error:'请先连接原生会话'};
    if(session.private_knowledge_state==='isolated')return {ok:false,error:'共享对话仅支持在当前会话中继续'};
    if(expectedNativeId&&nativeConversationId(session)!==expectedNativeId)return {ok:false,error:'原生会话已变化，请重新检查后再新开'};
    const adapter=agentForSession(session),context=sessionAgentContext(session,{sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id)});
    const sourceEnvironment=session.agent_environment_id||'native';
    const transfer = options?.transfer;
    const move = options?.move;
    if (transfer && (!preference || expectedNativeId !== transfer.expected_native_id))
      return {ok:false,error:'缺少目标模型或来源会话信息'};
    const target = transfer ? getAgent(transfer.agent_id) : adapter;
    const targetSession = transfer ? {
      ...session, agent_id: transfer.agent_id, cli_type: transfer.agent_id, agent: target.descriptor,
      agent_environment_id: transfer.environment_id, agent_session_host: 'managed' as const,
      native_session_id: null, codex_session_id: null, claude_session_id: null,
    } : undefined;
    let imported = '';
    const checkTransfer = () => {
      if (!transfer) return;
      const current = checkSource();
      if (!session.created_by_user_id || adapter.descriptor.id !== transfer.expected_agent_id ||
          !canTransferTo(current, session.created_by_user_id, transfer)) throw Error('会话或目标 Engine 权限已变化');
    };
    let environmentChange=targetEnvironmentId!==undefined && targetEnvironmentId!==sourceEnvironment;
    const checkTarget=(id=targetEnvironmentId)=>{
      if(!id||!session.created_by_user_id)throw Error('无法确认目标账号权限');
      assertEnvironmentUse(adapter.descriptor.id,id,session.created_by_user_id);
      if(!canControlEnvironment(id,session.created_by_user_id,adapter.descriptor.id))throw Error('无权控制目标账号');
    };
    const checkSource=()=>{
      const current=getSession(sessionId);
      if(!current||nativeConversationId(current)!==context.nativeId||
        current.agent_id!==session.agent_id||current.project_id!==session.project_id||
        current.mode!==session.mode||(current.agent_environment_id||'native')!==sourceEnvironment)
        throw Error(expectedNativeId?'原会话已变化，未发送简要历史':'原会话已变化，请重新打开后重试');
      if(replacement?.promoteToConversation&&(!current.created_by_user_id||current.created_by_user_id!==session.created_by_user_id||
        !canPromoteForUser(current,current.created_by_user_id)))throw Error('会话权限已变化');
      return current;
    };
    if(environmentChange){
      if(!expectedNativeId||!adapter.lifecycle.prepareFreshInEnvironment)return {ok:false,error:'此 Agent 不支持在目标账号创建独立会话'};
      try{checkTarget();}catch(error){return {ok:false,error:error instanceof Error?error.message:'目标账号不可用'};}
    }
    const checkFollowUps = options?.automated || transfer || move;
    if(expectedNativeId){
      try{
        if(!canReplaceAgentConversation(await adapter.runtime.read(context)) ||
          checkFollowUps && await adapter.input.hasQueuedFollowUp?.(context))
          return {ok:false,error:'原会话尚未结束，请等待当前任务完成后再新开'};
      }
      catch{return {ok:false,error:'无法确认原会话状态，请稍后再试'};}
    }
    const project=context.projectPath ? {path:context.projectPath} : undefined;
    if(!project?.path)return {ok:false,error:'找不到项目目录，原会话已保留'};
    const recordNew=beginSessionAction(context,replacement?'environment':'new');
    let fresh:string|undefined,history:string|undefined,activated=false,stopped=false,restoreFresh:(()=>void)|undefined;
    let memoryUnavailable = false, usageIncomplete = false;
    // Only environment changes and full history transfers keep the source binding.
    const keepSource = !!replacement || transfer?.mode === 'full';
    const archiveInBackground = options?.deferArchive && !keepSource;
    const binding=(id:string)=>adapter.lifecycle.bind(context,id);
    let checkHandoffAccess:(()=>void)|undefined;
    let accountHandoff:{native_id:string;environment_id:string}|undefined;
    try {
      checkTransfer();
      if (move) {
        checkProjectMove(checkSource(),move);
        imported = await prepareEngineHistory(context,'brief');
        checkProjectMove(checkSource(),move);
      }
      const movingSession = move && {...session,project_id:move.target,status:'launching' as const};
      const destination = movingSession ? sessionAgentContext(movingSession,{sharedAccess:true,projectMoveBrief:imported,sourceProjectPath:project.path})
        : targetSession ? sessionAgentContext(targetSession, {sharedAccess:true}) : context;
      restoreFresh=target.lifecycle.freshRollback?.(destination);
      await target.lifecycle.preflight(destination);
      const promote=replacement?.promoteToConversation===true;
      const preparingSession=replacement?.copiesHistory&&!sessionStatusMayHaveProcess(session.status)
        ?{...session,status:'launching'}:session;
      const launchSession=movingSession ?? targetSession ?? (promote?{...preparingSession,mode:'session' as const}:preparingSession);
      const platformTools=await sessionPlatformTools(launchSession);
      if((promote||move)&&!platformTools.platformToolEnvironment)throw Error('无法配置平台身份，原会话已保留');
      const launchContext={...destination,session:launchSession,projectPath:move?.path ?? project.path,...platformTools};
      // Codex connects to MCP during the fork, before the new binding is active.
      const setLaunchStatus=preparingSession!==session&&platformTools.platformToolEnvironment
        ?getDb().prepare(`UPDATE sessions SET status=? WHERE id=? AND status=?
          AND COALESCE(native_session_id,codex_session_id,claude_session_id)=?`):undefined;
      if(setLaunchStatus&&setLaunchStatus.run('launching',sessionId,session.status,context.nativeId).changes!==1)
        throw Error('agent 状态已变化，切换尚未执行');
      let prepared:string;
      try{
        if(preference&&!replacement&&!environmentChange&&!transfer){
          if(!(adapter.lifecycle.supportsFreshModel ?? (await adapter.controls.read(context)).supports_fresh_model))throw Error('此 Agent 尚不支持为新会话指定模型');
          preference=options?.autoHandoffUserId&&targetEnvironmentId===undefined
            ?await adapter.controls.validate(context,preference,{forFresh:true})
            :await adapter.controls.validate(context,preference);
        }
        if (transfer && preference) {
          imported = await prepareEngineHistory(context, transfer.mode);
          checkSource();
          checkTransfer();
          const plan = await target.launch.prepare({...launchContext, engineTransfer:{preference, history:imported}}, '', false);
          if (!plan.nativeId || (plan.sessionHost ?? target.descriptor.sessionHost) !== 'managed') throw Error('目标 Engine 未就绪');
          prepared = plan.nativeId;
        } else if (movingSession) {
          prepared=await withPreparingConversation(movingSession,()=>adapter.lifecycle.prepareFresh(launchContext,preference));
        } else prepared=replacement?await (promote?withPreparingConversation(session,()=>replacement.prepare(launchContext)):replacement.prepare(launchContext)):environmentChange
          ?await adapter.lifecycle.prepareFreshInEnvironment!(launchContext,targetEnvironmentId!,preference)
          :await adapter.lifecycle.prepareFresh(launchContext,preference);
      }catch(error){
        const actor=options?.autoHandoffUserId,prepare=adapter.lifecycle.prepareFreshInEnvironment;
        if(replacement||targetEnvironmentId!==undefined||!actor||!prepare||!(error instanceof AgentAccountHandoffError)||
          !adapter.quota.handoffReason?.(context,error)||!canHandoffSessionAccount(checkSource(),actor))throw error;
        const checkAccess=()=>{
          if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
          if(!canHandoffSessionAccount(checkSource(),actor))throw Error('会话权限已变化');
        };
        const verifySource=async()=>{
          checkAccess();
          await options?.verifySource?.();
          checkAccess();
        };
        const handoffContext={...launchContext,actorUserId:actor};
        const visited=new Set([sourceEnvironment]);
        const next=await trySessionHandoffTargets(handoffContext,sessionHandoffTargets(handoffContext,visited),visited,verifySource,
          async(target,stillEligible)=>{
            try{
              checkTarget(target.id);
              const id=await prepare(handoffContext,target.id,preference);
              return {id,target,stillEligible};
            }catch(error){
              if(error instanceof AgentSubmissionError&&error.submission==='unknown')throw error;
            }
          });
        if(!next)throw Error(error.reason==='model_unsupported'
          ?'当前账号无法使用所选模型，未找到能用该模型开启会话的备用订阅账号'
          :'当前账号额度已用尽，备用订阅账号均未能开启会话');
        targetEnvironmentId=next.target.id;
        environmentChange=true;
        prepared=next.id;
        checkHandoffAccess=()=>{
          checkAccess();
          checkTarget();
          if(!next.stillEligible())throw Error('备用账号权限已变化');
        };
      }finally{
        setLaunchStatus?.run(session.status,sessionId,'launching',context.nativeId);
      }
      const existingIdentity=getDb().prepare(`SELECT 1 FROM sessions WHERE COALESCE(agent_id,cli_type)=?
        AND COALESCE(native_session_id,codex_session_id,claude_session_id)=? LIMIT 1`).get(target.descriptor.id,prepared);
      if(!prepared||prepared===context.nativeId||existingIdentity)throw Error('新会话未返回独立的原生标识');
      fresh=prepared;
      if(environmentChange)checkTarget();
      checkSource();
      if(expectedNativeId){
        if(!canReplaceAgentConversation(await adapter.runtime.read(context)) ||
          checkFollowUps && await adapter.input.hasQueuedFollowUp?.(context))
          throw Error('准备期间原会话开始运行，未发送简要历史');
        checkSource();
      }
      await options?.verifySource?.();
      checkTransfer();
      checkHandoffAccess?.();
      checkSource();
      if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
      history=snapshotConversation(sessionId);
      // This row is the rollback source until the replacement is ready.
      sessionLifecyclePromises.set(history,sessionLifecyclePromises.get(sessionId)!);
      const terminalHosted=sessionAgentHost(session,adapter)==='terminal';
      await stopReplacementTerminal(sessionId, terminalHosted);
      stopped=true;
      if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
      await waitForSessionReplayFinalization(sessionId);
      checkSource();
      if (!replacement?.copiesHistory && !archiveInBackground) memoryUnavailable = await captureTabConversationMemory(context) === 'unavailable';
      if (move && memoryUnavailable) throw Error('无法归档原会话，已取消移动');
      if (keepSource || options?.automated || transfer) {
        await flushSessionFactsBeforeDelete(context).catch(() => { usageIncomplete = true; });
      }
      if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
      checkSource();
      checkHandoffAccess?.();
      if(environmentChange)checkTarget();
      checkTransfer();
      getDb().prepare('DELETE FROM session_snapshots WHERE session_id=?').run(sessionId);
      if (move) checkProjectMove(checkSource(),move);
      getDb().transaction(()=>{
        activateFreshConversation(sessionId,history!,fresh!,targetSession);
        if (move) {
          getDb().prepare("UPDATE sessions SET project_id=?,created_at=?,status='launching' WHERE id=?")
            .run(move.target,session.created_at,sessionId);
          saveEngineHistory(sessionId,fresh!,imported,move.sourceLabel,'brief');
        }
        if (targetSession && transfer) {
          getDb().prepare(`UPDATE sessions SET agent_environment_id=?, agent_session_host='managed', task=?, created_at=?, status='launching' WHERE id=?`)
            .run(targetSession.agent_environment_id,session.task,session.created_at,sessionId);
          saveEngineHistory(sessionId,fresh!,imported,adapter.descriptor.label,transfer.mode);
        }
        if(environmentChange)getDb().prepare('UPDATE sessions SET agent_environment_id=? WHERE id=?').run(targetEnvironmentId==='native'?null:targetEnvironmentId,sessionId);
        if(!transfer && (options?.automated||promote||move)){
          getDb().prepare('UPDATE sessions SET task=? WHERE id=?').run(session.task,sessionId);
          getDb().prepare(`INSERT OR IGNORE INTO user_ui_state(user_id,key,value,updated_at)
            SELECT user_id,?,value,updated_at FROM user_ui_state WHERE key=?`).run(`session-control:${sessionId}`,`session-control:${history}`);
        }
        if(replacement){
          if(replacement.environmentId)getDb().prepare('UPDATE sessions SET agent_environment_id=?,task=?,created_at=? WHERE id=?').run(replacement.environmentId,session.task,session.created_at,sessionId);
          else getDb().prepare('UPDATE sessions SET agent_environment_id=NULL,task=?,created_at=? WHERE id=?').run(session.task,session.created_at,sessionId);
          if(replacement.copiesHistory)getDb().prepare("UPDATE sessions SET status='launching' WHERE id=?").run(sessionId);
          if(promote)getDb().prepare("UPDATE sessions SET mode='session',agent_session_host='managed',task=CASE WHEN task='Terminal' THEN '' ELSE task END WHERE id=?").run(sessionId);
          getDb().prepare('INSERT OR IGNORE INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) SELECT ?,client_id,input_key,input_text,attachments FROM conversation_attachments WHERE session_id=?').run(sessionId,history);
          getDb().prepare('INSERT OR IGNORE INTO conversation_batches(session_id,client_id,parts,message_id) SELECT ?,client_id,parts,message_id FROM conversation_batches WHERE session_id=?').run(sessionId,history);
          getDb().prepare('INSERT OR IGNORE INTO conversation_input_sources(session_id,client_id,kind,label,message_id) SELECT ?,client_id,kind,label,message_id FROM conversation_input_sources WHERE session_id=?').run(sessionId,history);
          getDb().prepare('UPDATE conversation_input_links SET native_id=? WHERE session_id=?').run(fresh,sessionId);
        }
      })();activated=true;
      if (targetSession || move) await target.lifecycle.bind(destination, fresh);
      else await binding(fresh);
      await resumeCrashedSessionUnlocked(getSession(sessionId)!,move?.path ?? project.path,true,true);
      const current=getSession(sessionId);
      if(!current||nativeConversationId(current)!==fresh||!isSessionActive(sessionId))throw Error('新会话尚未就绪');
      if (move) {
        checkProjectMove(current,move,true);
      }
      if (transfer) {
        sessionAccessChanged(sessionId);
        broadcastEphemeral({type:'session.environment', session_id:sessionId, project_id:session.project_id??undefined});
      }
      if (!replacement?.copiesHistory && transfer?.mode !== 'full')
        await finishTabConversation(context, options?.brief || transfer?.mode === 'brief' ? 'brief' : 'new',
          Math.round(performance.now() - started) + (options?.preparationMs ?? 0));
      insertEvent({session_id:sessionId,type:'conversation_new',data:{previousSessionId:history,nativeSessionId:fresh}});
      recordNew('completed',{related_native_id:fresh});
      recordSessionBinding(current,fresh,context.nativeId);
      if(replacement)beginSessionAction(sessionAgentContext(current),'environment',{related_native_id:context.nativeId??undefined})('completed');
      if(replacement?.copiesHistory)await transferTabConversationMemory(context,fresh,replacement.environmentId??'native');
      if (move) {
        checkProjectMove(current,move,true);
        finishProjectMove(sessionId,move);
        sessionAccessChanged(sessionId);
        broadcastEphemeral({type:'session.environment',session_id:sessionId,project_id:move.target});
      }
      if(checkHandoffAccess){
        accountHandoff={native_id:fresh,environment_id:targetEnvironmentId!};
        broadcastEphemeral({type:'session.environment',session_id:sessionId,project_id:session.project_id??undefined});
      }
    } catch(error) {
      recordNew('unknown');
      try{restoreFresh?.();}catch{/* Preserve the original failure. */}
      if(history){
        if(activated){
          try {
            await stopReplacementTerminal(sessionId, true);
          } catch {
            return {ok:false,error:'新会话启动失败，旧会话已保留在项目会话记录中，请从历史恢复。'};
          }
          await waitForSessionReplayFinalization(sessionId);
          restoreConversationSnapshot(sessionId,history);await binding(nativeConversationId(session)!);
        }
        // Keep the history snapshot on pre-activation failure, including a
        // concurrent Close. Never undo an explicit user cancellation.
        if(stopped&&!cancelledSessionLifecycles.has(sessionId))await resumeCrashedSessionUnlocked(getSession(sessionId)!,project.path,true).catch(()=>{});
      }
      if(fresh){
        const failed = move ? sessionAgentContext({...session,project_id:move.target,native_session_id:fresh}) : targetSession ? sessionAgentContext({...targetSession,native_session_id:fresh}) : {...context,nativeId:fresh};
        const discard = (environmentChange||expectedNativeId) && target.lifecycle.discardFresh || target.lifecycle.release;
        await discard(failed).catch(()=>{});
      }
      return {ok:false,error:error instanceof Error?error.message:'新开失败，原会话历史已保留',
        ...(error instanceof AgentSubmissionError&&error.submission==='unknown'?{submission:'unknown' as const}:{})};
    } finally {
      if(history){
        sessionLifecyclePromises.delete(history);
        cancelledSessionLifecycles.delete(history);
        notifySessionLifecycleListeners(history,false);
      }
    }

    // Refill only after a committed replacement (including account transfers).
    // A failed optimization must never change the result of the switch.
    if(target.lifecycle.warmFresh){
      const next=getSession(sessionId);
      if(next&&nativeConversationId(next)===fresh)
        void target.lifecycle.warmFresh(sessionAgentContext(next,{actorUserId:next.created_by_user_id??undefined}),'switch').catch(()=>{});
    }
    const handoffReceipt=accountHandoff?{account_handoff:accountHandoff}:{};
    if(keepSource){
      if(!replacement)getDb().prepare('DELETE FROM conversation_input_links WHERE session_id=? AND native_id=?').run(sessionId,context.nativeId);
      const warnings:string[]=[];
      if (usageIncomplete) warnings.push('旧会话的区间用量尚未完整保存，原始历史已保留。');
      try{await adapter.lifecycle.release(context);}catch{warnings.push('新会话已打开，旧会话后台终端回收未确认，请在历史中检查。');}
      return {ok:true,history_id:history,...handoffReceipt,...warnings.length?{warning:warnings.join(' ')}:{}};
    }
    // The old row retains its original native binding for background cleanup.
    if (memoryUnavailable) return {ok:true,history_id:history,...handoffReceipt,previous_conversation_deletion:'failed',
      warning:'未能读取旧会话进行归档，旧会话仍保留在项目历史中。'};
    try {
      const db=getDb();
      const queued=db.transaction(()=>{
        db.prepare('DELETE FROM conversation_input_links WHERE session_id=? AND native_id=?')
          .run(sessionId,context.nativeId);
        return enqueueSessionRecordDeletion(history!, archiveInBackground ? sessionId : undefined);
      })();
      if(queued)return {ok:true,previous_conversation_deletion:'pending',history_id:history,...handoffReceipt};
    } catch {/* Leave the old record available if enqueueing failed. */}
    return {ok:true,previous_conversation_deletion:'failed',history_id:history,...handoffReceipt,
      warning:'新会话已打开，未能安排旧会话删除，请在项目会话记录中重试。'};
  },()=>({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'}));
}

/**
 * Reattach persisted tabs only when their terminal wrapper is still alive.
 * Never create a new CLI process from an automatic browser connection.
 */
export function recoverSessionOnAttach(sessionId: string): Promise<boolean> {
  if (isSessionRecordDeleting(sessionId)) return Promise.resolve(false);
  const remote=getSession(sessionId);if(remote&&['running','detached'].includes(remote.status)&&sessionAgentHost(remote)==='managed'&&nativeConversationId(remote)){attachManagedAgent(remote);return Promise.resolve(true);}
  if (isSessionActive(sessionId)) return Promise.resolve(true);
  const existing = sessionRecoveryPromises.get(sessionId);
  if (existing) return existing;

  const recovery = (async () => {
    await waitForSessionReplayFinalization(sessionId);
    if (isSessionActive(sessionId)) return true;
    const db = getDb();
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as Session | undefined;
    if (
      !session
      || !['running', 'detached', 'pending', 'completed', 'failed'].includes(session.status)
      || !session.project_id
      || !nativeConversationId(session)
    ) return false;
    const project = db.prepare('SELECT path FROM projects WHERE id = ?').get(session.project_id) as { path: string } | undefined;
    if (!project?.path) return false;

    // A wrapper may still exist while only the server-side status is stale.
    const tmuxAlive = config.useTmux ? await tmuxExistsAsync(sessionId) : false;
    const dtachAlive = config.useDtach ? await dtachExistsAsync(sessionId) : false;
    if (tmuxAlive || dtachAlive) {
      db.prepare("UPDATE sessions SET status = 'detached', updated_at = datetime('now') WHERE id = ?").run(sessionId);
      return reconnectSession(sessionId);
    }

    // Browser reconnects and restored tabs are not explicit authorization to
    // start a new CLI. The resume endpoint handles the user's Resume action.
    return false;
  })().catch((err) => {
    console.error(`[RECOVER] Failed to restore persisted session ${sessionId}:`, err);
    return false;
  }).finally(() => {
    sessionRecoveryPromises.delete(sessionId);
  });

  sessionRecoveryPromises.set(sessionId, recovery);
  return recovery;
}

/** Import an existing native conversation as a platform session. No prompt is submitted. */
export async function resumeAgentConversation(projectPath:string,projectId:string|null,agentId:string,nativeId:string,task:string,createdByUserId?:string):Promise<Session>{
 const adapter=getAgent(agentId);if(!adapter.descriptor.capabilities.resume)throw Error('Agent does not support resume');
 const context={session:{agent_id:agentId,cli_type:agentId},nativeId,projectPath};await adapter.lifecycle.preflight(context);
 const db=getDb(),id=nanoid(12);
 const privateSource = db.prepare(`
   SELECT created_by_user_id,private_knowledge_state FROM sessions WHERE project_id IS ? AND private_knowledge_state IN ('used','isolated')
     AND COALESCE(agent_id,cli_type)=? AND COALESCE(native_session_id,claude_session_id,codex_session_id)=?
   ORDER BY private_knowledge_state='isolated' DESC LIMIT 1
 `).get(projectId || null, agentId, nativeId) as { created_by_user_id: string | null; private_knowledge_state:string } | undefined;
 if (privateSource && (privateSource.private_knowledge_state==='isolated' || privateSource.created_by_user_id !== createdByUserId)) throw Error('Conversation not found');
 db.prepare(`INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id,private_knowledge_state)
   VALUES(?,?,?,'completed',?,?,?,?)`).run(id,projectId||null,task||'Resumed session',agentId,nativeId,createdByUserId||null,privateSource ? 'used' : 'available');
 const session=getSession(id)!;storeAgentNativeId(session,nativeId);
 try{await resumeCrashedSession(session,projectPath,true);}catch(error){db.prepare("UPDATE sessions SET status='failed' WHERE id=?").run(id);throw error;}
 return getSession(id)!;
}
/** Compatibility entry point for the existing Claude history route. */
export function resumeClaudeSession(projectPath:string,projectId:string|null,nativeId:string,task:string,createdByUserId?:string):Promise<Session>{return resumeAgentConversation(projectPath,projectId,'claude',nativeId,task,createdByUserId);}

export function isSessionRecordDeleting(sessionId: string): boolean {
  const deletion = sessionRecordDeletion(sessionId);
  return purgingSessionRecords.has(sessionId) || deletion?.state === 'pending' || !!deletion?.close_tab;
}

export function canQueueSessionRecordDeletion(sessionId: string): boolean {
  const session = getSession(sessionId);
  return !!session && !sessionStatusMayHaveProcess(session.status) && !activeSessions.has(sessionId) && !isManagedAgentActive(sessionId)
    && !stoppingWorkers.has(sessionId) && !sessionLifecyclePromises.has(sessionId) && !purgingSessionRecords.has(sessionId);
}

/**
 * Permanently delete an ended session and its adapter-owned history. Durable
 * source cleanup runs before removing the visible record, which allows retries.
 */
export async function purgeSessionRecord(sessionId: string, options?: {background:boolean;closeTab?:boolean}): Promise<{ ok: boolean; error?: string }> {
  const db = getDb();
  const session = getSession(sessionId);
  if (!session) return { ok: false, error: 'Session not found' };
  if (hasEnabledScheduledTasks(sessionId)) return {ok:false,error:scheduledTabCloseConflict.error};
  if (!options?.background && sessionRecordDeletionState(sessionId) === 'pending') {
    return {ok:false,error:'会话正在后台删除'};
  }
  if (sessionRecordArchiveState(sessionId) === 'pending') {
    return { ok: false, error: '旧会话正在归档，请等待归档完成后再删除此 agent' };
  }
  if (!canQueueSessionRecordDeletion(sessionId)) return {ok:false,error:'Stop the session before deleting it'};
  purgingSessionRecords.add(sessionId);
  const context=sessionAgentContext(session);
  const recordDelete=beginSessionAction(context,'delete');
  try {
    const adapter=agentForSession(session);
    const platformOnly = options?.background && sessionRecordDeletion(sessionId)?.platform_only;
    let sharedHistory = false;
    if(!platformOnly && context.nativeId){
      const linked=db.prepare(`SELECT id,status FROM sessions WHERE id!=? AND COALESCE(agent_id,cli_type)=?
        AND COALESCE(agent_environment_id,'native')=? AND COALESCE(native_session_id,codex_session_id,claude_session_id)=?`)
        .all(sessionId,adapter.descriptor.id,session.agent_environment_id||'native',context.nativeId) as Array<{id:string;status:string}>;
      sharedHistory = !!options?.closeTab && linked.length > 0;
      if(!sharedHistory && linked.some(row=>sessionStatusMayHaveProcess(row.status)||isSessionActive(row.id)||stoppingWorkers.has(row.id))){
        recordDelete('failed');
        return {ok:false,error:'同一原生会话仍在其他 agent 执行，原始历史已保留'};
      }
    }
    const archiveTabId = sessionRecordArchiveTarget(sessionId);
    if (archiveTabId) {
      const target = getSession(archiveTabId);
      if (!target || target.created_by_user_id !== session.created_by_user_id || target.project_id !== session.project_id) {
        throw Error('原 agent 不可用，旧会话历史已保留');
      }
      const archived = await captureTabConversationMemory(context, undefined, false, archiveTabId);
      if (archived !== 'saved' && archived !== 'empty') throw Error('无法归档旧会话，原始历史已保留');
      completeSessionRecordArchive(sessionId, archiveTabId);
    }
    if (!platformOnly) {
      await flushSessionFactsBeforeDelete(context);
      await adapter.statistics.facts?.preserveAccountUsage?.(context);
    }
    if(!platformOnly && context.nativeId && !sharedHistory){
      try{await adapter.lifecycle.release(context);}catch{/* An unavailable runtime can still have a deletable history file. */}
      if(!adapter.identity.purgeHistory)throw Error('此 Agent 尚不支持删除原始对话');
      await adapter.identity.purgeHistory(context);
    }
    const current=getSession(sessionId);
    if(!current||activeSessions.has(sessionId)||sessionStatusMayHaveProcess(current.status)){recordDelete('unknown');return {ok:false,error:'会话状态已变化，原记录已保留，请确认会话已停止后重试'};}
    await removeTabConversationMemory(sessionId);
    try{adapter.identity.purge?.(context);}catch{/* non-fatal platform binding cleanup */}
    const copies=db.transaction(()=>{
      const copies=enqueueRecipientClosures(sessionId);
      try { db.prepare('DELETE FROM pty_output WHERE session_id = ?').run(sessionId); } catch { /* ignore */ }
      try { db.prepare('DELETE FROM session_snapshots WHERE session_id = ?').run(sessionId); } catch { /* ignore */ }
      try { db.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId); } catch { /* ignore */ }
      db.prepare('DELETE FROM user_ui_state WHERE key = ?').run(`session-control:${sessionId}`);
      db.prepare('UPDATE tasks SET session_id = NULL WHERE session_id = ?').run(sessionId);
      retainDeletedChildUsage(session);
      if (options?.closeTab && !session.project_id) {
        // Delete before sessions sets the link to NULL, so the web tab and subscriptions cascade too.
        db.prepare('DELETE FROM platform_ai_conversations WHERE session_id=? AND user_id=?')
          .run(sessionId,session.created_by_user_id);
      }
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      if (options?.background && session.project_id && session.created_by_user_id) {
        removeSessionTabs(sessionId, { projectId: session.project_id, userId: session.created_by_user_id });
      }
      return copies;
    })();
    for(const copy of copies){
      sessionAccessChanged(copy.session_id);
      broadcastEphemeral({type:'session.access.changed',session_id:copy.session_id,project_id:session.project_id??undefined,
        data:{targetUserId:copy.user_id,action:'revoke'}});
    }
    recordDelete('completed');
    return { ok: true };
  } catch(error) {
    recordDelete('unknown');
    return {ok:false,error:error instanceof Error?`删除会话原始历史失败：${error.message}`:'删除会话原始历史失败，请重试'};
  } finally {
    purgingSessionRecords.delete(sessionId);
    notifySessionLifecycleListeners(sessionId,isSessionActive(sessionId));
  }
}

/* ================================================================
   External session discovery + adoption
   ================================================================ */

const adoptedSockets = new Set<string>();

// Track whether auto-reconnect is in progress (exposed via health endpoint)
let _reconnecting = false;
let _reconnectTotal = 0;
let _reconnectDone = 0;
export function getReconnectStatus() {
  return { reconnecting: _reconnecting, total: _reconnectTotal, done: _reconnectDone };
}

export interface DiscoverableSession {
  socketPath: string;
  projectPath: string;
  task: string;
  startedAt: string;
  cliType?: string;
}

async function fuserPidsAsync(sockPath: string): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('fuser', [sockPath], { encoding: 'utf8' });
    return stdout.trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function isAgentManagerOwnedAsync(pid: number): Promise<boolean> {
  try {
    const environ = await readFileAsync(`/proc/${pid}/environ`, 'utf8');
    return environ.includes('AGENTMANAGER_SESSION=');
  } catch {
    return false;
  }
}

export async function discoverExternalSessions(projectPath?: string): Promise<DiscoverableSession[]> {
  const results: DiscoverableSession[] = [];
  try {
    const files = readdirSync('/tmp')
      .filter(f => f.startsWith('hivemind-') && f.endsWith('.sock'));

    for (const f of files) {
      const sockPath = `/tmp/${f}`;
      const baseName = f.replace('.sock', '');
      const infoPath = `/tmp/${baseName}.info`;
      const promptPath = `/tmp/${baseName}.prompt`;

      if (adoptedSockets.has(sockPath)) continue;
      if (!existsSync(sockPath)) continue;
      const hivePids = await fuserPidsAsync(sockPath);
      if (hivePids.length === 0) continue;

      const ownerChecks = await Promise.all(hivePids.map(p => isAgentManagerOwnedAsync(p)));
      if (ownerChecks.some(owned => owned)) continue;

      let sessionProjectPath = '';
      let startedAt = '';
      let task = '';
      try {
        const infoLines = readFileSync(infoPath, 'utf8').trim().split('\n');
        sessionProjectPath = infoLines[0] || '';
        startedAt = infoLines[1] || '';
      } catch { continue; }

      try {
        task = readFileSync(promptPath, 'utf8').trim();
      } catch {
        task = '(unknown task)';
      }

      if (projectPath && sessionProjectPath !== projectPath) continue;

      results.push({
        socketPath: sockPath,
        projectPath: sessionProjectPath,
        task,
        startedAt,
      });
    }
  } catch { /* /tmp read failed */ }

  // Also discover released AgentManager tmux sessions (popped-out sessions)
  // Collect socket paths already found by dtach scan to avoid duplicates
  const foundSockets = new Set(results.map(r => r.socketPath));
  try {
    const db = getDb();
    const releasedSessions = db.prepare(`
      SELECT s.id, s.task, s.created_at, s.project_id, s.external_socket, s.cli_type, COALESCE(p.path, '') as project_path
      FROM sessions s
      LEFT JOIN projects p ON s.project_id = p.id
      WHERE s.status = 'released'
    `).all() as Array<{ id: string; task: string; created_at: string; project_id: string; external_socket: string | null; cli_type: string | null; project_path: string }>;

    for (const s of releasedSessions) {
      // Skip if already tracked in activeSessions
      if (activeSessions.has(s.id)) continue;

      // Skip if this session's external dtach socket was already found by the dtach scan
      if (s.external_socket && foundSockets.has(s.external_socket)) continue;

      // Verify the tmux session is still alive (check all servers)
      const tmuxName = tmuxSessionName(s.id);
      const tmuxAlive = await tmuxExistsAsync(s.id);
      if (!tmuxAlive) {
        // tmux session is gone — mark as failed
        db.prepare(`UPDATE sessions SET status = 'failed', updated_at = datetime('now') WHERE id = ?`).run(s.id);
        continue;
      }

      if (projectPath && s.project_path !== projectPath) continue;

      results.push({
        socketPath: `tmux:${tmuxName}`,
        projectPath: s.project_path,
        task: s.task,
        startedAt: s.created_at,
        cliType: agentForSession(s).descriptor.id,
      });
    }
  } catch { /* db read failed */ }

  return results;
}

export async function adoptDtachSession(
  socketPath: string,
  projectId?: string,
  createdByUserId?: string,
): Promise<Session | null> {
  // Handle re-adoption of released AgentManager tmux sessions
  if (socketPath.startsWith('tmux:')) {
    return readoptReleasedSession(socketPath.replace('tmux:', ''), projectId);
  }

  if (adoptedSockets.has(socketPath)) return null;
  if (!existsSync(socketPath)) return null;

  const socketPids = await fuserPidsAsync(socketPath);
  if (socketPids.length === 0) return null;

  const ownerChecks = await Promise.all(socketPids.map(p => isAgentManagerOwnedAsync(p)));
  if (ownerChecks.some(owned => owned)) return null;

  // Check if there's a released session that previously used this socket
  // (popped-out session being re-adopted). Reuse it instead of creating a duplicate.
  const db0 = getDb();
  const releasedRow = db0.prepare(
    `SELECT id FROM sessions WHERE external_socket = ? AND status = 'released' LIMIT 1`
  ).get(socketPath) as { id: string } | undefined;
  if (releasedRow) {
    const tmuxName = tmuxSessionName(releasedRow.id);
    return readoptReleasedSession(tmuxName, projectId);
  }

  const baseName = socketPath.replace('.sock', '');
  const infoPath = `${baseName}.info`;
  const promptPath = `${baseName}.prompt`;

  let projectPath = '';
  let task = '';
  try {
    const infoLines = readFileSync(infoPath, 'utf8').trim().split('\n');
    projectPath = infoLines[0] || '';
  } catch {
    return null;
  }
  try {
    task = readFileSync(promptPath, 'utf8').trim();
  } catch {
    task = 'Adopted external session';
  }

  const session = createSession(projectPath, task, projectId || undefined, undefined, createdByUserId, 'terminal');
  const db = getDb();

  // Lazy adopt: register as pending spawn so the tmux wrapper is created
  // at the browser's actual dimensions (not hardcoded 120×40).
  // This prevents resizing the external dtach process to wrong dimensions.
  adoptedSockets.add(socketPath);
  // Persist the external socket path on the session row so it survives restarts
  db.prepare('UPDATE sessions SET external_socket = ? WHERE id = ?').run(socketPath, session.id);

  registerPendingSpawn(session.id, {
    projectPath,
    task,
    mode: 'adopt',
    projectId: projectId || undefined,
    socketPath,
  });

  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id) as Session;
}

/**
 * Re-adopt a released AgentManager tmux session (popped-out and now being brought back).
 * Changes status from 'released' to 'detached' and reconnects via the existing reconnect path.
 */
async function readoptReleasedSession(tmuxName: string, _projectId?: string): Promise<Session | null> {
  // Extract session ID from tmux name (of-<id>)
  const sessionId = tmuxName.replace(/^of-/, '');
  const db = getDb();
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as Session | undefined;
  if (!session || session.status !== 'released') return null;

  // Verify tmux session is still alive (check all servers)
  const serverArgs = tmuxArgsForSession(sessionId);
  if (!(await tmuxExistsAsync(sessionId))) {
    db.prepare(`UPDATE sessions SET status = 'failed', updated_at = datetime('now') WHERE id = ?`).run(sessionId);
    return null;
  }

  // Detach all external clients (e.g. tilix) from the tmux session
  // so they don't fight with AgentManager's worker for input/output
  try {
    const { stdout } = await execFileAsync('tmux', [...serverArgs, 'list-clients', '-t', tmuxName, '-F', '#{client_tty}'], { encoding: 'utf8' });
    const ttys = stdout.trim().split('\n').filter(Boolean);
    for (const tty of ttys) {
      try {
        await execFileAsync('tmux', [...serverArgs, 'detach-client', '-t', tty]);
      } catch { /* client may have already disconnected */ }
    }
  } catch { /* no clients attached */ }

  // Resize tmux window back to the dashboard width before reconnecting.
  // The external terminal may have resized tmux to a different width, but our
  // terminal_cols in the DB still reflects the last dashboard width (the worker
  // was dead during the external session, so resizeSession was never called).
  // This ensures capture-pane grabs content at the correct dashboard width.
  const dashboardCols = session.terminal_cols || 120;
  try {
    await execFileAsync('tmux', [...serverArgs, 'resize-window', '-t', tmuxName, '-x', String(dashboardCols)]);
    // Unset window-size=manual that resize-window implicitly sets.
    // Allow other attached tmux clients to resize the window.
    await execFileAsync('tmux', [...serverArgs, 'set-option', '-t', tmuxName, '-u', 'window-size']);
  } catch { /* ignore */ }

  // Mark as detached so reconnectSession() can pick it up
  db.prepare(`UPDATE sessions SET status = 'detached', updated_at = datetime('now') WHERE id = ?`).run(sessionId);

  // Skip pipe-pane replay: stored data predates the external activity.
  // Commands run in the external terminal aren't captured by pipe-pane (worker was dead).
  // Use capture-pane instead to get the current tmux screen state.
  const ok = await reconnectSession(sessionId, { skipPipePaneReplay: true });
  if (!ok) return null;

  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as Session;
}

/**
 * Actually spawn the adopt worker — called when the browser sends its real dimensions.
 */
async function spawnAdoptUnlocked(sessionId: string, socketPath: string, projectPath: string, task: string, cols: number, rows: number): Promise<void> {
  if (activeSessions.has(sessionId)) return;
  // Detach all existing dtach -a clients for this socket BEFORE we attach.
  // This disconnects the user's real terminal so it doesn't fight with AgentManager.
  // We use pkill to SIGHUP dtach clients matching the socket path.
  // SIGHUP on a dtach client causes a clean detach (the master stays alive).
  try {
    // Find dtach -a processes for this specific socket path
    const { stdout: psOut } = await execFileAsync('ps', ['aux'], { encoding: 'utf8' });
    for (const line of psOut.split('\n')) {
      if (!line.includes('dtach') || !line.includes('-a') || !line.includes(socketPath)) continue;
      // Don't match grep/ps itself
      if (line.includes('ps aux')) continue;
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const pid = parseInt(parts[1], 10);
      if (pid > 0) {
        console.log(`[ADOPT] Detaching existing dtach client PID ${pid} for ${socketPath}`);
        try { process.kill(pid, 'SIGHUP'); } catch { /* already dead */ }
      }
    }
  } catch (err) {
    console.warn('[ADOPT] Failed to detach existing clients:', err);
  }

  const worker = await forkWorker();
  rejectCancelledLifecycle(sessionId, worker);
  const active = wireWorker(sessionId, worker, projectPath);
  active.task = task;
  active.externalSocket = socketPath;
  active.cols = cols;
  active.rows = rows;

  worker.send({
    type: 'adopt',
    sessionId,
    socketPath,
    projectPath,
    cols,
    rows,
    useTmux: config.useTmux,
  });
  await active.lifecycleReady;

  insertEvent({
    session_id: sessionId,
    type: 'session_adopt',
    data: { task, projectPath, externalSocket: socketPath, tmux: config.useTmux },
  });

  pushSystemEvent(`[Agents] Adopted external session ${sessionId}: ${task.slice(0, 60)}`);
}

export function spawnAdopt(sessionId: string, socketPath: string, projectPath: string, task: string, cols: number, rows: number): Promise<void> {
  return runSessionLifecycle(
    sessionId,
    () => spawnAdoptUnlocked(sessionId, socketPath, projectPath, task, cols, rows),
    () => undefined,
  );
}

function killOrphanedProcess(pid: number, sessionId: string): void {
  try {
    process.kill(pid, 0);
  } catch {
    return;
  }

  console.log(`  Killing orphaned process PID ${pid} (session ${sessionId})`);
  killPidTree(pid);
}

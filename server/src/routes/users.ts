import {hasEnabledScheduledTasks, removeSessionTabs, scheduledTabCloseConflict} from '../services/session-tabs.js';
import {readProcessBreakdown,readDirectoryBreakdown} from '../services/resource-breakdown.js';
import {canUseSessionEnvironment} from '../services/agents/environment-access.js';
import { runtimeNames } from '../services/runtime-namespace.js';
import type { FastifyPluginAsync } from 'fastify';
import { execFile } from 'child_process';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { getDb } from '../db/index.js';
import {
  listUsers, createUserAsync, findUserById, findUserByUsername,
  getUserTabUsage, setUserPasswordAsync, destroyUserSessions, verifyPasswordAsync,
  passwordLengthError, createSession as createAuthSession, setSessionCookie,SESSION_TTL_DAYS,
  managedTabTransport, selectsOnly,
} from '../auth.js';
import { getTracker } from '../services/session-state.js';
import { getSessionProcessRootPid, killSession } from '../services/session-manager.js';
import { broadcastEphemeral } from '../services/event-store.js';
import {readAgentRuntime} from '../services/agents/session.js';
import {readConversationPreview} from '../services/conversation-preview.js';
import { revokeUserConnections,userPresence } from '../services/user-connections.js';
import {requestLoginMetadata} from '../services/login-metadata.js';
import { serverResourceSampler } from '../services/server-resources.js';
import { requirePermission, rolesByUser, userHasPermission, userRoleIds } from '../services/rbac.js';

const execFileAsync = promisify(execFile);

async function stopActiveUserSessions(userId: string): Promise<number> {
  const sessions = getDb().prepare(`
    SELECT id FROM sessions
    WHERE created_by_user_id = ?
      AND status IN ('pending', 'launching', 'running', 'detached', 'released')
  `).all(userId) as { id: string }[];
  await Promise.allSettled(sessions.map((session) => killSession(session.id)));
  return sessions.length;
}

interface ProcessSample {
  pid: number;
  parentPid: number;
  rssBytes: number;
}

/** One process-table read per monitor refresh, shared by every live session. */
async function readProcessSnapshot(): Promise<Map<number, ProcessSample>> {
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,rss='], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 2000,
    });
    const snapshot = new Map<number, ProcessSample>();
    for (const line of stdout.split('\n')) {
      const [pidRaw, parentRaw, rssRaw] = line.trim().split(/\s+/);
      const pid = Number(pidRaw);
      const parentPid = Number(parentRaw);
      const rssKiB = Number(rssRaw);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || !Number.isFinite(rssKiB)) continue;
      snapshot.set(pid, { pid, parentPid, rssBytes: Math.max(0, rssKiB) * 1024 });
    }
    return snapshot;
  } catch {
    return new Map();
  }
}

const unknownResources = { root_pid: null, process_count: null, memory_bytes: null, memory_source: null };

function indexProcessChildren(snapshot: Map<number, ProcessSample>) {
  const children = new Map<number, number[]>();
  for (const process of snapshot.values()) {
    const siblings = children.get(process.parentPid) ?? [];
    siblings.push(process.pid);
    children.set(process.parentPid, siblings);
  }
  return children;
}

function measureProcessTree(rootPid: number | null, snapshot: Map<number, ProcessSample>, children: Map<number, number[]>) {
  if (!rootPid || !snapshot.has(rootPid)) return unknownResources;
  const queue = [rootPid];
  const seen = new Set<number>();
  let memoryBytes = 0;
  while (queue.length > 0 && seen.size < 512) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    memoryBytes += snapshot.get(pid)?.rssBytes ?? 0;
    queue.push(...(children.get(pid) ?? []));
  }
  if (queue.length > 0) return unknownResources;
  return { root_pid: rootPid, process_count: seen.size, memory_bytes: memoryBytes, memory_source: 'rss' as const };
}

/** cgroup.procs lists thread groups. Child cgroups share the unit's memory accounting. */
async function countCgroupProcesses(root: string): Promise<number | null> {
  const directories = [root];
  const processes = new Set<string>();
  try {
    for (let i = 0; i < directories.length; i++) {
      const directory = directories[i];
      const [pids, entries] = await Promise.all([
        readFile(join(directory, 'cgroup.procs'), 'utf8'),
        readdir(directory, { withFileTypes: true }),
      ]);
      for (const pid of pids.match(/\b[1-9]\d*\b/g) ?? []) processes.add(pid);
      for (const entry of entries) {
        if (entry.isDirectory()) directories.push(join(directory, entry.name));
      }
      if (directories.length > 64) return null;
    }
    return processes.size;
  } catch {
    return null;
  }
}

async function measureSandboxCgroup(sessionId: string) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return null;
  const uid = process.getuid();
  const safeId = sessionId.replace(/[^A-Za-z0-9_.-]/g, '-');
  const unit = `${runtimeNames().sandboxPrefix}${safeId}.service`;
  const userRoot = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`;
  for (const slice of ['app.slice', 'session.slice', 'background.slice']) {
    const root = join(userRoot, slice, unit);
    try {
      const memory = (await readFile(join(root, 'memory.current'), 'utf8')).trim();
      if (!/^\d+$/.test(memory) || !Number.isSafeInteger(Number(memory))) continue;
      return {
        root_pid: null,
        process_count: await countCgroupProcesses(root),
        memory_bytes: Number(memory),
        memory_source: 'cgroup' as const,
      };
    } catch { /* unit is unavailable in this slice */ }
  }
  return null;
}

function latestActivity(...timestamps: Array<string | null | undefined>): string | null {
  const latest = Math.max(...timestamps.map((value) => {
    if (!value) return -Infinity;
    const time = Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
    return Number.isFinite(time) ? time : -Infinity;
  }));
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}

interface StoredMonitorTab {
  id?: unknown;
  label?: unknown;
  customLabel?: unknown;
}

interface StoredProjectTabState {
  terminalInstances?: StoredMonitorTab[];
  terminalLabels?: Record<string, unknown>;
  [key: string]: unknown;
}

function readStoredProjectTabState(userId: string, projectId: string): StoredProjectTabState | null {
  const row = getDb().prepare("SELECT value FROM user_ui_state WHERE user_id = ? AND key = ?")
    .get(userId, `project:${projectId}`) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as StoredProjectTabState;
    return Array.isArray(parsed.terminalInstances) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredProjectTabState(userId: string, projectId: string, state: StoredProjectTabState) {
  getDb().prepare(`
    UPDATE user_ui_state SET value = ?, updated_at = datetime('now')
    WHERE user_id = ? AND key = ?
  `).run(JSON.stringify(state), userId, `project:${projectId}`);
}

export const userRoutes: FastifyPluginAsync = async (app) => {
  // Lightweight header telemetry; does not query users, sessions or PTY output.
  app.get('/admin/server-resources', async (req, reply) => {
    if (!requirePermission(req, reply, 'monitor')) return;
    reply.header('Cache-Control', 'no-store');
    return { server_resources: await serverResourceSampler.read() };
  });

  app.get<{Querystring:{kind?:string;path?:string;refresh?:string}}>('/admin/resource-breakdown',async(req,reply)=>{
    if(!requirePermission(req,reply,'monitor'))return;
    const kind=req.query.kind;if(kind!=='cpu'&&kind!=='memory'&&kind!=='disk')return reply.code(400).send({error:'Invalid resource kind'});
    if(req.query.path!==undefined&&(kind!=='disk'||typeof req.query.path!=='string'||!req.query.path.startsWith('/')||req.query.path.length>4096||req.query.path.includes('\0')))return reply.code(400).send({error:'Invalid directory path'});
    if(req.query.refresh!==undefined&&req.query.refresh!=='true')return reply.code(400).send({error:'Invalid refresh flag'});
    reply.header('Cache-Control','no-store');
    try{return kind==='disk'?{kind,...await readDirectoryBreakdown(req.query.path,req.query.refresh==='true')}:{kind,...await readProcessBreakdown(kind,req.query.refresh==='true')};}
    catch(error){return reply.code(503).send({error:error instanceof Error?error.message:'Resource breakdown unavailable'});}
  });

  // Administrator monitoring view: user -> open/active projects -> sessions.
  // Active sessions are never truncated; for ended sessions we keep the most
  // recent 20 per user/project so the page remains useful on long-lived installs.
  app.get('/admin/monitor', async (req, reply) => {
    if (!requirePermission(req, reply, 'monitor')) return;
    reply.header('Cache-Control', 'no-store');
    const countsOnly=selectsOnly(req,'active_users','active_sessions');
    const serverResourcesPromise = countsOnly ? undefined : serverResourceSampler.read();
    const db = getDb();
    const users = db.prepare(`
      SELECT u.id, u.username, u.display_name, u.role, u.disabled, u.max_tabs,
             MAX(a.last_seen_at) AS last_seen_at
      FROM users u
      LEFT JOIN auth_sessions a ON a.user_id = u.id AND a.expires_at > datetime('now') AND a.session_kind='browser'
      GROUP BY u.id
      ORDER BY u.disabled, u.display_name, u.username
    `).all() as Array<{
      id: string;
      username: string;
      display_name: string;
      role: 'admin' | 'member';
      disabled: number;
      max_tabs: number;
      last_seen_at: string | null;
    }>;
    const loginRows=countsOnly ? [] : db.prepare(`SELECT token,user_id,created_at AS login_at,last_seen_at,login_ip,last_ip,user_agent
      FROM auth_sessions WHERE expires_at>datetime('now') AND session_kind='browser' ORDER BY last_seen_at DESC,created_at DESC`).all() as Array<{
        token:string;user_id:string;login_at:string;last_seen_at:string;login_ip:string|null;last_ip:string|null;user_agent:string|null;
      }>;
    const projects = db.prepare('SELECT id, name, path FROM projects').all() as Array<{
      id: string;
      name: string;
      path: string;
    }>;
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const stateRows = db.prepare("SELECT user_id, key, value, updated_at FROM user_ui_state WHERE key = 'app' OR key LIKE 'project:%'").all() as Array<{
      user_id: string;
      key: string;
      value: string;
      updated_at: string;
    }>;
    type MonitorTab = {
      id: string;
      name: string;
      kind: 'session';
      is_active: boolean;
    };
    const openProjects = new Map<string, Map<string, {
      custom_name: string | null;
      state_updated_at: string;
      is_active: boolean;
    }>>();
    const projectTabs = new Map<string, Map<string, MonitorTab[]>>();
    const sessionTabOwners = new Map<string, Map<string, Set<string>>>();
    for (const row of stateRows) {
      try {
        const parsed = JSON.parse(row.value) as Record<string, unknown>;
        if (row.key === 'app') {
          if (!Array.isArray(parsed.projectTabs)) continue;
          const tabs = new Map<string, {
            custom_name: string | null;
            state_updated_at: string;
            is_active: boolean;
          }>();
          for (const value of parsed.projectTabs) {
            if (!value || typeof value !== 'object') continue;
            const tab = value as { projectId?: unknown; customName?: unknown };
            if (typeof tab.projectId !== 'string' || !projectById.has(tab.projectId)) continue;
            tabs.set(tab.projectId, {
              custom_name: typeof tab.customName === 'string' && tab.customName.trim() ? tab.customName.trim() : null,
              state_updated_at: row.updated_at,
              is_active: parsed.activeTab === `project-${tab.projectId}`,
            });
          }
          openProjects.set(row.user_id, tabs);
          continue;
        }

        const projectId = row.key.slice('project:'.length);
        if (!projectId || !projectById.has(projectId)) continue;
        const labels = parsed.terminalLabels && typeof parsed.terminalLabels === 'object'
          ? parsed.terminalLabels as Record<string, unknown>
          : {};
        const tabs: MonitorTab[] = [];
        const seenTabs = new Set<string>();
        const addSessionTabs = (values: unknown, activeId: unknown) => {
          if (!Array.isArray(values)) return;
          for (const value of values) {
            if (!value || typeof value !== 'object') continue;
            const tab = value as { id?: unknown; label?: unknown; customLabel?: unknown };
            if (typeof tab.id !== 'string' || !tab.id || seenTabs.has(tab.id)) continue;
            seenTabs.add(tab.id);
            const customLabel = typeof tab.customLabel === 'string' ? tab.customLabel.trim() : '';
            const syncedLabel = typeof labels[tab.id] === 'string' ? String(labels[tab.id]).trim() : '';
            const defaultLabel = typeof tab.label === 'string' && tab.label.trim() ? tab.label.trim() : '未命名 agent';
            tabs.push({
              id: tab.id,
              name: customLabel || syncedLabel || defaultLabel,
              kind: 'session',
              is_active: activeId === tab.id,
            });
            const ownerProjects = sessionTabOwners.get(tab.id) ?? new Map<string, Set<string>>();
            const owners = ownerProjects.get(projectId) ?? new Set<string>();
            owners.add(row.user_id);
            ownerProjects.set(projectId, owners);
            sessionTabOwners.set(tab.id, ownerProjects);
          }
        };
        addSessionTabs(parsed.terminalInstances, parsed.activeTerminalId);
        const byProject = projectTabs.get(row.user_id) ?? new Map<string, MonitorTab[]>();
        byProject.set(projectId, tabs);
        projectTabs.set(row.user_id, byProject);
      } catch { /* ignore malformed UI state */ }
    }

    const tabSessionIds = [...sessionTabOwners.keys()];
    const tabSessionPlaceholders = tabSessionIds.length > 0 ? tabSessionIds.map(() => '?').join(', ') : 'NULL';
    const rawSessionRows = db.prepare(`
      WITH ranked AS (
        SELECT s.*,
               ROW_NUMBER() OVER (
                 PARTITION BY s.created_by_user_id, COALESCE(s.project_id, '')
                 ORDER BY COALESCE(s.started_at, s.created_at) DESC
               ) AS recent_rank
        FROM sessions s
        WHERE (s.created_by_user_id IS NOT NULL OR s.id IN (${tabSessionPlaceholders}))
          AND s.private_knowledge_state <> 'isolated'
          AND (s.private_knowledge_state <> 'used' OR s.created_by_user_id = ?)
      )
      SELECT id, project_id, task, status, mode, cli_type, agent_id,agent_environment_id,native_session_id,claude_session_id, codex_session_id, pid, terminal_cols,
             created_by_user_id, started_at, completed_at, created_at, updated_at
      FROM ranked
      WHERE status IN ('pending', 'launching', 'running', 'detached', 'released')
         OR recent_rank <= 20
         OR id IN (${tabSessionPlaceholders})
      ORDER BY COALESCE(started_at, created_at) DESC, id
    `).all(...tabSessionIds, req.user!.id, ...tabSessionIds) as Array<{
      id: string;
      project_id: string | null;
      task: string;
      status: string;
      mode: string | null;
      cli_type: string | null;
      agent_id: string | null;
      agent_environment_id: string | null;
      pid: number | null;
      terminal_cols: number | null;claude_session_id:string|null;codex_session_id:string|null;
      native_session_id: string | null;
      created_by_user_id: string | null;
      started_at: string | null;
      completed_at: string | null;
      created_at: string;
      updated_at: string;
    }>;
    const activeStatuses = new Set(['pending', 'launching', 'running', 'detached', 'released']);
    const environments=new Map<string,boolean>();
    const sessionRows=rawSessionRows.filter(session=>{
      if (countsOnly && !activeStatuses.has(session.status)) return false;
      const key=JSON.stringify([session.agent_id,session.cli_type,session.agent_environment_id]);
      if (!environments.has(key)) environments.set(key,canUseSessionEnvironment(session,req.user!.id));
      return environments.get(key);
    });
    const sessionOwner = (session:typeof sessionRows[number]) => {
      if (session.created_by_user_id || !session.project_id) return session.created_by_user_id;
      const owners=sessionTabOwners.get(session.id)?.get(session.project_id);
      return owners?.size===1 ? owners.values().next().value! : null;
    };
    if (countsOnly) {
      const known=new Set(users.map(user=>user.id));
      const owners=sessionRows.map(sessionOwner).filter(id=>id && known.has(id));
      return {active_users:new Set(owners).size,active_sessions:owners.length};
    }
    const processSnapshot = await readProcessSnapshot();
    const children = indexProcessChildren(processSnapshot);
    const recentOutput = db.prepare('SELECT created_at FROM pty_output WHERE session_id = ? ORDER BY seq DESC LIMIT 1');

    const sampleSession = async (session: typeof sessionRows[number]) => {
      const isActive = activeStatuses.has(session.status);
      const live = isActive ? getTracker(session.id)?.state : undefined;
      const output = recentOutput.get(session.id) as { created_at: string } | undefined;
      const linked = Boolean(session.native_session_id || session.codex_session_id || session.claude_session_id);
      const [sandbox, runtime, preview] = await Promise.all([
        isActive ? measureSandboxCgroup(session.id) : null,
        isActive && (linked || session.mode === 'session') ? readAgentRuntime(session, true).catch(() => null) : null,
        linked ? Promise.resolve().then(() => readConversationPreview(session)).catch(() => null) : null,
      ]);
      const resources = !isActive ? unknownResources
        : sandbox ?? measureProcessTree(session.pid ? await getSessionProcessRootPid(session.id) : null, processSnapshot, children);
      const agentState = runtime && runtime.state !== 'unknown' ? runtime.state : null;
      return {
        ...session,
        created_by_user_id: sessionOwner(session),
        ...resources,
        last_activity_at: latestActivity(
          live?.lastActivity ? new Date(live.lastActivity).toISOString() : null,
          output?.created_at, runtime?.last_activity_at, preview?.timestamp,
        ),
        last_output: preview?.text ?? null,
        last_output_at: preview?.timestamp ?? null,
        agent_state: agentState,
        agent_state_reason: agentState ? runtime?.reason ?? null : null,
        process_state: live?.processState ?? null,
        prompt_type: live?.promptType ?? null,
        choices: live?.choices ?? null,
        is_permission: live?.isPermission ?? false,
      };
    };
    const sessions: Awaited<ReturnType<typeof sampleSession>>[] = [];
    for (let i = 0; i < sessionRows.length; i += 8) {
      sessions.push(...await Promise.all(sessionRows.slice(i, i + 8).map(sampleSession)));
    }

    const sessionsByUser = new Map<string, typeof sessions>();
    for (const session of sessions) {
      if (!session.created_by_user_id) continue;
      const rows = sessionsByUser.get(session.created_by_user_id) ?? [];
      rows.push(session);
      sessionsByUser.set(session.created_by_user_id, rows);
    }
    const monitorUsers = users.map((user) => {
      const userSessions = sessionsByUser.get(user.id) ?? [];
      const userOpenProjects = openProjects.get(user.id) ?? new Map();
      const userProjectTabs = projectTabs.get(user.id) ?? new Map();
      const grouped = new Map<string, {
        id: string | null;
        name: string;
        path: string | null;
        is_open: boolean;
        is_active: boolean;
        custom_name: string | null;
        state_updated_at: string | null;
        tabs: MonitorTab[];
        sessions: typeof sessions;
      }>();
      for (const [projectId, tab] of userOpenProjects) {
        const project = projectById.get(projectId);
        if (!project) continue;
        grouped.set(projectId, {
          ...project,
          is_open: true,
          is_active: tab.is_active,
          custom_name: tab.custom_name,
          state_updated_at: tab.state_updated_at,
          tabs: userProjectTabs.get(projectId) ?? [],
          sessions: [],
        });
      }
      for (const session of userSessions) {
        const key = session.project_id ?? '__unassigned__';
        let group = grouped.get(key);
        if (!group) {
          const project = session.project_id ? projectById.get(session.project_id) : undefined;
          group = {
            id: project?.id ?? session.project_id,
            name: project?.name ?? '未关联项目',
            path: project?.path ?? null,
            is_open: false,
            is_active: false,
            custom_name: null,
            state_updated_at: null,
            tabs: [],
            sessions: [],
          };
          grouped.set(key, group);
        }
        group.sessions.push(session);
      }
      const monitorProjects = [...grouped.values()].sort((a, b) => {
        if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
        const aActive = a.sessions.some((session) => activeStatuses.has(session.status));
        const bActive = b.sessions.some((session) => activeStatuses.has(session.status));
        if (aActive !== bActive) return aActive ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const presence=userPresence(user.id);
      return {
        ...user,
        online: presence.state==='online',
        presence,
        login_sessions:loginRows.filter(login=>login.user_id===user.id).map(({token,user_id,...login})=>({...login,presence:userPresence(user.id,token)})).sort((a,b)=>Number(b.presence.state==='online')-Number(a.presence.state==='online')),
        tab_quota_used: user.role === 'member' ? getUserTabUsage(user.id).used : null,
        active_sessions: userSessions.filter((session) => activeStatuses.has(session.status)).length,
        open_projects: monitorProjects.filter((project) => project.is_open).length,
        memory_sampled_sessions: userSessions.filter((session) => session.memory_bytes !== null).length,
        memory_bytes: userSessions.some((session) => session.memory_bytes !== null)
          ? userSessions.reduce((total, session) => total + (session.memory_bytes ?? 0), 0)
          : null,
        projects: monitorProjects,
      };
    });

    const memorySampledSessions = monitorUsers.reduce((total, user) => total + user.memory_sampled_sessions, 0);
    return {
      generated_at: new Date().toISOString(),
      login_session_policy:{idle_ttl_days:SESSION_TTL_DAYS},
      server_resources: await serverResourcesPromise,
      active_users: monitorUsers.filter((user) => user.active_sessions > 0).length,
      active_sessions: monitorUsers.reduce((total, user) => total + user.active_sessions, 0),
      memory_sampled_sessions: memorySampledSessions,
      total_memory_bytes: memorySampledSessions > 0
        ? monitorUsers.reduce((total, user) => total + (user.memory_bytes ?? 0), 0)
        : null,
      users: monitorUsers,
    };
  });

  // Rename a user's saved session tab. This changes presentation state only;
  // the underlying session and process are untouched.
  app.patch<{
    Params: { userId: string; projectId: string; sessionId: string };
    Body: { name?: unknown };
  }>('/admin/monitor/users/:userId/projects/:projectId/tabs/:sessionId', async (req, reply) => {
    if (!requirePermission(req, reply, 'monitor', 'write')) return;
    const { userId, projectId, sessionId } = req.params;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 120) return reply.code(400).send({ error: 'agent 名称必须为 1–120 个字符' });
    if (!findUserById(userId)) return reply.code(404).send({ error: '用户不存在' });
    const state = readStoredProjectTabState(userId, projectId);
    if (!state) return reply.code(404).send({ error: '项目导航状态不存在' });
    const tab = state.terminalInstances!.find((value) => value?.id === sessionId);
    if (!tab) return reply.code(404).send({ error: 'agent 不存在' });
    tab.customLabel = name;
    state.terminalLabels = state.terminalLabels && typeof state.terminalLabels === 'object' ? state.terminalLabels : {};
    state.terminalLabels[sessionId] = name;
    writeStoredProjectTabState(userId, projectId, state);
    broadcastEphemeral({
      session_id: sessionId,
      project_id: projectId,
      type: 'user.tab_state',
      data: { targetUserId: userId, projectId, sessionId, action: 'rename', name },
    });
    return { ok: true, tab: { id: sessionId, name } };
  });

  // Stop a monitored session before removing its saved tab; retain history.
  app.delete<{
    Params: { userId: string; projectId: string; sessionId: string };
  }>('/admin/monitor/users/:userId/projects/:projectId/tabs/:sessionId', {
    schema: { description: 'Close a monitored agent with monitor delete permission. An enabled scheduled task targeting the agent blocks closure.' },
  }, async (req, reply) => {
    if (!requirePermission(req, reply, 'monitor', 'delete')) return;
    const { userId, projectId, sessionId } = req.params;
    if (!findUserById(userId)) return reply.code(404).send({ error: '用户不存在' });
    const state = readStoredProjectTabState(userId, projectId);
    if (!state) return reply.code(404).send({ error: '项目导航状态不存在' });
    const current = state.terminalInstances!;
    if (!current.some((value) => value?.id === sessionId)) return reply.code(404).send({ error: 'agent 不存在' });
    const ownedSession=getDb().prepare('SELECT project_id,created_by_user_id,status FROM sessions WHERE id=?').get(sessionId) as {project_id:string|null;created_by_user_id:string|null;status:string}|undefined;
    if(ownedSession&&(ownedSession.project_id!==projectId||ownedSession.created_by_user_id&&ownedSession.created_by_user_id!==userId))return reply.code(404).send({error:'会话与所选用户或项目不匹配'});
    if (hasEnabledScheduledTasks(sessionId)) return reply.code(409).send(scheduledTabCloseConflict);
    if(ownedSession&&['pending','launching','running','detached','released'].includes(ownedSession.status)) {
      try{await killSession(sessionId);}catch{return reply.code(503).send({error:'停止会话失败，agent 已保留'});}
    }
    if (hasEnabledScheduledTasks(sessionId)) return reply.code(409).send(scheduledTabCloseConflict);
    removeSessionTabs(sessionId, { userId, projectId });
    return { ok: true, session_continues: false };
  });

  // List users (admin).
  app.get('/users', async (req, reply) => {
    const roles = rolesByUser();
    return { users: listUsers().map((user) => ({ ...user, role_ids: roles.get(user.id) ?? [] })) };
  });

  // Create user (admin).
  app.post('/users', async (req, reply) => {
    if (!requirePermission(req, reply, 'users', 'write')) return;
    const { username, password, display_name, role, max_tabs, can_create_projects } = (req.body ?? {}) as Record<string, unknown>;
    if ((role === 'admin' || can_create_projects === true) && !requirePermission(req, reply, 'roles', 'write')) return;
    if (can_create_projects !== undefined && typeof can_create_projects !== 'boolean') {
      return reply.code(400).send({ error: 'can_create_projects must be a boolean' });
    }
    if (!username || !password) return reply.code(400).send({ error: 'username and password required' });
    if (typeof username !== 'string' || !username.trim() || username.length > 64) {
      return reply.code(400).send({ error: 'username must be between 1 and 64 characters' });
    }
    const passwordError = passwordLengthError(password);
    if (passwordError) return reply.code(400).send({ error: passwordError });
    if (findUserByUsername(String(username).trim())) return reply.code(409).send({ error: 'Username already exists' });
    const maxTabsValue = max_tabs === undefined ? 10 : Number(max_tabs);
    if (!Number.isInteger(maxTabsValue) || maxTabsValue < 0 || maxTabsValue > 100) {
      return reply.code(400).send({ error: 'max_tabs must be an integer between 0 and 100' });
    }
    try {
      const user = await createUserAsync({
        username: username.trim(),
        password: password as string,
        display_name: display_name ? String(display_name) : undefined,
        role: role === 'admin' ? 'admin' : 'member',
        max_tabs: maxTabsValue,
        can_create_projects,
      });
      return { user };
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: users\.username/.test(error.message)) {
        return reply.code(409).send({ error: 'Username already exists' });
      }
      throw error;
    }
  });

  // Update a user: role / disabled / reset password (admin).
  app.patch<{ Params: { id: string } }>('/users/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'users', 'write')) return;
    const { id } = req.params;
    const target = findUserById(id);
    if (!target) return reply.code(404).send({ error: 'User not found' });
    const { role, disabled, password, max_tabs, can_create_projects } = (req.body ?? {}) as Record<string, unknown>;
    // Managing identities must not grant authority to assign roles or take over
    // accounts with higher privileges through a password reset.
    if ((target.role === 'admin' || userRoleIds(id).some((roleId) => roleId !== 'member') || role !== undefined || can_create_projects !== undefined)
      && !requirePermission(req, reply, 'roles', 'write')) return;
    if (can_create_projects !== undefined && typeof can_create_projects !== 'boolean') {
      return reply.code(400).send({ error: 'can_create_projects must be a boolean' });
    }
    const db = getDb();

    if (role !== undefined && role !== 'admin' && role !== 'member') {
      return reply.code(400).send({ error: 'role must be admin or member' });
    }
    if (disabled !== undefined && typeof disabled !== 'boolean') {
      return reply.code(400).send({ error: 'disabled must be a boolean' });
    }
    if (password !== undefined) {
      const passwordError = passwordLengthError(password);
      if (passwordError) return reply.code(400).send({ error: passwordError });
    }
    let maxTabsValue: number | undefined;
    if (max_tabs !== undefined) {
      maxTabsValue = Number(max_tabs);
      if (!Number.isInteger(maxTabsValue) || maxTabsValue < 0 || maxTabsValue > 100) {
        return reply.code(400).send({ error: 'max_tabs must be an integer between 0 and 100' });
      }
    }

    // Don't let the last active admin be demoted/disabled into a lockout.
    const losingAdmin = target.role === 'admin' && (role === 'member' || disabled === true);
    if (losingAdmin) {
      const admins = (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get() as { n: number }).n;
      if (admins <= 1) return reply.code(400).send({ error: 'Cannot remove the last active admin' });
    }

    if (role === 'admin' || role === 'member') {
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
      db.prepare("DELETE FROM rbac_user_roles WHERE user_id = ? AND role_id IN ('admin', 'member')").run(id);
      db.prepare('INSERT INTO rbac_user_roles (user_id, role_id) VALUES (?, ?)').run(id, role);
    }
    if (disabled !== undefined) {
      db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, id);
    }
    if (password !== undefined) {
      await setUserPasswordAsync(id, password as string);
    }
    if (maxTabsValue !== undefined) {
      db.prepare('UPDATE users SET max_tabs = ? WHERE id = ?').run(maxTabsValue, id);
    }
    if (can_create_projects !== undefined) {
      db.prepare('UPDATE users SET can_create_projects = ? WHERE id = ?').run(can_create_projects ? 1 : 0, id);
    }

    // Credential revocation must also terminate already-upgraded WebSockets and
    // PTYs. Demoting an admin restarts their unsandboxed sessions under member
    // policy the next time they log in.
    if (disabled === true || password !== undefined || (target.role === 'admin' && role === 'member')) {
      destroyUserSessions(id);
      revokeUserConnections(id);
      await stopActiveUserSessions(id);
    }
    return { user: findUserById(id) };
  });

  // Delete an account while preserving completed session records for audit.
  // All active sessions are stopped first so no process survives its owner.
  app.delete<{ Params: { id: string } }>('/users/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'users', 'delete')) return;
    const { id } = req.params;
    if (id === req.user!.id) return reply.code(400).send({ error: '不能删除当前登录的管理员账户' });
    const target = findUserById(id);
    if (!target) return reply.code(404).send({ error: 'User not found' });
    if ((target.role === 'admin' || userRoleIds(id).some((roleId) => roleId !== 'member')) && !requirePermission(req, reply, 'roles', 'write')) return;
    const db = getDb();
    if (target.role === 'admin') {
      const admins = (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get() as { n: number }).n;
      if (admins <= 1) return reply.code(400).send({ error: '不能删除最后一个有效管理员' });
    }
    const activeSessions = db.prepare(`
      SELECT id FROM sessions
      WHERE created_by_user_id = ?
        AND status IN ('pending', 'launching', 'running', 'detached', 'released')
    `).all(id) as { id: string }[];

    // Revoke access before the asynchronous process shutdown begins.
    db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(id);
    destroyUserSessions(id);
    revokeUserConnections(id);
    await Promise.all(activeSessions.map(async (session) => {
      try { await killSession(session.id); } catch { /* force DB state below */ }
    }));
    if (activeSessions.length > 0) {
      const placeholders = activeSessions.map(() => '?').join(',');
      db.prepare(`
        UPDATE sessions
        SET status = 'cancelled', completed_at = datetime('now'), updated_at = datetime('now')
        WHERE id IN (${placeholders})
      `).run(...activeSessions.map((session) => session.id));
    }

    const remove = db.transaction(() => {
      db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM user_ui_state WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM project_user_access WHERE user_id = ?').run(id);
      db.prepare('UPDATE project_user_access SET granted_by = NULL WHERE granted_by = ?').run(id);
      db.prepare('UPDATE projects SET owner_id = NULL WHERE owner_id = ?').run(id);
      db.prepare('UPDATE sessions SET created_by_user_id = NULL WHERE created_by_user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    });
    remove();
    return { ok: true, closed_sessions: activeSessions.length };
  });

  // Change your own password (any logged-in user).
  app.post('/auth/change-password', async (req, reply) => {
    const { current_password, new_password } = (req.body ?? {}) as Record<string, unknown>;
    if (!current_password || !new_password) return reply.code(400).send({ error: 'current and new password required' });
    const currentPasswordError = passwordLengthError(current_password);
    if (currentPasswordError) return reply.code(400).send({ error: currentPasswordError });
    const newPasswordError = passwordLengthError(new_password);
    if (newPasswordError) return reply.code(400).send({ error: newPasswordError });
    const row = findUserByUsername(req.user!.username);
    if (!row || !await verifyPasswordAsync(current_password as string, row.password_hash)) {
      return reply.code(403).send({ error: 'Current password is incorrect' });
    }
    await setUserPasswordAsync(req.user!.id, new_password as string);
    // Rotate the current login token and revoke all existing WebSockets. The
    // underlying PTYs remain detached and reconnect under the fresh cookie.
    destroyUserSessions(req.user!.id);
    revokeUserConnections(req.user!.id);
    if (!managedTabTransport(req)) setSessionCookie(reply, createAuthSession(req.user!.id,requestLoginMetadata(req)));
    return { ok: true };
  });
};

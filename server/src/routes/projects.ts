import {keyInventory,uniqueKeyChoices} from '../services/agents/api-keys.js';
import {agentDescriptors,getAgent,defaultProjectAgent} from '../services/agents/index.js';
import {FastifyPluginAsync} from 'fastify';
import {getDb} from '../db/index.js';
import {nanoid} from 'nanoid';
import {constants,type Dirent} from 'node:fs';
import {access,readdir,mkdir,readFile,realpath,rename,rm,stat,writeFile} from 'fs/promises';
import {dirname,join,resolve,basename} from 'path';
import {homedir} from 'os';

import {projectListAccess,isAdmin as isAdminUser,setProjectToolAccess,removeProjectUserAccess,userOwnsProject,userHasProjectLevel,userProjectIds,userCanCreateProjects,sessionAccessChanged,type SessionAccessLevel} from '../auth.js';
import {userHasPermission} from '../services/rbac.js';
import {sessionClients,parseSessionClients} from '../services/session-clients.js';
import {killSession} from '../services/session-manager.js';
import {insertEvent} from '../services/event-store.js';
import {config} from '../config.js';

export interface Project {
  id: string;
  name: string;
  path: string;
  description: string | null;
  color: string;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ProjectAccessRow {
  user_id: string;
  access_level: SessionAccessLevel|null;
  can_session: number;
  can_terminal: number;
  session_clients: string;
  granted_by: string | null;
  created_at: string;
  updated_at: string;
}

function isProjectOwnerOrAdmin(userId: string, ownerId: string | null): boolean {
  return !!(ownerId && ownerId === userId) || isAdminUser(userId);
}

function toBool(v: number): boolean {
  return Number(v) === 1;
}

/** projects.json beside the configured DB — portable backup, not the source of truth. */
function projectsFile(): string {
  return join(dirname(config.dbPath), 'projects.json');
}

async function canonicalProjectDirectory(input: string): Promise<string> {
  const canonical = await realpath(resolve(input));
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error('Project path is not a directory');
  return canonical;
}

async function isBrowsableDirectory(parent: string, entry: Dirent): Promise<boolean> {
  if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') return false;
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;

  const path = join(parent, entry.name);
  try {
    if (!(await stat(path)).isDirectory()) return false;
    await access(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// At most one writer and one queued snapshot per destination. Once the
// SELECT has run, later commits must wait for a new snapshot. A failed
// write rejects its callers but cannot poison the next export.
const exportsByPath = new Map<string, { tail: Promise<void>; queued?: Promise<void> }>();
function exportToConfig(): Promise<void> {
  const db = getDb();
  const destination = projectsFile();
  const queue = exportsByPath.get(destination) ?? { tail: Promise.resolve() };
  if (queue.queued) return queue.queued;
  const write = queue.tail.catch(() => {}).then(async () => {
    queue.queued = undefined;
    const rows = db.prepare('SELECT name, path, description FROM projects ORDER BY name COLLATE NOCASE').all();
    await writeProjectSnapshot(destination, rows);
  }).finally(() => {
    if (queue.tail === write) exportsByPath.delete(destination);
  });
  queue.tail = queue.queued = write;
  exportsByPath.set(destination, queue);
  return write;
}

async function writeProjectSnapshot(destination: string, rows: unknown[]) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ projects: rows }, null, 2), { encoding: 'utf-8', mode: 0o600 });
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

const retiredProjectPrompt = '项目提示词已停用，请改用项目记忆。';
function hasRetiredProjectPrompt(body: object | undefined) {
  return !!body && ['session_prompt', 'openclaw_prompt'].some(key => Object.hasOwn(body, key));
}

const projectFields = 'id, name, path, description, color, owner_id, created_at, updated_at';

function findProjectById(db: ReturnType<typeof getDb>, projectId: string): Project | undefined {
  return db.prepare(`SELECT ${projectFields} FROM projects WHERE id = ?`).get(projectId) as Project | undefined;
}

function canReadProject(userId: string, projectId: string): boolean {
  return userOwnsProject(userId, projectId);
}

function canWriteProject(userId: string, project: Project): boolean {
  if (!project) return false;
  return isProjectOwnerOrAdmin(userId, project.owner_id)||userHasProjectLevel(userId,project.id,'write');
}

function parseAccessRow(row: ProjectAccessRow | undefined) {
  if (!row) return null;
  return {
    access_level:row.access_level,
    can_session: toBool(row.can_session),
    can_terminal: toBool(row.can_terminal),
    session_clients: toBool(row.can_session) ? parseSessionClients(row.session_clients) : [],
    granted_by: row.granted_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function stopUserSessions(userId: string): Promise<void> {
  const rows = getDb().prepare(`
    SELECT id FROM sessions
    WHERE created_by_user_id = ? AND status IN ('pending', 'running', 'detached', 'released')
  `).all(userId) as { id: string }[];
  await Promise.allSettled(rows.map((row) => killSession(row.id)));
}

async function stopAllMemberSessions(): Promise<void> {
  const rows = getDb().prepare(`
    SELECT s.id FROM sessions s
    JOIN users u ON u.id = s.created_by_user_id
    WHERE u.role != 'admin' AND s.status IN ('pending', 'running', 'detached', 'released')
  `).all() as { id: string }[];
  await Promise.allSettled(rows.map((row) => killSession(row.id)));
}

/**
 * Called once on startup. If the DB has no projects but the config file does,
 * import them (handles DB reset / fresh install with existing config).
 */
export async function initProjects(): Promise<void> {
  const db = getDb();
  const count = (db.prepare('SELECT COUNT(*) as n FROM projects').get() as { n: number }).n;

  // An empty database after an intentional deletion must not restore stale registrations.
  if (count > 0 || db.prepare("SELECT 1 FROM settings WHERE key='projects_empty_after_delete'").get()) {
    await exportToConfig().catch(() => console.warn('Project snapshot unavailable, using database records'));
    return;
  }

  // DB is empty — try importing from config file
  try {
    const raw = await readFile(projectsFile(), 'utf-8');
    const data = JSON.parse(raw);
    const configs = Array.isArray(data.projects) ? data.projects : [];

    const prepared: Array<Record<string, unknown>> = [];
    for (const p of configs) {
      if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim() || typeof p.path !== 'string') continue;
      try {
        prepared.push({
          ...p,
          id: nanoid(12),
          name: p.name.trim(),
          path: await canonicalProjectDirectory(p.path),
        });
      } catch {
        // Ignore stale or inaccessible paths in the portable backup.
      }
    }
    const insert = db.prepare(`
      INSERT OR IGNORE INTO projects
        (id, name, path, description, session_prompt, openclaw_prompt)
      VALUES (@id, @name, @path, @description, @session_prompt, @openclaw_prompt)
    `);
    const imported = db.transaction((rows: Array<Record<string, unknown>>) => {
      let changes = 0;
      for (const row of rows) {
        changes += insert.run({
          id: row.id,
          name: row.name,
          path: row.path,
          description: row.description || null,
          session_prompt: row.session_prompt || null,
          openclaw_prompt: row.openclaw_prompt || null,
        }).changes;
      }
      return changes;
    })(prepared);
    if (imported > 0) {
      console.log(`  Imported ${imported} projects from ~/.agentmanager/projects.json`);
    }
  } catch {
    // No config file — that's fine, new user starts with empty projects
  }
}

export const projectRoutes: FastifyPluginAsync = async (app) => {
  let retry: NodeJS.Timeout | undefined;
  let pending: Promise<unknown> | undefined;
  let closed = false;
  app.addHook('onClose', async () => {
    closed = true;
    clearTimeout(retry);
    await pending;
  });

  // Retry only the derived file, always from the latest committed rows.
  async function saveSnapshot(attempt = 0): Promise<{snapshot_warning?: string}> {
    const db = getDb();
    const path = projectsFile();
    try {
      await exportToConfig();
      clearTimeout(retry);
      retry = undefined;
      return {};
    } catch {
      const delay = [250, 1000, 5000][attempt];
      if (!closed && !retry && delay) {
        retry = setTimeout(() => {
          retry = undefined;
          if (!closed && db.open && path === projectsFile() && db === getDb()) {
            pending = saveSnapshot(attempt + 1);
          }
        }, delay);
        retry.unref();
      }
      app.log.warn({attempt}, 'Project snapshot export failed');
      return {snapshot_warning:'项目变更已保存，配置备份暂未更新。系统会自动重试备份，无需重复提交。'};
    }
  }

  // List projects
  app.get('/projects', async (req,reply) => {
    const db = getDb();
    const userId=req.user!.id;
    const listAll = isAdminUser(userId) || userHasPermission(userId, 'project_access');
    const ids = listAll ? [] : [...userProjectIds(userId)];
    if (!listAll && !ids.length) return { projects: [] };
    const filter = listAll ? '' : `WHERE id IN (${ids.map(() => '?').join(',')})`;
    const projects = db.prepare(`SELECT p.*, u.id AS owner_key, u.username AS owner_name, u.display_name AS owner_display
      FROM (SELECT ${projectFields} FROM projects ${filter}) p LEFT JOIN users u ON u.id=p.owner_id
      ORDER BY p.name COLLATE NOCASE`).all(...ids) as (Project & {
        owner_key:string|null; owner_name:string|null; owner_display:string|null;
      })[];
    const accessFor = projectListAccess(userId);
    const inventory=keyInventory();
    return {agents:agentDescriptors().map(agent=>{
      const {environment,launch}=getAgent(agent.id);
      const choices=environment?.choices;
      return {...agent, ...(agent.id===defaultProjectAgent && {project_default:true}), ...(choices && {launch_providers:uniqueKeyChoices(choices(userId),inventory,undefined,true)}),
        ...(launch.idlePool && {idle_prepare:true,idle_default_environment:launch.defaultEnvironmentId})};
    }),
      projects: projects.map(({owner_key,owner_name,owner_display,...project}) => {
        const access = accessFor(project);
        return {
          ...project,
          owner: owner_key ? {id:owner_key,username:owner_name,display_name:owner_display} : null,
          tool_access: access ? {
            access_level: access.accessLevel,
            can_session: access.canSession,
            can_terminal: access.canTerminal,
            session_clients: access.sessionClients,
          } : null,
        };
      }),
    };
  });

  // Get single project
  app.get<{ Params: { id: string } }>('/projects/:id', async (req, reply) => {
    const db = getDb();
    const project = findProjectById(db, req.params.id);
    if (!project || !canReadProject(req.user!.id, req.params.id)) return reply.status(404).send({ error: 'Project not found' });
    return { project };
  });

  // Create project
  app.post<{
    Body: { name: string; path: string; description?: string; color?: string };
  }>('/projects', async (req, reply) => {
    if (!userCanCreateProjects(req.user!.id)) return reply.status(403).send({ error: '没有添加项目权限，请联系管理员' });
    if (hasRetiredProjectPrompt(req.body)) return reply.code(400).send({ error: retiredProjectPrompt });
    const { name, path, description, color } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 128 || typeof path !== 'string' || !path.trim()) {
      return reply.status(400).send({ error: 'A valid name and path are required' });
    }
    let canonicalPath: string;
    try {
      canonicalPath = await canonicalProjectDirectory(path);
    } catch {
      return reply.status(400).send({ error: 'Project path must be an existing directory' });
    }

    const db = getDb();
    const id = nanoid(12);

    const existing = db.prepare('SELECT id FROM projects WHERE path = ?').get(canonicalPath);
    if (existing) return reply.status(409).send({ error: 'Project with this path already exists' });

    db.transaction(() => {
      db.prepare("DELETE FROM settings WHERE key='projects_empty_after_delete'").run();
      db.prepare('INSERT INTO projects (id, name, path, description, color, owner_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, name.trim(), canonicalPath, description || null, color || '', req.user!.id);

      setProjectToolAccess({
        projectId: id,
        userId: req.user!.id,
        canSession: true,
        canTerminal: true,
        sessionClients: sessionClients().map((client) => client.id),
        grantedBy: req.user!.id,
      });
    })();
    // A new registered project must immediately become invisible inside every
    // member's existing OS sandbox.
    await stopAllMemberSessions();

    const project = db.prepare(`SELECT ${projectFields} FROM projects WHERE id = ?`).get(id);
    return { ok: true, project, ...await saveSnapshot() };
  });

  // Update project
  app.patch<{
    Params: { id: string };
    Body: { name?: string; description?: string; color?: string };
  }>('/projects/:id', async (req, reply) => {
    const db = getDb();
    const existing = findProjectById(db, req.params.id);
    if (!existing || !canWriteProject(req.user!.id, existing)) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    if (hasRetiredProjectPrompt(req.body)) return reply.code(400).send({ error: retiredProjectPrompt });
    const updates: string[] = [];
    const params: unknown[] = [];

    if (req.body.name) { updates.push('name = ?'); params.push(req.body.name); }
    if (req.body.description !== undefined) { updates.push('description = ?'); params.push(req.body.description); }
    if (req.body.color !== undefined) { updates.push('color = ?'); params.push(req.body.color); }

    if (updates.length === 0) return reply.status(400).send({ error: 'Nothing to update' });

    updates.push("updated_at = datetime('now')");
    params.push(req.params.id);

    const result = db.prepare(`UPDATE projects SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    if (result.changes === 0) return reply.status(404).send({ error: 'Project not found' });

    const project = db.prepare(`SELECT ${projectFields} FROM projects WHERE id = ?`).get(req.params.id);
    return { ok: true, project, ...await saveSnapshot() };
  });

  // Delete project
  app.delete<{ Params: { id: string } }>('/projects/:id', async (req, reply) => {
    const db = getDb();
    const project = findProjectById(db, req.params.id);
    if (!project || !(isProjectOwnerOrAdmin(req.user!.id,project.owner_id)||userHasProjectLevel(req.user!.id,project.id,'delete'))) return reply.status(404).send({ error: 'Project not found' });

    // A live process must never outlive the project registration that defines
    // its filesystem boundary. Stop it before removing the foreign key.
    const activeSessions = db.prepare(`
      SELECT id FROM sessions
      WHERE project_id = ?
        AND status IN ('pending', 'launching', 'running', 'detached', 'released')
    `).all(req.params.id) as { id: string }[];
    try {
      await Promise.all(activeSessions.map((session) => killSession(session.id)));
    } catch {
      return reply.status(500).send({ error: 'Failed to stop active project sessions' });
    }

    const result = db.transaction((projectId: string) => {
      // Preserve history while removing the project itself.
      db.prepare('UPDATE sessions SET project_id = NULL WHERE project_id = ?').run(projectId);
      db.prepare('UPDATE tasks SET project_id = NULL WHERE project_id = ?').run(projectId);
      db.prepare('UPDATE events SET project_id = NULL WHERE project_id = ?').run(projectId);
      const removed = db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      if (removed.changes && !db.prepare('SELECT 1 FROM projects LIMIT 1').get()) {
        db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('projects_empty_after_delete','1')").run();
      }
      return removed;
    })(req.params.id);
    if (result.changes === 0) return reply.status(404).send({ error: 'Project not found' });

    return { ok: true, ...await saveSnapshot() };
  });

  // Read project-level tool access grants
  app.get<{
    Params: { id: string };
  }>('/projects/:id/access', async (req, reply) => {
    const db = getDb();
    const project = findProjectById(db, req.params.id);
    if (!project || (!userHasPermission(req.user!.id, 'project_access', 'read') && !isProjectOwnerOrAdmin(req.user!.id, project.owner_id))) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    const rows = db.prepare(`
      SELECT
        a.user_id,
        a.can_session,
        a.can_terminal,
        a.access_level,
        a.session_clients,
        a.granted_by,
        a.updated_at,
        a.created_at,
        u.username,
        u.display_name,
        u.role
      FROM project_user_access a
      JOIN users u ON u.id = a.user_id
      WHERE a.project_id = ?
      ORDER BY u.username COLLATE NOCASE
    `).all(req.params.id) as (ProjectAccessRow & { username: string; display_name: string; role: string })[];

    const access = rows.map((row) => ({
      ...parseAccessRow(row),
      user_id: row.user_id,
      username: row.username,
      display_name: row.display_name,
      role: row.role,
      owner_id: project.owner_id,
    }));

    const users=db.prepare('SELECT id,username,display_name,role FROM users WHERE disabled=0 ORDER BY username').all();
    return { access, clients: sessionClients(),users };
  });

  // Update/create a project's user grant
  app.put<{
    Params: { id: string; userId: string };
    Body: {
      access_level?: SessionAccessLevel|null;
      can_session: boolean;
      can_terminal: boolean;
      session_clients: string[];
    };
  }>('/projects/:id/access/:userId', async (req, reply) => {
    const db = getDb();
    const project = findProjectById(db, req.params.id);
    if (!project || (!userHasPermission(req.user!.id, 'project_access', 'write') && !isProjectOwnerOrAdmin(req.user!.id, project.owner_id))) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    const target = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.userId) as { id: string } | undefined;
    if (!target) return reply.status(404).send({ error: 'User not found' });

    const body = req.body || {};
    const keys: Array<keyof typeof body> = ['can_session', 'can_terminal'];
    for (const key of keys) {
      if (typeof body[key] !== 'boolean') {
        return reply.status(400).send({ error: `Field ${key} is required` });
      }
    }

    if (!Array.isArray(body.session_clients) || !body.session_clients.every((id) => sessionClients().some((client) => client.id === id))
      || (body.can_session && body.session_clients.length === 0)) {
      return reply.status(400).send({ error: 'Session 必须选择至少一个有效客户端' });
    }
    const level=body.access_level===undefined?(body.can_session||body.can_terminal?'write':null):body.access_level;
    if(level!==null&&level!=='read'&&level!=='write'&&level!=='delete')return reply.code(400).send({error:'项目权限级别无效'});
    if((level===null||level==='read')&&(body.can_session||body.can_terminal))return reply.code(400).send({error:'项目无权限或只读权限不能创建会话或终端'});
    setProjectToolAccess({
      projectId: req.params.id,
      userId: req.params.userId,
      canSession: body.can_session,
      canTerminal: body.can_terminal,
      accessLevel:level,
      sessionClients: body.session_clients,
      grantedBy: req.user!.id,
    });
    for(const row of db.prepare(`SELECT s.id FROM sessions s WHERE s.project_id=? AND
      (s.created_by_user_id=? OR EXISTS(SELECT 1 FROM session_user_access a WHERE a.session_id=s.id AND a.user_id=?))`)
      .all(req.params.id,req.params.userId,req.params.userId) as Array<{id:string}>)sessionAccessChanged(row.id);
    // The hidden-path list is fixed when a process starts, so grant changes
    // terminate this user's live sessions and take effect immediately.
    await stopUserSessions(req.params.userId);
    insertEvent({type:'project.access.changed',project_id:req.params.id,
      data:{targetUserId:req.params.userId,actorUserId:req.user!.id,action:'grant',level}});

    return {
      ok: true,
      access: {
        user_id: req.params.userId,
        can_session: body.can_session,
        can_terminal: body.can_terminal,
        access_level:level,
        session_clients: body.can_session ? [...new Set(body.session_clients)] : [],
      },
    };
  });

  // Remove a project's explicit user grant
  app.delete<{
    Params: { id: string; userId: string };
  }>('/projects/:id/access/:userId', async (req, reply) => {
    const db = getDb();
    const project = findProjectById(db, req.params.id);
    if (!project || (!userHasPermission(req.user!.id, 'project_access', 'write') && !isProjectOwnerOrAdmin(req.user!.id, project.owner_id))) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    const removed = removeProjectUserAccess(req.params.id, req.params.userId);
    if (removed === 0) return reply.status(404).send({ error: 'Grant not found' });
    for(const row of db.prepare(`SELECT s.id FROM sessions s WHERE s.project_id=? AND
      (s.created_by_user_id=? OR EXISTS(SELECT 1 FROM session_user_access a WHERE a.session_id=s.id AND a.user_id=?))`)
      .all(req.params.id,req.params.userId,req.params.userId) as Array<{id:string}>)sessionAccessChanged(row.id);
    await stopUserSessions(req.params.userId);
    insertEvent({type:'project.access.changed',project_id:req.params.id,
      data:{targetUserId:req.params.userId,actorUserId:req.user!.id,action:'revoke'}});
    return { ok: true };
  });

  // Browse directories (for folder picker UI)
  app.get<{
    Querystring: { path?: string };
  }>('/browse', async (req, reply) => {
    if (!userCanCreateProjects(req.user!.id)) return reply.status(403).send({ error: '没有添加项目权限，请联系管理员' });
    const requestedPath = req.query.path;
    if (requestedPath !== undefined && (typeof requestedPath !== 'string' || requestedPath.includes('\0'))) {
      return reply.status(400).send({ error: 'Invalid directory path' });
    }
    const dirPath = resolve(requestedPath || homedir());

    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      const dirs: { name: string; path: string; hasChildren: boolean }[] = [];

      for (const entry of entries) {
        if (!(await isBrowsableDirectory(dirPath, entry))) continue;

        const fullPath = join(dirPath, entry.name);
        let hasChildren = false;
        try {
          const children = await readdir(fullPath, { withFileTypes: true });
          for (const child of children) {
            if (await isBrowsableDirectory(fullPath, child)) {
              hasChildren = true;
              break;
            }
          }
        } catch {
          // Can't read subdirectory
        }

        dirs.push({ name: entry.name, path: fullPath, hasChildren });
      }

      dirs.sort((a, b) => a.name.localeCompare(b.name));

      return {
        path: dirPath,
        parent: dirPath === '/' ? null : resolve(dirPath, '..'),
        folderName: basename(dirPath),
        dirs,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
        return reply.status(404).send({ error: 'Directory not found' });
      }
      if (code === 'EACCES' || code === 'EPERM') return reply.status(403).send({ error: 'Permission denied' });
      return reply.status(500).send({ error: 'Failed to browse directory' });
    }
  });

};

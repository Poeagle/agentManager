import { FastifyPluginAsync } from 'fastify';
import { getDb } from '../db/index.js';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { userHasProjectLevel, userProjectIds } from '../auth.js';
import { requirePermission } from '../services/rbac.js';

const newTask = z.object({
  project_id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  description: z.string().nullish(),
  priority: z.number().int().nullish(),
});
const taskFilters = z.object({ status: z.string().optional(), project_id: z.string().optional() });
const taskUpdate = z.object({ status: z.enum(['queued', 'running', 'completed', 'failed']) });

export const taskRoutes: FastifyPluginAsync = async (app) => {
  // List tasks
  app.get('/tasks', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'read')) return;
    const query = taskFilters.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: '项目和状态筛选各只能提供一个值' });
    const { project_id: projectId, status } = query.data;
    const userId = req.user!.id;
    const db = getDb();
    const projects = userProjectIds(userId);
    if (projectId && !projects.has(projectId)) return { tasks: [] };
    const visibleProjects = projectId ? [projectId] : [...projects];
    if (!visibleProjects.length) return { tasks: [] };

    const tasks = db.prepare(`
      SELECT * FROM tasks WHERE project_id IN (${visibleProjects.map(() => '?').join(',')})
      ${status ? 'AND status = ?' : ''} ORDER BY created_at DESC, rowid DESC LIMIT 50
    `).all(...visibleProjects, ...(status ? [status] : []));
    return { tasks };
  });

  // Create a task
  app.post('/tasks', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    const userId = req.user!.id;
    const input = newTask.safeParse(req.body);
    if (!input.success) {
      return reply.code(400).send({ error: '项目 ID 和标题必填，优先级须为整数' });
    }
    const { project_id, title, description, priority } = input.data;
    if (!userHasProjectLevel(userId, project_id, 'write')) {
      return reply.code(403).send({ error: '项目不存在或无权写入' });
    }

    const db = getDb();
    const id = nanoid(12);

    const result = db.prepare(`
      INSERT INTO tasks (id, project_id, title, description, priority)
      SELECT ?, id, ?, ?, ? FROM projects WHERE id = ?
    `).run(id, title, description || null, priority ?? 0, project_id);
    if (!result.changes) return reply.code(403).send({ error: '项目不存在或无权写入' });

    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return { ok: true, task };
  });

  // Update task status
  app.patch<{ Params: { id: string } }>('/tasks/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    const userId = req.user!.id;
    const db = getDb();
    const task = db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(req.params.id) as { project_id: string | null } | undefined;
    if (!task?.project_id || !userHasProjectLevel(userId, task.project_id, 'read')) {
      return reply.code(404).send({ error: '找不到项目任务' });
    }
    if (!userHasProjectLevel(userId, task.project_id, 'write')) {
      return reply.code(403).send({ error: '无权修改此项目任务' });
    }
    const input = taskUpdate.safeParse(req.body);
    if (!input.success) {
      return reply.code(400).send({ error: '任务状态必须为 queued、running、completed 或 failed' });
    }
    const result = db.prepare('UPDATE tasks SET status = ? WHERE id = ? AND project_id = ?')
      .run(input.data.status, req.params.id, task.project_id);

    if (result.changes === 0) return reply.code(404).send({ error: '找不到项目任务' });
    return { ok: true };
  });
};

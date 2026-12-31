import { stat } from 'node:fs/promises';
import { agentDescriptors, getAgent, type SessionExecutable } from '../services/agents/index.js';
import { findExecutable } from '../services/agents/management-cli.js';
import { isAdmin, isBrowserInput } from '../auth.js';
import { createProgramOperations, listAgentPrograms, programActions, programFailure } from '../services/agents/programs.js';
import {DEFAULT_SEND_GUARD,SEND_GUARD_KEY,validateSendGuard} from '../services/send-guard-policy.js';
import type { FastifyPluginAsync } from 'fastify';
import { getDb } from '../db/index.js';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { fileURLToPath } from 'url';
import { requirePermission } from '../services/rbac.js';
import { withAllPermissions, type CliType } from '../services/cli-command.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Default values for all settings */
const DEFAULTS: Record<string, string> = {
  [SEND_GUARD_KEY]:JSON.stringify(DEFAULT_SEND_GUARD),
  session_claude_command: 'claude --dangerously-skip-permissions',
  session_codex_command: 'codex --dangerously-bypass-approvals-and-sandbox',
  app_font_size: '16',
  app_font_family: '',
  app_theme: 'midnight',           // UI theme id (see dashboard/src/lib/themes.ts)
  statusline_prompted: 'false',    // whether we've asked the user about statusline install
};

const COMMAND_TYPES: Record<string, CliType> = {
  session_claude_command: 'claude',
  session_codex_command: 'codex',
};

function executableSettings() {
  const entries = new Map<string, { id: string; executable: SessionExecutable }>();
  for (const { id } of agentDescriptors()) {
    const executable = getAgent(id).management.program?.executable;
    if (executable) entries.set(`session_${id}_command`, { id, executable });
  }
  return entries;
}

async function validExecutable(value: string, executable: SessionExecutable) {
  if (!value) return true;
  const path = await findExecutable(value);
  if (!path || !(await stat(path).catch(() => null))?.isFile()) return false;
  return !executable.validate || executable.validate(value);
}

export function effectiveSettings(rows: { key: string; value: string }[]): Record<string, string> {
  const settings: Record<string, string> = { ...DEFAULTS };
  for (const key of executableSettings().keys()) settings[key] = '';
  // This endpoint is readable by every authenticated user. Keep private
  // server-only settings (for example an LLM API key) out of this response.
  for (const row of rows) {
    if (Object.hasOwn(settings, row.key)) settings[row.key] = row.value;
  }
  for (const [key, cliType] of Object.entries(COMMAND_TYPES)) {
    settings[key] = withAllPermissions(settings[key] || cliType, cliType);
  }
  return settings;
}

export function getSetting(key: string): string {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? DEFAULTS[key] ?? '';
}

export const settingsRoutes: FastifyPluginAsync = async (app) => {
  const operations = createProgramOperations();
  app.addHook('preClose', operations.close);
  app.get('/settings/agent-programs/progress', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'read')) return;
    return reply.header('Cache-Control', 'private, no-store').send({ jobs: operations.progress() });
  });
  app.get('/settings/agent-programs', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'read')) return;
    return { programs: await listAgentPrograms() };
  });

  for (const action of Object.keys(programActions) as (keyof typeof programActions)[]) {
    app.post<{ Params: { agentId: string }; Body: { scope?: string } }>(`/settings/agent-programs/:agentId/${action}`, async (req, reply) => {
      if (!requirePermission(req, reply, 'settings', 'write')) return;
      if (!isBrowserInput(req) || !isAdmin(req.user!.id)) {
        return reply.code(403).send({ error: '仅管理员可在网页管理 Agent 程序' });
      }
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || (action === 'install'
        ? Object.keys(body).length !== 0
        : Object.keys(body).length !== 1 || !['managed', 'local', 'global', 'environment'].includes(body.scope ?? ''))) {
        return reply.code(400).send({ error: '程序操作参数无效' });
      }
      try {
        const { job, task } = operations.start(req.params.agentId, action, body.scope);
        if (req.headers.prefer === 'respond-async') {
          // The operation records its terminal error for the progress endpoint.
          void task.catch(() => {});
          return reply.code(202).send({ job });
        }
        return await task;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 400) return reply.code(400).send({ error: '未知的 Agent 类型' });
        return reply.code(status === 409 ? 409 : 502).send({ error: programFailure(action, error) });
      }
    });
  }

  // Get all settings
  app.get('/settings', async () => {
    const db = getDb();
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    return { settings: effectiveSettings(rows), server_time: Date.now() };
  });

  // Update settings
  app.put<{
    Body: { settings: Record<string, string> };
  }>('/settings', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    const { settings } = req.body;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return reply.status(400).send({ error: 'settings object is required' });
    }
    if(Object.hasOwn(settings,SEND_GUARD_KEY)){
      if(!isAdmin(req.user!.id))return reply.code(403).send({error:'只有管理员可以设置发送保护'});
      try{if(typeof settings[SEND_GUARD_KEY]!=='string'||settings[SEND_GUARD_KEY].length>20000)throw Error('发送保护配置过大或格式无效');validateSendGuard(JSON.parse(settings[SEND_GUARD_KEY]));}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'发送保护配置无效'});}
    }
    if(Object.prototype.hasOwnProperty.call(settings,'app_font_family')&&
      (typeof settings.app_font_family!=='string'||! /^[\p{L}\p{N} _.-]{0,100}$/u.test(settings.app_font_family))) {
      return reply.status(400).send({error:'字体名称最多 100 字符，可包含中英文、数字、空格、点、横线和下划线。'});
    }

    const executables = executableSettings();
    const changed = new Set<string>();
    for (const [key, entry] of executables) {
      if (!Object.hasOwn(settings, key)) continue;
      if (!isBrowserInput(req) || !isAdmin(req.user!.id)) {
        return reply.code(403).send({ error: '仅管理员可在网页修改会话程序路径' });
      }
      const value = settings[key];
      if (typeof value !== 'string' || value.length > 2048 || /[\0\r\n]/.test(value) ||
          !await validExecutable(value.trim(), entry.executable)) {
        return reply.code(400).send({ error: `程序路径无效或不可执行。${entry.executable.hint}` });
      }
      changed.add(entry.id);
    }
    if (changed.size && operations.progress().some(job => job.state === 'running' && changed.has(job.agentId))) {
      return reply.code(409).send({ error: '程序操作进行中，请完成后再修改路径' });
    }
    const db = getDb();
    const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

    const allowed = new Set([...Object.keys(DEFAULTS), ...executables.keys()]);
    db.transaction(() => {
      for (const [key, value] of Object.entries(settings)) {
        if (!allowed.has(key)) continue;
        const command = COMMAND_TYPES[key];
        const text = String(value);
        if (command) upsert.run(key, withAllPermissions(text.trim() || command, command));
        else upsert.run(key, executables.has(key) ? text.trim() : text);
      }
    })();

    if (changed.size) operations.commandChanged();

    // Return current state
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    return { ok: true, settings: effectiveSettings(rows) };
  });

  const STATUSLINE_SCRIPT = 'agentmanager-statusline.sh';
  const STATUSLINE_MARKER = '// agentmanager-managed-statusline';

  function getGlobalSettingsPath(): string {
    return join(homedir(), '.claude', 'settings.json');
  }

  function getStatuslineScriptPath(): string {
    return join(homedir(), '.claude', STATUSLINE_SCRIPT);
  }

  function readGlobalSettings(): Record<string, any> {
    const p = getGlobalSettingsPath();
    if (!existsSync(p)) return {};
    try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return {}; }
  }

  function writeGlobalSettings(settings: Record<string, any>): void {
    const p = getGlobalSettingsPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
  }

  // Check if AgentManager statusline is installed
  app.get('/settings/statusline', async () => {
    const settings = readGlobalSettings();
    const scriptPath = getStatuslineScriptPath();
    const installed = !!(
      settings.statusLine?.command?.includes(STATUSLINE_SCRIPT) &&
      existsSync(scriptPath)
    );
    return { installed };
  });

  app.put<{ Body:{installed:boolean} }>('/settings/statusline',async(req,reply)=>{
    if (!requirePermission(req,reply,'settings','write')) return;
    if (typeof req.body?.installed!=='boolean' || Object.keys(req.body).length!==1)
      return reply.code(400).send({error:'Expected installed (boolean)',fields:['installed']});
    const scriptDest = getStatuslineScriptPath();
    const settings = readGlobalSettings();
    const existing = settings.statusLine;
    if (existing && existing._comment !== STATUSLINE_MARKER && existing.command !== scriptDest)
      return reply.code(409).send({error:'Status line is managed outside the platform'});
    if (req.body.installed) {
      mkdirSync(dirname(scriptDest), {recursive:true});
      writeFileSync(scriptDest, readFileSync(join(__dirname,'..','data','statusline.sh')), {mode:0o755});
      settings.statusLine = {type:'command',command:scriptDest,_comment:STATUSLINE_MARKER};
      writeGlobalSettings(settings);
    } else {
      if (existing) {
        delete settings.statusLine;
        writeGlobalSettings(settings);
      }
      if (existsSync(scriptDest)) unlinkSync(scriptDest);
    }
    return {ok:true, installed:req.body.installed};
  });
};

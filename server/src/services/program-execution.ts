import { captureProgramLog, priorProgramLog } from './program-logs.js';
import { stageDependencies } from '../shared/schedule.js';
import { fileURLToPath } from 'node:url';
import { deniedFeature, featureLimits } from './feature-permissions.js';
import { randomBytes } from 'node:crypto';
import { config as serverConfig } from '../config.js';
import { agentDocsApiPath } from './agent-docs-mcp.js';
import { userHasPermission } from './rbac.js';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import {
  accessSync,
  mkdtempSync,
  rmSync,
  existsSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { userCanUseSessionTool, userCanUseToolForProject } from '../auth.js';
import { canScheduleChannelSession } from './agents/scheduling.js';
import { getDb } from '../db/index.js';

const pathField = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .regex(/^[^\0]+$/);
const scriptSchema = z.strictObject({
  platform_api: z.union([z.boolean(), z.literal('read')]).optional().describe(
    'Use read for report queries, true for owner read/write. Enable only for trusted code. Inject temporary owner credentials for the platform JSON API catalog and invocation during this program or workflow step. Off by default.',
  ),
  runtime: z.enum(['python', 'node', 'shell']),
  script: pathField.optional().describe('Project-relative script path. Use either script or source.'),
  source: z
    .string()
    .trim()
    .min(1)
    .max(64000)
    .regex(/^[^\0]+$/)
    .optional()
    .describe('Inline source. Standalone Python or Bash may start with # agentmanager: resume to receive {run_id,resumed} on stdin. On restart only collect the existing result.'),
  interpreter: pathField.optional().describe('Project-relative interpreter, e.g. .venv/bin/python'),
  cwd: pathField.optional(),
  args: z
    .array(
      z
        .string()
        .max(2048)
        .regex(/^[^\0]*$/),
    )
    .max(64)
    .optional(),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(3600)
    .optional()
    .describe('Seconds for a standalone program or one workflow step. Default 300.'),
});
const stageFields = {
  depends_on: z
    .array(z.number().int().positive())
    .optional()
    .describe('Earlier stage numbers (1-based). Omit for previous, [] for independent, [1,2] to join.'),
  name: z.string().trim().min(1).max(100),
  when: z
    .enum(['success', 'always'])
    .optional()
    .describe('Default success. always also handles failure without clearing it.'),
};
const stageSchema = z.union([
  scriptSchema.extend(stageFields),
  z.strictObject({
    ...stageFields,
    runtime: z.literal('ai'),
    prompt: z.string().trim().min(1).max(16000),
    timeout: scriptSchema.shape.timeout,
  }),
]);
export type WorkflowStage = z.infer<typeof stageSchema>;
export const programSchema = z.strictObject({
  execution_project_id: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Required for Channels programs. Select an authorized project for files and program execution. Results stay in the sending conversation.',
    ),
  ...scriptSchema.shape,
  runtime: z.enum(['python', 'node', 'shell', 'workflow']),
  steps: z
    .array(stageSchema)
    .min(1)
    .optional()
    .describe(
      'Programs and AI emit JSON for dependent stages. One input passes through, multiple inputs are keyed by stage number. A final stage can report in Markdown.',
    ),
  display: z
    .enum(['each', 'merge', 'alerts', 'digest', 'silent'])
    .optional()
    .describe('Each execution creates one card. Legacy display and period values are ignored.'),
  period: z.enum(['hour', 'day']).optional(),
  channel_notify: z
    .boolean()
    .optional()
    .describe('Also deliver the summary to authorized project completion subscriptions.'),
  notify: z.enum(['never', 'alerts', 'always']).optional(),
  analyze: z.enum(['never', 'alerts', 'signal', 'always']).optional(),
}).meta({
  // Publish the same restriction as validateProgram while preserving rejected write receipts.
  not: { properties: { runtime: { const: 'workflow' } }, required: ['runtime'], anyOf: [{ required: ['timeout'] }, { required: ['platform_api'] }] },
});
export type Program = z.infer<typeof programSchema>;
export interface ProgramTarget {
  project_id: string | null;
  target_session_id?: string | null;
  program?: Pick<Program, 'execution_project_id'> | string | null;
}

export function executionProject(target: ProgramTarget): string | undefined {
  const config = typeof target.program === 'string' ? JSON.parse(target.program) : target.program;
  return config?.execution_project_id ?? target.project_id ?? undefined;
}

export function programRoot(user: string, target: ProgramTarget) {
  const id = target.target_session_id;
  const projectId = executionProject(target);
  if (!projectId) throw Error('请在 program.execution_project_id 指定有程序执行权限的执行项目，结果仍在当前渠道会话展示');
  if (target.project_id !== null && target.project_id !== projectId) throw Error('项目 agent 只可在所属项目执行程序');
  const project =
    id &&
    (getDb()
      .prepare(
        `
    SELECT p.path FROM projects p JOIN sessions s ON s.id=?
    WHERE p.id=? AND s.project_id IS ? AND s.created_by_user_id=? AND s.mode='session'
  `,
      )
      .get(id, projectId, target.project_id, user) as { path: string } | undefined);
  if (
    !project ||
    !id ||
    !userCanUseToolForProject(user, projectId, 'terminal') ||
    !(target.project_id === null
      ? canScheduleChannelSession(id, user)
      : userCanUseSessionTool(user, id, '', 'session', 'write'))
  ) {
    throw Error('需要项目程序执行权限和本人可写的目标会话');
  }
  return project.path;
}

function inside(root: string, file: string) {
  const rel = relative(root, file);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw Error('路径必须位于项目内');
  return rel;
}

function projectPath(root: string, path: string, dir = false) {
  if (isAbsolute(path)) throw Error('请使用项目相对路径');
  const full = resolve(root, path);
  inside(root, full);
  try {
    inside(root, realpathSync(full));
    if (dir ? statSync(full).isDirectory() : statSync(full).isFile()) return full;
  } catch {
    /* do not expose host paths */
  }
  throw Error(dir ? '工作目录不存在或超出项目' : '脚本不存在或超出项目');
}

export function validateProgram(root: string, config: Program) {
  if (config.runtime !== 'workflow') {
    if (config.steps) throw Error('多阶段任务请选择任务编排');
    prepareProgram(root, config);
    return;
  }
  if (config.timeout !== undefined)
    throw Error('workflow 不支持 program.timeout，请移除该字段，在各阶段用 program.steps[].timeout 设置超时（1–3600 秒）');
  if (
    !config.steps?.length ||
    config.platform_api !== undefined ||
    config.script ||
    config.source ||
    config.args ||
    config.cwd ||
    config.interpreter ||
    (config.analyze && config.analyze !== 'never')
  )
    throw Error('请在编排的各个阶段设置程序或 AI 指令');
  if (Buffer.byteLength(JSON.stringify(config)) > 256 * 1024) throw Error('编排配置超过 256 KiB');
  for (const [i, stage] of config.steps.entries()) {
    const deps = stageDependencies(stage, i);
    if (new Set(deps).size !== deps.length || deps.some((n) => n > i))
      throw Error('第 ' + (i + 1) + ' 阶段只能依赖之前的阶段，且不可重复');
    if (stage.runtime !== 'ai') prepareProgram(root, stage);
    else
      for (const token of stage.prompt.matchAll(/\{\{\s*([\p{L}\p{N}_.-]+)\s*\}\}/gu)) {
        if (
          (!['task_id', 'run_id', 'previous.status', 'previous.result', 'previous.summary', 'previous.output'].includes(
            token[1],
          ) &&
            !token[1].startsWith('previous.result.')) ||
          (!deps.length && token[1].startsWith('previous.'))
        )
          throw Error('第 ' + (i + 1) + ' 阶段的占位符不可用 ' + token[0]);
      }
  }
}

export function prepareProgram(root: string, config: Program) {
  if (config.runtime === 'workflow') throw Error('编排需逐阶段执行');
  root = realpathSync(root);
  if (root === '/') throw Error('程序工作目录必须在独立项目内');
  if (process.platform === 'darwin') {
    if (!existsSync('/usr/bin/sandbox-exec')) throw Error('macOS 程序任务需要 sandbox-exec');
  } else if (process.platform !== 'linux' || !existsSync('/usr/bin/bwrap')) {
    throw Error('程序任务需要 Linux bubblewrap 或 macOS sandbox-exec');
  }
  if (!!config.script === !!config.source) throw Error('请选择一个项目脚本或填写一段代码');
  const cwd = projectPath(root, config.cwd || '.', true);
  const file = config.script && projectPath(root, config.script);
  // Interpreter symlinks in a virtual environment are resolved inside the sandbox.
  const interpreter = config.interpreter;
  if (interpreter && (isAbsolute(interpreter) || !inside(root, resolve(root, interpreter))))
    throw Error('解释器需为项目相对路径');
  const command = interpreter
    ? resolve(root, interpreter)
    : { python: 'python3', node: 'node', shell: 'bash' }[config.runtime];
  try {
    if (file) accessSync(file, constants.R_OK);
    accessSync(cwd, constants.X_OK);
    if (interpreter) {
      if (!statSync(command).isFile()) throw Error();
      accessSync(command, constants.X_OK);
    }
  } catch { throw Error('工作目录、脚本或解释器不可访问，请检查路径和权限'); }
  const args = file
    ? [file]
    : config.runtime === 'node'
      ? ['-e', config.source!, '--']
      : config.runtime === 'shell'
        ? ['-c', config.source!, 'program']
        : ['-c', config.source!];
  return { cwd, command, args: [...args, ...(config.args ?? [])] };
}

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const block = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['text', 'markdown', 'code', 'log']), text: z.string(), language: z.string().optional() }),
  z.object({
    type: z.literal('table'),
    columns: z.array(z.string()).max(64),
    rows: z.array(z.array(cell).max(64)).max(500),
  }),
  z.object({
    type: z.literal('metrics'),
    items: z.array(z.object({ label: z.string(), value: cell, unit: z.string().optional() })).max(50),
  }),
  z
    .object({
      type: z.literal('chart'),
      labels: z.array(z.string()).max(200),
      values: z.array(z.number()).max(200),
      title: z.string().optional(),
    })
    .refine((b) => b.values.length === b.labels.length),
  z.object({ type: z.enum(['file', 'image']), path: pathField, name: z.string().max(200).optional() }),
]);
const report = z.object({
  version: z.literal(1).optional(),
  summary: z.string().max(1000).optional(),
  level: z.enum(['info', 'success', 'warning', 'error']).optional(),
  content: z.array(block).max(40).optional(),
  notify:z.boolean().optional(),
  trigger_agent: z.boolean().optional(),
  data: z.unknown().optional(),
});
export interface Snapshot {
  name: string;
  bytes: Buffer;
  mime: string;
}
function snapshot(root: string, cwd: string, path: string, name: string | undefined, remaining: number): Snapshot {
  if (isAbsolute(path)) throw Error();
  const full = realpathSync(resolve(cwd, path));
  inside(root, full);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (process.platform === 'darwin') {
      // macOS has no procfs. Match the opened file to the revalidated in-project path.
      const current = realpathSync(full);
      inside(root, current);
      const named = statSync(current);
      if (stat.dev !== named.dev || stat.ino !== named.ino || !named.isFile()) throw Error();
    } else {
      inside(root, realpathSync('/proc/self/fd/' + fd));
    }
    if (!stat.isFile() || stat.size > remaining) throw Error();
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, stat.size, 0) !== stat.size) throw Error();
    const head = bytes.subarray(0, 12).toString('hex');
    const mime = head.startsWith('89504e470d0a1a0a')
      ? 'image/png'
      : head.startsWith('ffd8ff')
        ? 'image/jpeg'
        : head.startsWith('47494638')
          ? 'image/gif'
          : /^52494646.{8}57454250/.test(head)
            ? 'image/webp'
            : 'application/octet-stream';
    return { name: (name || full.split('/').pop() || 'download').replace(/[\x00-\x1f/\\]/g, '_'), bytes, mime };
  } finally {
    closeSync(fd);
  }
}

export function parseOutput(stdout: string, root: string, cwd: string, credential?: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    /* ordinary stdout */
  }
  const parsed = report.safeParse(raw);
  const files: Snapshot[] = [];
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    !(parsed.success && parsed.data.content) &&
    (!parsed.success ||
      Object.keys(raw).some((k) => !Object.hasOwn(parsed.data, k)) ||
      Object.keys(raw).every((k) => k === 'version' || k === 'trigger_agent'))
  ) {
    const entries = Object.entries(raw);
    return {
      summary: '程序返回 ' + entries.length + ' 个字段',
      level: 'info',
      files,
      notify:parsed.success&&parsed.data.notify===true,
      trigger_agent: parsed.success && parsed.data.trigger_agent === true,
      content:
        entries.length <= 100
          ? [
              {
                type: 'table',
                columns: ['字段', '值'],
                rows: entries.map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]),
              },
            ]
          : [{ type: 'code', text: stdout }],
    };
  }
  if (!parsed.success || !Object.keys(parsed.data).length) {
    return {
      summary: stdout.trim().split('\n')[0].slice(0, 200) || '执行完成',
      level: 'info',
      content:
        stdout.trim().includes('\n') || stdout.trim().length > 200 ? [{ type: 'text', text: stdout.trim() }] : [],
      files,
      trigger_agent: false,
    };
  }
  let remaining = 8 * 1024 * 1024;
  const result = parsed.data;
  let incomplete = false;
  const content: unknown[] = (result.content ?? []).map((b) => {
    if (!('path' in b)) return b;
    try {
      if (files.length >= 12) throw Error();
      const file = snapshot(root, cwd, b.path, b.name, remaining);
      if (credential && file.bytes.includes(credential)) throw Error();
      remaining -= file.bytes.length;
      return {
        type: b.type === 'image' && file.mime.startsWith('image/') ? 'image' : 'file',
        name: file.name,
        index: files.push(file) - 1,
      };
    } catch {
      incomplete = true;
      return { type: 'text', text: '附件不可用，请检查文件路径、大小及权限' };
    }
  });
  if (result.data !== undefined)
    content.push({ type: 'code', language: 'json', text: JSON.stringify(result.data).slice(0, 32768) });
  return {
    structuredSummary: result.summary,
    summary: result.summary || '执行完成',
    level: incomplete ? 'warning' : result.level || 'info',
    content,
    files,
    notify:result.notify,
    trigger_agent: result.trigger_agent,
  };
}

export const restartReason = '服务重启，程序结果待确认';
const workflows = new Map<string, AbortController>();
export async function withWorkflow(runId: string, work: (signal: AbortSignal) => Promise<Execution>) {
  if (workflows.size >= 8) throw Error('编排并发已达上限');
  const controller = new AbortController();
  workflows.set(runId, controller);
  try {
    return await work(controller.signal);
  } finally {
    workflows.delete(runId);
  }
}
const active = new Map<string, (shutdown?: boolean) => void>();
export function stopProgram(runId: string) {
  const flow = workflows.get(runId);
  flow?.abort();
  const stop = active.get(runId);
  stop?.();
  return !!stop || !!flow;
}
export function shutdownPrograms() {
  for (const flow of workflows.values()) flow.abort(restartReason);
  for (const stop of active.values()) stop(true);
}
export interface StageReceipt {
  depends_on: number[];
  input?: string;
  name: string;
  runtime: WorkflowStage['runtime'];
  status: 'pending' | 'running' | 'queued' | 'success' | 'failed' | 'stopped' | 'skipped';
  started_at?: string;
  finished?: string;
  output?: Omit<Execution, 'steps' | 'files'>;
}
export interface Execution {
  steps?: StageReceipt[];
  summary: string;
  level: string;
  content: unknown[];
  files: Snapshot[];
  notify?:boolean;
  trigger_agent?: boolean;
  log_bytes?: number;
  log_error?: string;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
  stdout: string;
  stderr: string;
  exit_code: number | null;
  duration_ms: number;
  failure?: string;
  cancelled?: boolean;
  suspended?: boolean;
  interrupted?: boolean;
}
type Invocation = ReturnType<typeof prepareProgram>;

const apiClient = fileURLToPath(new URL('../data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));

function linuxProgram(root: string, { cwd, command, args }: Invocation, api: boolean) {
  const sandbox = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--ro-bind',
    '/usr',
    '/usr',
    ...[
      'bin',
      'lib',
      'lib64',
      'sbin',
      'etc/ssl',
      'etc/hosts',
      'etc/resolv.conf',
      'etc/ld.so.cache',
      'etc/localtime',
    ].flatMap((p) => ['--ro-bind-try', '/' + p, '/' + p]),
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--bind',
    root,
    root,
    ...(api ? ['--ro-bind', apiClient, '/tmp/platform_api.py'] : []),
    '--chdir',
    cwd,
    '--',
    command,
    ...args,
  ];
  return { executable: '/usr/bin/bwrap', args: sandbox, home: '/tmp', path: '/usr/local/bin:/usr/bin:/bin' };
}

// Pass paths as parameters so project names cannot inject sandbox rules.
const macProfile = `
(version 1)
(deny default)
(import "system.sb")
(allow process-exec process-fork sysctl-read file-read-metadata)
(allow signal (target self))
(allow file-read* file-map-executable
  (subpath "/System") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/share")
  (subpath "/bin") (subpath "/Library/Developer") (subpath "/Applications/Xcode.app")
  (subpath "/opt/homebrew/Cellar") (subpath "/usr/local/Cellar")
  (subpath "/Library/Frameworks/Python.framework") (literal (param "NODE")) (literal (param "CLIENT"))
  (subpath "/private/etc/ssl") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")
  (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* file-map-executable (subpath (param "ROOT")) (subpath (param "TEMP")))
(allow file-read* file-write* (literal "/dev/null"))
(allow network-outbound (remote ip) (remote unix-socket (literal "/private/var/run/mDNSResponder")))
(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.dnssd.service"))`;

function macProgram(root: string, { command, args }: Invocation, api: boolean) {
  const home = mkdtempSync(resolve(realpathSync(tmpdir()), 'scheduled-program-'));
  const path = '/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin';
  const runtime = command === 'node' ? process.execPath : command;
  return {
    executable: '/usr/bin/sandbox-exec',
    home,
    path,
    args: [
      '-D',
      `ROOT=${root}`,
      '-D',
      `TEMP=${home}`,
      '-D',
      `NODE=${process.execPath}`,
      '-D',
      `CLIENT=${api ? apiClient : process.execPath}`,
      '-p',
      macProfile,
      runtime,
      ...args,
    ],
  };
}

type ProgramOwner = ProgramTarget & { user_id: string };
const programSessions = new Map<string, { task: ProgramOwner; root: string; readOnly: boolean; expires: number }>();

// Never give a script a reusable agent credential. A grant lives only as long as its child process.
function programConnection(task: ProgramOwner, root: string, timeout: number, readOnly: boolean) {
  const token = 'sp1.' + randomBytes(32).toString('base64url');
  const host = serverConfig.host.includes(':') && serverConfig.host !== '::' ? '[::1]' : '127.0.0.1';
  programSessions.set(token, { task, root, readOnly, expires: Date.now() + timeout * 1000 });
  return {
    environment: {
      AGENT_MANAGER_PLATFORM_API: process.platform === 'darwin' ? apiClient : '/tmp/platform_api.py',
      AGENT_MANAGER_COLLABORATION_URL: `http://${host}:${serverConfig.port}${agentDocsApiPath}`,
      AGENT_MANAGER_COLLABORATION_SESSION: token,
    },
    revoke: () => programSessions.delete(token),
  };
}

export function scheduledProgramActor(header: string) {
  const grant = programSessions.get(header.slice(7));
  if (!grant || Date.now() >= grant.expires) return;
  const { task, root } = grant;
  try {
    if (task.target_session_id && userHasPermission(task.user_id, 'agent_api') &&
        !deniedFeature(featureLimits(task.user_id), ['scheduled', 'scheduled_run'], 'write') &&
        realpathSync(programRoot(task.user_id, task)) === root)
      return { userId: task.user_id, sessionId: task.target_session_id, readOnly: grant.readOnly };
  } catch {
    // Project, program, channel or session authorization changed while the child was running.
  }
  throw Object.assign(Error('定时程序的平台访问权限已失效'), { statusCode: 403 });
}

export async function executeProgram(
  runId: string,
  root: string,
  config: Program,
  owner: ProgramOwner,
  options: { stdin: string; signal?: AbortSignal; stage?: number; resumable?: boolean; resume?: boolean },
): Promise<Execution> {
  const { stdin, signal, stage = 0, resumable, resume } = options;
  const previous = resume ? await priorProgramLog(runId) : [];
  root = realpathSync(root);
  const invocation = prepareProgram(root, config);
  const { cwd } = invocation;
  if (active.size >= 8) throw Error('程序并发已达上限');
  const start = Date.now();
  // Isolate host files, environment and descendant processes. Never fall back to a login shell.
  const mac = process.platform === 'darwin';
  const sandbox = mac ? macProgram(root, invocation, !!config.platform_api) : linuxProgram(root, invocation, !!config.platform_api);
  const connection = config.platform_api ? programConnection(owner, root, config.timeout ?? 300, config.platform_api === 'read') : undefined;
  const launch = () =>
    spawn(sandbox.executable, sandbox.args, {
      cwd: mac ? cwd : undefined,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...connection?.environment,
        PATH: sandbox.path,
        HOME: sandbox.home,
        ...(mac ? { TMPDIR: sandbox.home } : {}),
        LANG: 'C.UTF-8',
        PYTHONUNBUFFERED: '1',
      },
    });
  const cleanup = () => {
    connection?.revoke();
    if (mac) rmSync(sandbox.home, { recursive: true, force: true });
  };
  let child: ReturnType<typeof launch>;
  try {
    child = launch();
    if (connection) child.once('exit', connection.revoke);
    child.stdin.on('error', () => {
      /* A program may finish without reading stdin. */
    });
    child.stdin.end(stdin);
  } catch (error) {
    cleanup();
    throw error;
  }
  let failure: string | undefined,
    cancelled = false;
  const killGroup = () => {
    connection?.revoke();
    if (child.pid)
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
  };
  // A short-lived shell can leave background children holding the output pipes.
  if (mac) child.once('exit', killGroup);
  const kill = (reason: string) => {
    failure ??= reason;
    killGroup();
  };
  let suspended = false, interrupted = false;
  const stop = (shutdown = false) => {
    // The first termination request owns the outcome, including across repeated shutdown signals.
    if (failure || suspended) return;
    if (shutdown && resumable) {
      suspended = true;
      killGroup();
      return;
    }
    interrupted = shutdown;
    cancelled = !shutdown;
    kill(shutdown ? restartReason : '手动停止');
  };
  const cancel = () => stop(signal?.reason === restartReason);
  const processKey = stage ? runId + ':' + stage : runId;
  active.set(processKey, stop);
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => kill('执行超时'), (config.timeout ?? 300) * 1000);
  const credential = connection?.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const log = captureProgramLog(runId, stage, owner.user_id, credential, previous);
  child.stdout.on('data', log.stdout);
  child.stderr.on('data', log.stderr);
  try {
    const code = await new Promise<number | null>((done) => {
      child.once('error', () => {
        failure = `无法启动程序，请检查 ${sandbox.executable}`;
      });
      child.once('close', done);
    });
    // The child has exited. Do not target its process group during async archiving.
    clearTimeout(timer);
    active.delete(processKey);
    signal?.removeEventListener('abort', cancel);
    const captured = await log.finish();
    if (code !== 0) failure ??= code === null ? '进程异常中止' : '程序退出码 ' + code;
    const { structuredSummary, ...report } = captured.stdout_truncated
      ? { summary: '标准输出超过 64 KiB，详见执行日志', content: [], level: 'info', files: [], structuredSummary: undefined }
      : parseOutput(captured.stdout, root, cwd, credential);
    const result = failure
      ? { ...report, summary: interrupted || cancelled ? failure : structuredSummary || failure, level: 'error', trigger_agent: false }
      : report;
    return {
      ...result,
      ...captured,
      exit_code: code,
      duration_ms: Date.now() - start,
      failure,
      cancelled,
      suspended: suspended || undefined,
      interrupted: interrupted || undefined,
    };
  } finally {
    cleanup();
  }
}

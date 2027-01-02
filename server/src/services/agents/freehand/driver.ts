import { connectFreehand } from './host.js';
import { readCallTrace } from './call-trace.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { sessionExecutable } from '../management-store.js';
import { pythonEnvironment } from '../management-cli.js';
import { getDb } from '../../../db/index.js';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as platformConfig } from '../../../config.js';
import { projectWorktrees } from './worktrees.js';
import { agentDocsMcpConnection } from '../../agent-docs-mcp.js';
import { redactText } from '../../conversation-activity.js';
import { personalChannelIds } from '../../platform-ai/channels.js';
import type { DirectBrowserInput } from '../types.js';
import { canUsePrivateKnowledgeTab, claimPrivateKnowledgeTab } from '../../shared-knowledge.js';
import { privateResourcePath } from '../../shared-resources/path-guard.js';
import { superAgentWorkspaceRoot, tabArtifactDirectory, tabFileDirectory, tabStorageRoot } from '../../tab-storage.js';
import { dispatchAgentRequest } from '../model-gateway.js';
import { AgentSubmissionError } from '../submission.js';
import type { RpcCodec } from '../stdio/rpc.js';
import { acp } from '../stdio/acp.js';
import { decision, type Driver, type ExecutionMode, type Setup } from '../stdio/protocol.js';

const version = '0.2.1';
const defaultRoot = () =>
  process.env.AGENTMANAGER_FREEHAND_HOME || join(homedir(), `.local/share/octoally/freehand-${version}`);
const { command, executable } = sessionExecutable('freehand', () => join(defaultRoot(), 'bin/freehand'));
const root = () => dirname(dirname(command()));
const resolveRuntimeRoot = () => existsSync(root()) ? realpathSync(root()) : root();
const script = fileURLToPath(new URL('../../../data/freehand_acp.py', import.meta.url));
const origin = 'http://127.0.0.1:8123';

// macOS has no private loopback namespace. Only the per-process Unix sockets
// for the gateway and Freehand's own ACP broker are reachable.
const macProfile = `
(version 1)
(deny default)
(import "system.sb")
(allow process-exec process-fork sysctl-read file-read-metadata)
(allow signal (target self) (target children))
(allow file-read* file-map-executable
  (subpath "/System") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/share")
  (literal "/opt/homebrew/etc/gitconfig") (literal "/usr/local/etc/gitconfig") (literal "/private/etc/gitconfig")
  (literal "/private/etc/paths") (subpath "/private/etc/paths.d")
  (literal "/private/etc/profile") (literal "/private/etc/bashrc")
  (subpath "/bin") (subpath "/Library/Developer") (subpath "/Applications/Xcode.app")
  (subpath "/opt/homebrew/Cellar") (subpath "/usr/local/Cellar")
  (literal (param "PYTHON")) (subpath (param "PYLIB")) (subpath (param "VENV"))
  (subpath (param "BRIDGE")) (literal (param "CONFIG")) (subpath (param "ATTACHMENTS")))
(allow file-read* file-write* file-map-executable
  (subpath (param "PROJECT")) (subpath (param "ARTIFACTS"))
  (subpath (param "SESSIONS")) (subpath (param "TRACE")) (subpath (param "SNAPSHOTS")) (subpath (param "TEMP")))
(allow file-read* file-write* (literal "/dev/null"))
(allow network-bind network-inbound (local unix-socket (subpath (param "TEMP"))))
(allow network-outbound (remote unix-socket (literal (param "SOCKET")))
  (remote unix-socket (subpath (param "TEMP"))))
(allow mach-lookup (global-name "com.apple.system.logger")
  (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.bsd.dirhelper"))`;

async function approve({ events, active, executionMode }: Setup, req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 128 * 1024) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  const { command } = JSON.parse(Buffer.concat(chunks).toString());
  if (!active()) return res.writeHead(410).end();
  if (typeof command !== 'string' || !command || command.length > 32000)
    return res.writeHead(400).end();
  const id = randomUUID();
  const timer = setTimeout(() => {
    res.writeHead(408).end();
    events.cancelQuestion(id);
  }, 110000).unref();
  res.once('close', () => {
    clearTimeout(timer);
    if (!res.writableFinished) events.cancelQuestion(id);
  });
  const detail = process.platform === 'darwin' && /Desktop|桌面/i.test(command)
    ? macAccess(executionMode ?? 'sandbox') + '\n\n' + redactText(command)
    : redactText(command);
  events.ask(id, {
    requestId: id,
    card: { kind: 'command', title: '请求执行命令（110 秒内有效）', detail },
    answer: (value) => ({ decision: decision(value) }),
    reply: (result) => {
      if (res.writableEnded || res.destroyed) throw Error('命令审批已结束');
      clearTimeout(timer);
      if (!active()) return void res.writeHead(410).end();
      res.writeHead(result.decision === 'accept' ? 204 : result.decision === 'cancel' ? 409 : 403).end();
    },
  });
}

// The isolated process can reach only its own model and the authenticated
// tab MCP endpoint. Neither the account key nor the tab token enters its namespace.
async function route(setup: Setup, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return res.writeHead(403).end();
  if (!setup.active()) return res.writeHead(req.url === '/approve' ? 410 : 403).end();
  const { gateway, context } = setup;
  const protocol = gateway.messages ? 'messages' : gateway.chat ? 'chat/completions' : 'responses';
  if (!gateway.direct && req.url?.split('?')[0] === '/v1/' + protocol) {
    req.headers = { ...gateway.headers };
    return dispatchAgentRequest(gateway.token, protocol, req, res);
  }
  if (req.url === '/approve') return approve(setup, req, res);
  const mcp = agentDocsMcpConnection(context.platformToolEnvironment);
  if (req.url !== '/mcp' || !mcp) return res.writeHead(403).end();
  const upstream = request(
    mcp.url,
    {
      method: 'POST',
      headers: {
        ...mcp.headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      timeout: 120000,
    },
    (response) => {
      res.writeHead(response.statusCode ?? 502, {
        'content-type': response.headers['content-type'] || 'application/json',
      });
      response.on('error', () => res.destroy()).pipe(res);
    },
  );
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => res.destroy());
  res.on('close', () => upstream.destroy());
  req.on('error', () => upstream.destroy()).pipe(upstream);
}

// Resolve the current binding again on each submit, including a warm process
// or a steering request. A conversation owned by an admin alone is insufficient.
function privateWorkspace(context: Setup['context'], actor: string) {
  const {session, projectPath} = context;
  const id = session.id;
  if (!id || session.project_id || session.created_by_user_id !== actor ||
      session.private_knowledge_state === 'isolated' || projectPath !== join(superAgentWorkspaceRoot(), id)) return;
  try {
    const db = getDb();
    const owner = db.prepare(`
      SELECT c.id, c.channel_id FROM sessions s JOIN users u ON u.id=s.created_by_user_id
      JOIN platform_ai_conversations c ON c.session_id=s.id AND c.user_id=u.id
      WHERE s.id=? AND u.id=? AND u.role='admin' AND u.disabled=0
        AND s.project_id IS NULL AND s.parent_session_id IS NULL
    `).get(id, actor) as {id:string; channel_id:string|null} | undefined;
    if (!owner || !canUsePrivateKnowledgeTab(id, actor) || realpathSync(projectPath) !== projectPath) return;
    if (owner.channel_id === null) {
      if (!db.prepare(`
        SELECT 1 FROM platform_ai_conversations c JOIN platform_ai_channel_tabs t ON t.conversation_id=c.id
        WHERE c.id=? AND t.user_id=c.user_id AND t.channel_id IS NULL AND c.external_chat_id='manager:'||c.id
      `).get(owner.id)) return;
      return {id, binding: null};
    }
    if (!personalChannelIds(actor, owner.channel_id).includes(owner.channel_id)) return;
    const binding = db.prepare(`
      SELECT b.id, json_extract(ch.config,'$.app_id') AS app FROM platform_ai_conversations c
      JOIN platform_ai_channels ch ON ch.id=c.channel_id
      JOIN platform_ai_bindings b ON b.channel_id=ch.id AND b.user_id=c.user_id AND b.external_user_id=c.external_user_id
      WHERE c.id=? AND ch.kind='qq' AND ch.enabled=1 AND ch.owner_id=c.user_id
        AND trim(c.external_user_id)<>'' AND c.external_chat_id=c.external_user_id
        AND json_extract(c.reply_context,'$.kind')='c2c'
    `).get(owner.id) as {id:string; app:string} | undefined;
    if (binding?.id.trim() && binding.app?.trim()) return {id, binding};
  } catch {
    // A missing workspace or malformed channel record must not confer privileges.
  }
}

// Existing explicit desktop restrictions remain upper bounds. A stale or
// malformed restriction must never fall through to full host access.
export function workspaceMode(context: Setup['context'], actor: string, directBrowser?: DirectBrowserInput,
  desktop = process.platform === 'darwin' ? join(userInfo().homedir, 'Desktop') : undefined): ExecutionMode {
  if (directBrowser?.userId !== actor) return 'sandbox';
  const workspace = privateWorkspace(context, actor);
  if (!workspace) return 'sandbox';
  const {id, binding} = workspace;
  const raw = process.env.AGENTMANAGER_FREEHAND_DESKTOP_READ;
  try {
    if (raw && raw.length > 16384) return 'sandbox';
    const grants = raw ? JSON.parse(raw) : {};
    if (!grants || typeof grants !== 'object' || Array.isArray(grants)) return 'sandbox';
    if (!Object.hasOwn(grants, id)) return claimPrivateKnowledgeTab(id, actor) ? 'host' : 'sandbox';
    if (!desktop) return 'sandbox';
    const grant = grants[id];
    if (binding && (grant?.binding_id !== binding.id || grant?.app_id !== binding.app)) return 'sandbox';
    const name = binding ? grant.directory : grant;
    if (typeof name !== 'string' || !name.trim() || name.startsWith('.') || /[\/\\\x00-\x1f]/.test(name)) return 'sandbox';
    const path = join(desktop, name);
    const root = realpathSync(path);
    const info = lstatSync(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || root.normalize() !== path.normalize() ||
        privateResourcePath(root, true)) return 'sandbox';
    for (const excluded of [realpathSync(dirname(platformConfig.dbPath)), resolveRuntimeRoot()]) {
      if (root === excluded || excluded.startsWith(root + '/') || root.startsWith(excluded + '/')) return 'sandbox';
    }
    // Keep future readers of this transcript subject to the private-tab gate.
    return claimPrivateKnowledgeTab(id, actor) ? `sandbox-read:${root}` : 'sandbox';
  } catch {
    return 'sandbox';
  }
}

function macAccess(mode: ExecutionMode) {
  const privacy = '已授权目录仍报 EPERM 时，核对系统设置 → 隐私与安全性 → 文件与文件夹中服务责任主体的桌面文件夹权限，不能仅凭 EPERM 断定系统拒绝。';
  if (mode === 'host') return '宿主机执行，HOME 是服务账号的主目录。' + privacy;
  const sandbox = '沙箱使用临时 HOME，命令审批不扩大目录权限。';
  if (mode.startsWith('sandbox-read:'))
    return sandbox + '桌面仅额外授权只读目录 ' + JSON.stringify('$HOME/Desktop/' + basename(mode)) + '。' + privacy;
  return sandbox + '请从工作目录访问已授权项目。管理员本人可在网页中直接使用自有项目、私人网页会话或独享 QQ 私聊。';
}

const steerMethod = '_octoally/steer';

// Each ACP connection has one long-lived prompt. Bind the private request to its
// actual wire ID and confirm synchronously, before the next stdout frame.
export function freehandCodec(macMode?: ExecutionMode): RpcCodec {
  let access = macMode && macAccess(macMode);
  let prompt: { sessionId: string; promptId: number } | undefined;
  let steering: number | undefined;
  return {
    encode(frame) {
      if (frame.method === 'session/prompt') {
        prompt = { sessionId: frame.params.sessionId, promptId: frame.id };
        const blocks = frame.params.prompt;
        if (access && blocks?.[0]?.type === 'text') {
          const first = { ...blocks[0], text: access + '\n\n' + blocks[0].text };
          access = undefined;
          return { jsonrpc: '2.0', ...frame, params: { ...frame.params, prompt: [first, ...blocks.slice(1)] } };
        }
      }
      if (frame.method === steerMethod) {
        if (!prompt) throw new AgentSubmissionError('Freehand 本轮已结束，消息尚未提交', 'rejected');
        steering = frame.id;
        return { jsonrpc: '2.0', ...frame, params: { ...frame.params, ...prompt } };
      }
      return { jsonrpc: '2.0', ...frame };
    },
    decode(frame) {
      if (frame.jsonrpc !== '2.0') throw Error('无效的 Freehand ACP 消息');
      if (frame.method !== undefined) return frame;
      if (prompt && frame.id === prompt.promptId) {
        prompt = undefined;
        steering = undefined;
      }
      const accepted = steering !== undefined && frame.id === steering &&
        !frame.error && frame.result?.disposition === 'queued';
      if (frame.id === steering) steering = undefined;
      return { ...frame, accepted };
    },
  };
}

export function managedRuntime(platform:NodeJS.Platform,host:boolean,exists=existsSync) {
  const mac = platform === 'darwin';
  const sandbox = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap';
  if (!mac && platform !== 'linux') throw Error('平台托管的 Freehand 仅支持 macOS 和 Linux');
  if (!host && !exists(sandbox))
    throw Error(mac ? 'macOS 沙箱缺少 /usr/bin/sandbox-exec' : 'Linux 沙箱缺少 /usr/bin/bwrap，请安装 bubblewrap');
  if (!exists(command()) || !exists(join(root(), 'bin/python3')))
    throw Error('Freehand 需要独立的 freehand-ai 0.2.1 Python 环境');
  return {mac,sandbox};
}

export const freehand: Driver = {
  callTrace: readCallTrace,
  nativeMessages: true,
  proxyReason: 'unverified-runtime',
  directClient: mode => mode === 'host' && root() === defaultRoot(),
  command,
  executable: {
    ...executable,
    hint: '填写独立 Python 环境中 bin/freehand 的绝对路径。',
    validate: async path => path.endsWith('/bin/freehand') && pythonEnvironment(dirname(dirname(path))),
  },
  installation: { registry: 'pypi', packageName: 'freehand-ai', version, environment: defaultRoot },
  browserInput(context) {
    const actor = context.actorUserId;
    if (actor && (context.session.project_id || privateWorkspace(context, actor))) return {userId:actor};
  },
  supportsProjectAutomation: true,
  usesContextWindow: true,
  executionMode(context, actor, input) {
    const { session, projectPath } = context;
    if (!actor || input?.userId !== actor || session.private_knowledge_state === 'isolated' ||
        actor !== session.created_by_user_id || !projectPath) return 'sandbox';
    if ('projectId' in input && (!session.project_id || input.projectId !== session.project_id)) return 'sandbox';
    if (!session.project_id) return workspaceMode(context, actor, input);
    const owner = getDb().prepare(`
      SELECT 1 FROM projects p JOIN users u ON u.id=p.owner_id
      WHERE p.id=? AND p.path=? AND p.owner_id=? AND u.role='admin' AND u.disabled=0
    `).get(session.project_id, projectPath, actor);
    return owner ? 'host' : 'sandbox';
  },
  mcpOnlySkills: 'Use the agent_manager MCP server via freehand mcp.',
  supportsQuestions: false,
  supportsAttachments: true,
  ...acp({ load: true, name: 'freehand', cwd: realpathSync, mcpUrl: origin + '/mcp' }),
  async steer(rpc, text, images, accept) {
    if (images.length && !freehand.canSendImages?.(rpc))
      throw new AgentSubmissionError('当前 Freehand 未启用图片输入', 'rejected');
    const result = await rpc.call(steerMethod, { prompt: [{ type: 'text', text }, ...images] }, 10000, accept);
    if (result.disposition === 'rejected')
      throw new AgentSubmissionError('Freehand 未接受本轮追问，消息尚未提交', 'rejected');
    if (result.disposition !== 'queued')
      throw new AgentSubmissionError('未确认 Freehand 是否接受本轮追问', 'unknown');
  },
  async program(setup) {
    const { context, gateway, remote } = setup;
    const home = realpathSync(setup.home);
    const host = setup.executionMode === 'host';
    const {mac,sandbox}=managedRuntime(process.platform,host);
    const project = realpathSync(context.projectPath!);
    const venv = realpathSync(root());
    if (
      project === '/' ||
      project === '/tmp' ||
      (mac && (project === '/private' || project === '/private/tmp')) ||
      /^\/(?:usr|proc|dev(?!\/shm\/)|run|profile)(?:\/|$)/.test(project) ||
      [home, venv].some(
        (path) => path === project || path.startsWith(project + '/') || project.startsWith(path + '/'),
      )
    )
      throw Error('工作目录不能包含平台数据或 Freehand 运行环境');
    const sessions = join(home, 'sessions');
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    const tab = context.session.id!;
    const artifacts = tabArtifactDirectory(tab, true);
    // The sandbox may start before the first upload. Mount the directory for later turns.
    const attachments = tabFileDirectory(tab, 'attachments', true);
    const desktop = mac && setup.executionMode?.startsWith('sandbox-read:')
      ? setup.executionMode.slice('sandbox-read:'.length) : undefined;
    const trees = host ? [] : projectWorktrees(project, [
      home, venv, realpathSync(dirname(platformConfig.dbPath)), tabStorageRoot(), ...(desktop ? [desktop] : []),
    ]);
    const dir = realpathSync(mkdtempSync('/tmp/octo-fh-'));
    const server = createServer((req, res) => {
      void route(setup, req, res).catch(() => res.destroy());
    });
    server.maxConnections = 16;
    server.requestTimeout = 30000;
    const dispose = async () => {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    };
    try {
      const config = join(mac || host ? home : dir, 'config.json');
      const hook = mac || host
        ? '"$AGENT_PYTHON" -I -B "$AGENT_BRIDGE/agent.py" approve'
        : '/usr/bin/python3 -I /run/agent.py approve';
      writeFileSync(
        config,
        JSON.stringify({
          hooks: { pre_bash: [{ command: hook, timeout_s: 120 }] },
          session_titles: 'off',
          projects: { [project]: 'trusted' },
        }),
        { mode: 0o600 },
      );
      server.listen(join(dir, 'api.sock'));
      await once(server, 'listening');
      const python = join(venv, 'bin/python3');
      const options = {
        api_base: gateway.direct ? (gateway.messages ? gateway.url.replace(/\/v1$/, '') : gateway.url)
          : gateway.messages ? origin : origin + '/v1',
        model: gateway.model,
        context_window: setup.contextWindow ?? null,
        auth: gateway.messages ? 'api_key' : 'none',
        api_key_env: gateway.messages ? 'FREEHAND_LOCAL_KEY' : null,
        provider: gateway.messages ? 'anthropic' : gateway.chat ? 'openai-chat' : 'openai-responses',
        request_max_retries: 0,
        stream_max_retries: 0,
        retry_budget_s: 0,
        next_question: false,
        request_user_input: false,
      };
      const launch = [remote ?? '', JSON.stringify(options)];
      const env = {
        HOME: '/tmp',
        FREEHAND_HOME: '/profile',
        PATH: join(venv, 'bin') + ':/usr/local/bin:/usr/bin:/bin',
        SHELL: '/bin/bash',
        LANG: 'C.UTF-8',
        USER: 'agent',
        LOGNAME: 'agent',
      };
      if (host) {
        // Reuse the private socket transport. Never expose the model or MCP
        // proxy on host TCP, or pass through the server's environment.
        const entry = join(dir, 'agent.py');
        copyFileSync(script, entry);
        const user = userInfo();
        const env = {
          HOME: user.homedir, USER: user.username, LOGNAME: user.username,
          SHELL: '/bin/bash', LANG: setup.env.LANG || 'C.UTF-8',
          PATH: join(venv, 'bin') + ':' + setup.env.PATH, AGENT_PYTHON: python,
        };
        const {created_by_user_id: owner, project_id: projectId, agent_environment_id: binding} = context.session;
        // Private workspaces and custom interpreters retain a dedicated process.
        // executionMode already verified the submitting actor. The original
        // context may have been created without an actor by a standby launch.
        const share = root() === defaultRoot() && owner && projectId && binding;
        const scope = share && JSON.stringify([
          owner, projectId, project, binding, python, env, options, !!gateway.direct, statSync(script).mtimeMs,
        ]);
        return {
          connect: scope ? () => connectFreehand(
            { scope, python, entry: script, project, env }, { home, dir, remote, options, direct: !!gateway.direct }, gateway.direct,
          ) : undefined,
          control: gateway.direct, command: python, args: ['-I', '-B', entry, ...launch], codec: freehandCodec(mac ? 'host' : undefined), dispose,
          env: {
            ...(gateway.direct && { OCTO_MODEL_FD: '3' }),
            ...env, FREEHAND_HOME: home, TMPDIR: dir, AGENT_BRIDGE: dir,
          },
        };
      }
      if (mac) {
        const temp = join(dir, 'tmp');
        mkdirSync(temp, { mode: 0o700 });
        // Login Bash runs macOS path_helper, which puts Xcode shims before
        // the isolated interpreter and the actual Git executable.
        const path = [
          join(venv, 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/Library/Developer/CommandLineTools/usr/bin',
          '/Applications/Xcode.app/Contents/Developer/usr/bin',
          '/usr/bin',
          '/bin',
        ].join(':');
        writeFileSync(join(dir, 'bash-env'), 'export PATH="$AGENT_PATH"\n');
        const entry = join(dir, 'agent.py');
        copyFileSync(script, entry);
        const interpreter = realpathSync(python);
        const paths = {
          PYTHON: interpreter,
          PYLIB: join(dirname(dirname(interpreter)), 'lib'),
          VENV: venv,
          PROJECT: project,
          CONFIG: config,
          BRIDGE: dir,
          SOCKET: join(dir, 'api.sock'),
          TEMP: temp,
          SESSIONS: sessions,
          TRACE: join(home, 'trace'),
          SNAPSHOTS: join(home, 'snapshots'),
          ARTIFACTS: artifacts || temp,
          ATTACHMENTS: attachments,
        };
        // Only generated parameter names enter the policy, never untrusted path text.
        const grants = trees.map((_, i) => `(subpath (param "WORKTREE_${i}"))`).join(' ');
        let profile = macProfile + (grants ? `\n(allow file-read* file-write* file-map-executable ${grants})` : '');
        const parameters = Object.entries(paths).flatMap(([key, value]) => ['-D', `${key}=${value}`]);
        const mode = setup.executionMode ?? 'sandbox';
        if (desktop) {
          mkdirSync(join(temp, 'Desktop'), { mode: 0o700 });
          symlinkSync(desktop, join(temp, 'Desktop', basename(desktop)));
          parameters.push('-D', 'DESKTOP_READ=' + desktop);
          profile += '\n(allow file-read* (subpath (param "DESKTOP_READ")))';
        }
        trees.forEach((tree, i) => parameters.push('-D', `WORKTREE_${i}=${tree}`));
        return {
          codec: freehandCodec(mode),
          command: sandbox,
          args: [...parameters, '-p', profile, python, '-I', '-B', entry, ...launch],
          dispose,
          env: {
            ...env,
            HOME: temp,
            TMPDIR: temp,
            FREEHAND_HOME: home,
            AGENT_PYTHON: python,
            AGENT_BRIDGE: dir,
            PATH: path,
            BASH_ENV: join(dir, 'bash-env'),
            AGENT_PATH: path,
            LANG: 'en_US.UTF-8',
            NO_PROXY: '*',
          },
        };
      }
      const args = [
        '--die-with-parent',
        '--new-session',
        '--unshare-all',
        '--cap-drop',
        'ALL',
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/bin',
        '/bin',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--ro-bind',
        venv,
        venv,
        '--ro-bind',
        script,
        '/run/agent.py',
        '--ro-bind',
        dir,
        '/run/octo',
        '--dir',
        '/profile',
        '--ro-bind',
        join(dir, 'config.json'),
        '/profile/config.json',
        '--bind',
        sessions,
        '/profile/sessions',
        '--bind',
        project,
        project,
        ...trees.flatMap(tree => ['--bind', tree, tree]),
        ...(artifacts ? ['--bind', artifacts, artifacts] : []),
        ...(existsSync(attachments) && realpathSync(attachments) === attachments
          ? ['--ro-bind', attachments, attachments]
          : []),
        '--chdir',
        project,
        '--',
        python,
        '-I',
        '-B',
        '/run/agent.py',
        ...launch,
      ];
      return { command: sandbox, args, dispose, env, codec: freehandCodec() };
    } catch (error) {
      await dispose();
      throw error;
    }
  },
};

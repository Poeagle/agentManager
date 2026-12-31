import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { getDb } from '../../../db/index.js';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as platformConfig } from '../../../config.js';
import { projectWorktrees } from './worktrees.js';
import { agentDocsMcpConnection } from '../../agent-docs-mcp.js';
import { redactText } from '../../conversation-activity.js';
import { tabArtifactDirectory, tabFileDirectory, tabStorageRoot } from '../../tab-storage.js';
import { dispatchAgentRequest } from '../model-gateway.js';
import { AgentSubmissionError } from '../submission.js';
import type { RpcCodec } from '../stdio/rpc.js';
import { acp } from '../stdio/acp.js';
import { decision, type Driver, type Setup } from '../stdio/protocol.js';

const root = () =>
  process.env.AGENTMANAGER_FREEHAND_HOME || join(homedir(), '.local/share/octoally/freehand-0.2.1');
const command = () => join(root(), 'bin/freehand');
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

async function approve({ events, active }: Setup, req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 128 * 1024) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  const { command } = JSON.parse(Buffer.concat(chunks).toString());
  if (!active() || typeof command !== 'string' || !command || command.length > 32000)
    return res.writeHead(403).end();
  const id = randomUUID();
  const timer = setTimeout(() => res.writeHead(403).end(), 110000).unref();
  res.once('close', () => {
    clearTimeout(timer);
    if (!res.writableFinished || res.statusCode === 403) events.cancelQuestion(id);
  });
  events.ask(id, {
    requestId: id,
    card: { kind: 'command', title: '请求执行命令', detail: redactText(command) },
    answer: (value) => ({ approved: decision(value) === 'accept' }),
    reply: (result) => {
      res.writeHead(result.approved ? 204 : 403).end();
    },
  });
}

// The isolated process can reach only its own model and the authenticated
// tab MCP endpoint. Neither the account key nor the tab token enters its namespace.
async function route(setup: Setup, req: IncomingMessage, res: ServerResponse) {
  if (!setup.active() || req.method !== 'POST') return res.writeHead(403).end();
  const { gateway, context } = setup;
  const protocol = gateway.chat ? 'chat/completions' : 'responses';
  if (req.url === '/v1/' + protocol) {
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

const steerMethod = '_octoally/steer';

// ACP has one long-lived prompt per process. Bind the private request to its
// actual wire ID and confirm synchronously, before the next stdout frame.
export function freehandCodec(): RpcCodec {
  let prompt: { sessionId: string; promptId: number } | undefined;
  let steering: number | undefined;
  return {
    encode(frame) {
      if (frame.method === 'session/prompt')
        prompt = { sessionId: frame.params.sessionId, promptId: frame.id };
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

export const freehand: Driver = {
  command,
  executionMode({ session, projectPath }, actor) {
    if (!actor || session.private_knowledge_state === 'isolated' || actor !== session.created_by_user_id || !session.project_id || !projectPath)
      return 'sandbox';
    const owner = getDb().prepare(`
      SELECT 1 FROM projects p JOIN users u ON u.id=p.owner_id
      WHERE p.id=? AND p.path=? AND p.owner_id=? AND u.role='admin'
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
    const mac = process.platform === 'darwin';
    const sandbox = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap';
    if ((!mac && process.platform !== 'linux') || (!host && !existsSync(sandbox)))
      throw Error('Freehand 需要 macOS sandbox-exec 或 Linux bubblewrap');
    if (!existsSync(command()) || !existsSync(join(root(), 'bin/python3')))
      throw Error('Freehand 需要独立的 freehand-ai 0.2.1 Python 环境');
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
    const trees = host ? [] : projectWorktrees(project, [
      home, venv, realpathSync(dirname(platformConfig.dbPath)), tabStorageRoot(),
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
      const launch = [
        remote ?? '',
        JSON.stringify({
          api_base: origin + '/v1',
          model: gateway.model,
          auth: 'none',
          provider: gateway.chat ? 'openai-chat' : 'openai-responses',
          request_max_retries: 0,
          stream_max_retries: 0,
          retry_budget_s: 0,
          next_question: false,
          request_user_input: false,
        }),
      ];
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
        return {
          command: python, args: ['-I', '-B', entry, ...launch], codec: freehandCodec(), dispose,
          env: {
            HOME: user.homedir, USER: user.username, LOGNAME: user.username,
            SHELL: '/bin/bash', LANG: setup.env.LANG || 'C.UTF-8',
            PATH: join(venv, 'bin') + ':' + setup.env.PATH,
            FREEHAND_HOME: home, TMPDIR: dir, AGENT_PYTHON: python, AGENT_BRIDGE: dir,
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
        const profile = macProfile + (grants ? `\n(allow file-read* file-write* file-map-executable ${grants})` : '');
        const parameters = Object.entries(paths).flatMap(([key, value]) => ['-D', `${key}=${value}`]);
        trees.forEach((tree, i) => parameters.push('-D', `WORKTREE_${i}=${tree}`));
        return {
          codec: freehandCodec(),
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

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { antigravityAdapter } from './adapter.js';
import { antigravityCommand } from './protocol.js';
import type { AgentManagementState } from '../types.js';

const execFileAsync = promisify(execFile);

function state(installation: AgentManagementState['installation'], detail: string): AgentManagementState {
  const ready = installation.status === 'ready';
  return {
    agent: antigravityAdapter.descriptor,
    installation,
    authentication: {
      status: 'unknown',
      method: 'Google 账号或 GEMINI_API_KEY',
      detail,
    },
    defaults: [],
    providers: [],
    configFiles: [],
    diagnostics: ready ? [] : [{
      id: 'antigravity-cli',
      status: installation.status,
      label: 'Antigravity CLI',
      detail: installation.requirement || detail,
    }],
    actions: [],
    providerManagement: { create: false, update: false, delete: false, actions: [], fields: [] },
    applySemantics: {
      settings: 'immediate',
      providers: 'new_session',
      detail: '模型与思考档位在当前 ACP 会话中立即生效。执行模式保持 CLI 当前值，默认是询问。',
    },
    checkedAt: new Date().toISOString(),
  };
}

export async function inspectAntigravity(): Promise<AgentManagementState> {
  const launch = antigravityCommand();
  const production = launch.args[0] === 'acp';
  const command = launch.command;
  if (!production) {
    return state({
      status: 'unknown',
      executable: command,
      version: null,
      latestVersion: null,
      updateAvailable: false,
      installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      updateCommand: command,
      requirement: '当前进程使用了替换后的 ACP 命令。',
    }, '登录状态由替换后的 ACP 进程报告。');
  }
  try {
    const result = await execFileAsync(command, ['--version'], { timeout: 2000, maxBuffer: 16_384 });
    const version = `${result.stdout || result.stderr}`.trim().split('\n')[0]?.slice(0, 120) || null;
    return state({
      status: 'ready',
      executable: command,
      version,
      latestVersion: null,
      updateAvailable: false,
      installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      updateCommand: `${command} --version`,
    }, '会话启动时才会检查登录。未登录会直接提示，不会停在扫码界面。');
  } catch {
    return state({
      status: 'unavailable',
      executable: null,
      version: null,
      latestVersion: null,
      updateAvailable: false,
      installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      updateCommand: `${command} --version`,
      requirement: '找不到 agy。安装后确认 agy acp --help 可用。',
    }, '安装并登录后才能开始会话。');
  }
}

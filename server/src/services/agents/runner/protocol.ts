import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type WebSocket from 'ws';
import { config } from '../../../config.js';
import { deriveAgentSecret } from '../management-store.js';
import type { AgentStreamFrame } from '../events.js';
import type { AgentAdapter, AgentContext } from '../types.js';

// Never export arbitrary adapter methods, provider configuration or native
// driver objects. Both ends have the same installation and database identity.
type PortMethod = {
  [P in keyof AgentAdapter]-?: `${P}.${keyof NonNullable<AgentAdapter[P]> & string}`;
}[keyof AgentAdapter];
export const methods = [
  'runtime.read',
  'controls.read',
  'controls.apply',
  'telemetry.read',
  'telemetry.contextBreakdown',
  'input.submit',
  'input.cancelQueued',
  'input.hasQueuedFollowUp',
  'launch.prepare',
  'launch.warmTransfer',
  'launch.notifyPlatformKnowledge',
  'launch.invalidatePlatformKnowledge',
  'lifecycle.release',
  'lifecycle.stopTurn',
  'lifecycle.interrupt',
  'lifecycle.compact',
  'lifecycle.prepareFresh',
  'lifecycle.prepareFreshInEnvironment',
  'lifecycle.discardFresh',
  'lifecycle.detachIdleForReplacement',
  'lifecycle.warmFresh',
  'identity.purgeHistory',
  'nativeChildren.list',
] as const satisfies readonly PortMethod[];
export type Method = (typeof methods)[number];
export type Operation =
  | Method
  | 'observe'
  | 'respond'
  | 'unsubscribe'
  | 'runtime'
  | 'children'
  | 'warm'
  | 'claim'
  | 'activate'
  | 'release'
  | 'links'
  | 'environmentChanged'
  | 'catalog'
  | 'warmInput'
  | 'interestResult';
export type Call = { id: number; agent: string; op: Operation; context?: AgentContext; args: unknown[] };
export type RunnerTiming = { message: string; fields: Record<string, unknown> };
export type Reply = {
  checkInterest?: boolean;
  timing?: RunnerTiming;
  inputTiming?: Pick<NonNullable<AgentContext['inputTiming']>, 'toolsMs' | 'providerMs'>;
  id: number;
  value?: unknown;
  frame?: AgentStreamFrame;
  changed?: boolean;
  error?: { message: string; submission?: 'unknown' | 'rejected'; statusCode?: number; queue?: boolean };
};

export function endpoint() {
  const database = realpathSync(config.dbPath);
  const key = deriveAgentSecret('agent-runner-v1:' + database);
  const suffix = deriveAgentSecret('agent-socket:' + database).slice(0, 20);
  if (process.platform === 'win32') return { key, path: '\\\\.\\pipe\\octo-' + suffix };
  const local = join(dirname(database), '.runner-' + suffix);
  const root = Buffer.byteLength(local) < 90 ? local : join('/tmp', 'octo-' + suffix);
  mkdirSync(root, { mode: 0o700, recursive: true });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || stat.mode & 0o077)
    throw Error('Agent 宿主目录权限不安全');
  return { key, path: join(root, 'rpc.sock') };
}

export const limit = 32 * 1024 * 1024;
export function send(socket: WebSocket, data: Call | Reply) {
  if (socket.readyState !== socket.OPEN) return false;
  const body = JSON.stringify(data);
  if (socket.bufferedAmount + Buffer.byteLength(body) > limit) {
    socket.terminate();
    return false;
  }
  socket.send(body);
  return true;
}

import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { AiClientQuotaError, AiClientUnavailableError, runAiClient } from '../../ai-source.js';
import { assertEnvironmentUse } from '../environment-access.js';
import { markCodexAccountExhausted, rankedChannelCodexAccounts } from './account-status.js';
import { localHome } from './account-files.js';
import { accountCommand } from './account-transport.js';
import { environmentConnection, type CodexEnvironment } from './environments.js';

export const channelCodexModel = 'gpt-6-luna';
const authLimit = 128 * 1024;

async function accessCredentials(account: CodexEnvironment, userId: string, timeout: number): Promise<Record<string, unknown>> {
  assertEnvironmentUse('codex', account.id, userId);
  const raw = account.kind === 'account'
    ? await accountCommand(environmentConnection(account), `
import json, pathlib
home = pathlib.Path(${account.connection?.codexHome ? JSON.stringify(account.connection.codexHome) : "pathlib.Path.home() / '.codex'"})
with (home / 'auth.json').open() as auth:
    data = json.loads(auth.read(${authLimit}))
tokens = data.get('tokens') or {}
print(json.dumps({'auth_mode': data.get('auth_mode'), 'tokens': {k: tokens.get(k) for k in ('access_token', 'id_token', 'account_id')}}))
`, timeout)
    : await open(join(localHome(account), 'auth.json'), 'r').then(async file => {
        try {
          const buffer = Buffer.alloc(authLimit);
          const {bytesRead} = await file.read(buffer);
          return buffer.toString('utf8', 0, bytesRead);
        } finally {await file.close();}
      });
  const {auth_mode, tokens} = JSON.parse(raw);
  if ((auth_mode && auth_mode !== 'chatgpt') || typeof tokens?.access_token !== 'string' || !tokens.access_token)
    throw new Error('Codex 账号没有可用的订阅登录');
  assertEnvironmentUse('codex', account.id, userId);
  return {auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: {
    access_token: tokens.access_token, id_token: tokens.id_token || '', account_id: tokens.account_id || null, refresh_token: '',
  }};
}

/** A channel turn uses the ordinary isolated model adapter and authorized
 * subscription accounts. The durable conversation remains in the platform. */
export async function runChannelModel(userId: string, input: Parameters<typeof runAiClient>[1], timeout: number, signal?: AbortSignal, options: {onAccount?: (name: string) => void; background?: boolean} = {}) {
  const accounts = rankedChannelCodexAccounts(userId);
  if (!accounts.length) return null;
  const deadline = Date.now() + timeout;
  const budget = AbortSignal.timeout(timeout);
  const requestSignal = signal ? AbortSignal.any([signal, budget]) : budget;
  const remaining = () => {
    signal?.throwIfAborted();
    const time = deadline - Date.now();
    if (time <= 0 || budget.aborted) throw new AiClientUnavailableError('本机 AI 请求超时');
    return time;
  };
  for (const account of accounts) {
    const credentialTimeout = Math.min(10000, remaining());
    options.onAccount?.(account.name);
    let credentials: Record<string, unknown>;
    try {credentials = await accessCredentials(account, userId, credentialTimeout);}
    catch {remaining(); continue;}
    try {
      const reply = await runAiClient({kind:'codex'}, {...input, model: channelCodexModel}, remaining(), requestSignal, {
        credentials, effort:'max', tier:'priority', background:options.background,
      });
      return { reply, account: account.name };
    } catch (error) {
      if (error instanceof AiClientQuotaError) markCodexAccountExhausted(account);
      else {
        remaining();
        throw error;
      }
    }
  }
  throw new AiClientUnavailableError('没有可用的 Channels Codex 订阅账号');
}

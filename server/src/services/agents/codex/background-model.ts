import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { runAiClient } from '../../ai-source.js';
import { assertEnvironmentUse } from '../environment-access.js';
import { preferredChannelCodexAccount } from './account-status.js';
import { localHome } from './account-files.js';
import { accountCommand } from './account-transport.js';
import { environmentConnection, type CodexEnvironment } from './environments.js';

import type { AgentBackgroundModel } from '../types.js';
import { loadEnvironmentModelCatalog } from './controls.js';
const authLimit = 128 * 1024;

export async function accessCredentials(account: CodexEnvironment, userId: string, timeout: number): Promise<Record<string, unknown>> {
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

// Only an eligible subscription may supply a short-lived, non-refreshable
// login to the existing tool-free sandbox. Never use the server login by default.
export const runAccountModel: AgentBackgroundModel = async (userId,messages,signal) => {
  const account = preferredChannelCodexAccount(userId);
  if (!account) return;
  signal.throwIfAborted();
  const {default_model} = await loadEnvironmentModelCatalog(account.id);
  signal.throwIfAborted();
  const credentials = await accessCredentials(account,userId,10000);
  const model = default_model || undefined;
  const reply = await runAiClient({kind:'codex'}, {messages,model,tool_choice:'none'},90000,signal,
    {credentials,background:true});
  assertEnvironmentUse('codex',account.id,userId);
  if (!reply.content) throw new Error('账号模型未返回结果');
  return {content:reply.content,model};
};

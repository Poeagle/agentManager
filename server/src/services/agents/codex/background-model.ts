import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { AiClientBusyError, AiClientQuotaError, AiClientUnavailableError, runAiClient } from '../../ai-source.js';
import { canUseEnvironment, assertEnvironmentUse } from '../environment-access.js';
import { preferredBackgroundCodexAccount } from './account-status.js';
import { localHome } from './account-files.js';
import { accountCommand } from './account-transport.js';
import { environmentConnection, getCodexEnvironment, type CodexEnvironment } from './environments.js';

import { nativeCodexConnectionConfig, providerApiKey } from './management.js';
import { providerApiUrl } from '../provider-probe.js';
import { chatInput } from '../protocol-bridge.js';
import { chatCompletion } from '../customer-chat.js';
import { AccountModelError } from '../background-model.js';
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

function nativeConnection(userId:string) {
  if (!canUseEnvironment('codex','native',userId) || !getCodexEnvironment('native').enabled) return;
  const connection = nativeCodexConnectionConfig();
  if (connection.apiMode) return connection;
}

export function nativeBackgroundModels(userId:string) {
  return nativeConnection(userId)?.models ?? [];
}

// Explicit choices use the same authorized Responses endpoint as the native engine.
// Never send these requests to the automatic subscription fallback.
const runNativeModel: AgentBackgroundModel = async (userId,messages,signal,model) => {
  const connection = nativeConnection(userId);
  if (!model || !connection?.models.includes(model)) throw Error('所选模型不可用');
  const key = providerApiKey('native') || process.env[connection.envKey];
  if (!key) throw Error('本机模型配置不完整');
  const response = await fetch(providerApiUrl(connection.baseUrl,'responses'), {
    method:'POST', redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(120000)]),
    headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
    body:JSON.stringify({model,input:chatInput(messages,true),store:false,stream:true,max_output_tokens:8000}),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new AccountModelError('账号模型请求失败',response.status);
  }
  const sse = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
  const {choices} = await chatCompletion(response,sse,model,()=>{});
  const {message,finish_reason} = choices[0];
  if (finish_reason !== 'stop' || !message.content || message.refusal || message.content.length > 16000)
    throw Error('账号模型未返回完整正文');
  if (!nativeBackgroundModels(userId).includes(model)) throw Error('所选模型不可用');
  return {model,content:message.content};
};

// Only an eligible subscription may supply a short-lived, non-refreshable
// login to the existing tool-free sandbox. Never use the server login by default.
export const runAccountModel: AgentBackgroundModel = async (userId,messages,signal,modelId) => {
  if (modelId) return runNativeModel(userId,messages,signal,modelId);
  const account = preferredBackgroundCodexAccount(userId);
  if (!account) return;
  signal.throwIfAborted();
  const {default_model} = await loadEnvironmentModelCatalog(account.id).catch(()=>{
    throw new AccountModelError('账号模型目录读取失败');
  });
  signal.throwIfAborted();
  const credentials = await accessCredentials(account,userId,10000).catch(error=>{
    if (error?.statusCode===403) throw error;
    throw new AccountModelError('账号模型登录信息不可用');
  });
  const model = default_model || undefined;
  const reply = await runAiClient({kind:'codex'}, {messages,model,tool_choice:'none'},90000,signal,
    {credentials,background:true}).catch(error=>{
      if (error instanceof AiClientBusyError) throw new AccountModelError('账号模型正忙');
      if (error instanceof AiClientUnavailableError && !error.message.includes('超时'))
        throw new AccountModelError('账号模型客户端运行失败，请检查登录、模型权限及客户端版本');
      if (error instanceof AiClientQuotaError) throw new AccountModelError('账号模型额度已用完');
      throw error;
    });
  assertEnvironmentUse('codex',account.id,userId);
  if (!reply.content) throw new Error('账号模型未返回结果');
  return {content:reply.content,model};
};

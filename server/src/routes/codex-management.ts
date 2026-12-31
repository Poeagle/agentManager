import type {FastifyInstance} from 'fastify';
import {getAgent} from '../services/agents/index.js';
import {requirePermission} from '../services/rbac.js';
import {warmAutomaticSwitches} from '../services/agents/automatic-standbys.js';
import {closeAccountTransports} from '../services/agents/codex/account-transport.js';
import {startNativeCodexEngineRecovery} from '../services/agents/codex/native-engine.js';
import { providerModelMetadata as grokModelMetadata } from '../services/agents/provider-pricing.js';
import { grokCliBaseUrl, connectGrokProvider, grokProviderName, nextGrokProviderId, beginGrokLogin, previewGrokModels } from '../services/agents/codex/grok-subscription.js';
import { geminiCodeAssistBase, connectGeminiProvider, geminiProviderName, nextGeminiProviderId, beginGeminiLogin, previewGeminiModels } from '../services/agents/codex/gemini-subscription.js';
import { readAgentManagement } from '../services/agents/management-store.js';
import {config} from '../config.js';

// Keep these hooks in the same Fastify scope as the shared session routes.
export function registerManagedEngines(app:FastifyInstance) {
  app.addHook('onClose',async()=>{await closeAccountTransports();});
  let stopStandbys:(()=>Promise<void>)|undefined;
  let stopNativeEngineRecovery: (() => Promise<void>) | undefined;
  app.addHook('onClose', async () => { await stopNativeEngineRecovery?.(); });
  app.addHook('onListen',async()=>{
    if(!config.manageCodexEngines)return;
    stopStandbys=(await import('../services/agents/codex/standbys.js')).startStandbys(warmAutomaticSwitches);
    stopNativeEngineRecovery = startNativeCodexEngineRecovery({
      onError: err => app.log.warn({err}, '原生 Codex Engine 自动恢复失败，将重试'),
      onRecovered: ({pid}) => app.log.info({pid}, '原生 Codex Engine 已自动恢复'),
    });
    try{
      const {initializeManagedCodexEngines}=await import('../services/agents/codex/management.js');
      let providerFailures = 0;
      await initializeManagedCodexEngines((providerId, message) => {
        providerFailures++;
        app.log.warn({providerId, detail: message}, '独立 Codex Provider Engine 启动失败');
      });
      if (providerFailures) app.log.warn({providerFailures}, '部分 Codex Provider Engine 未就绪，原生 Engine 自动恢复已启用');
      else app.log.info('Codex Engine 启动检查通过，原生 Engine 自动恢复已启用');
    }catch(error){
      app.log.error({err:error},'Codex Engine 初始化失败');
    }
  });
  return async () => {await stopStandbys?.();};
}

// The published subscription-login routes belong only to this adapter.
// The caller installs the agent_api preHandler before registering them.
export function registerSubscriptionRoutes(app:FastifyInstance) {
  app.post<{Params:{agentId:string};Body:{automatic?:boolean}}>('/agent-management/:agentId/grok-subscription/start', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Grok 订阅登录' });
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress ?? '');
    const { authUrl, sessionId, state, automatic } = await beginGrokLogin(req.user!.id, local && req.body?.automatic === true);
    return { authUrl, sessionId, state, automatic };
  });
  app.post<{Params:{agentId:string};Body:{sessionId:string;callback?:string;cancel?:boolean}}>('/agent-management/:agentId/grok-subscription/models', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Grok 订阅登录' });
    if (typeof req.body?.sessionId !== 'string' || (req.body.callback !== undefined && typeof req.body.callback !== 'string')) {
      return reply.code(400).send({error:'登录参数无效'});
    }
    const result = await previewGrokModels({owner:req.user!.id, sessionId:req.body.sessionId, callback:req.body.callback, cancel:req.body.cancel === true});
    if (!result.models) return result;
    const metadata = result.models.map(model => grokModelMetadata(model, grokCliBaseUrl));
    return { ...result, metadata };
  });
  app.post<{Params:{agentId:string};Body:{sessionId?:string;callback?:string;providerId?:string;name?:string;models?:string[];defaultModel?:string}}>('/agent-management/:agentId/grok-subscription/complete', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Grok 订阅登录' });
    const requestedId = req.body?.providerId?.trim() || '';
    const providerId = requestedId || nextGrokProviderId(readAgentManagement('codex').providers.map(item => item.id));
    const management = getAgent('codex').management;
    try {
      const result = await connectGrokProvider({
        owner: req.user!.id,
        models: req.body?.models,
        defaultModel: req.body?.defaultModel,
        sessionId: req.body?.sessionId ?? '',
        callback: req.body?.callback ?? '',
        providerId,
        name: req.body?.name?.trim() || (requestedId ? undefined : grokProviderName(providerId)),
        writer: {
          exists: readAgentManagement('codex').providers.some(item => item.id === providerId),
          persisted: () => readAgentManagement('codex').providers.some(item => item.id === providerId),
          createProvider: input => management.createProvider(input),
          updateProvider: (id, input) => management.updateProvider(id, input),
        },
      });
      const provider = (await management.inspect(false)).providers.find(item => item.id === providerId) ?? null;
      return { ...result, provider };
    } catch (error) {
      return reply.code((error as { statusCode?: number })?.statusCode || 400).send({ error: error instanceof Error ? error.message : 'Grok 订阅登录失败' });
    }
  });
  app.post<{Params:{agentId:string};Body:{automatic?:boolean}}>('/agent-management/:agentId/gemini-subscription/start', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Gemini 订阅登录' });
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress ?? '');
    const { authUrl, sessionId, state, automatic } = await beginGeminiLogin(req.user!.id, local && req.body?.automatic === true);
    return { authUrl, sessionId, state, automatic };
  });
  app.post<{Params:{agentId:string};Body:{sessionId:string;callback?:string;cancel?:boolean}}>('/agent-management/:agentId/gemini-subscription/models', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Gemini 订阅登录' });
    if (typeof req.body?.sessionId !== 'string' || (req.body.callback !== undefined && typeof req.body.callback !== 'string')) {
      return reply.code(400).send({error:'登录参数无效'});
    }
    try {
      const result = await previewGeminiModels({owner:req.user!.id, sessionId:req.body.sessionId, callback:req.body.callback, cancel:req.body.cancel === true});
      if (!result.models) return result;
      const metadata = result.models.map(model => grokModelMetadata(model, geminiCodeAssistBase));
      return { ...result, metadata };
    } catch (error) {
      return reply.code((error as { statusCode?: number })?.statusCode || 400).send({ error: error instanceof Error ? error.message : 'Gemini 订阅登录失败' });
    }
  });
  app.post<{Params:{agentId:string};Body:{sessionId?:string;callback?:string;providerId?:string;name?:string;models?:string[];defaultModel?:string}}>('/agent-management/:agentId/gemini-subscription/complete', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Gemini 订阅登录' });
    const requestedId = req.body?.providerId?.trim() || '';
    const providerId = requestedId || nextGeminiProviderId(readAgentManagement('codex').providers.map(item => item.id));
    const management = getAgent('codex').management;
    try {
      const result = await connectGeminiProvider({
        owner: req.user!.id,
        models: req.body?.models,
        defaultModel: req.body?.defaultModel,
        sessionId: req.body?.sessionId ?? '',
        callback: req.body?.callback ?? '',
        providerId,
        name: req.body?.name?.trim() || (requestedId ? undefined : geminiProviderName(providerId)),
        writer: {
          exists: readAgentManagement('codex').providers.some(item => item.id === providerId),
          persisted: () => readAgentManagement('codex').providers.some(item => item.id === providerId),
          createProvider: input => management.createProvider(input),
          updateProvider: (id, input) => management.updateProvider(id, input),
        },
      });
      const provider = (await management.inspect(false)).providers.find(item => item.id === providerId) ?? null;
      return { ...result, provider };
    } catch (error) {
      return reply.code((error as { statusCode?: number })?.statusCode || 400).send({ error: error instanceof Error ? error.message : 'Gemini 订阅登录失败' });
    }
  });
}

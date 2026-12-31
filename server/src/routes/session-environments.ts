import type {FastifyPluginAsync,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {userCanUseSessionTool} from '../auth.js';
import {sessionEnvironment} from '../services/engine-transfer.js';
import {getDb} from '../db/index.js';
import {getSession} from '../services/session-manager.js';
import {nativeConversationId} from '../services/session-identity.js';
import {agentForSession} from '../services/agents/index.js';
import {uniqueKeyChoices} from '../services/agents/api-keys.js';
import {assertEnvironmentUse} from '../services/agents/environment-access.js';
import {requirePermission} from '../services/rbac.js';

import {environmentId as identifier} from './agent-docs-inputs.js';
const selection=z.object({
  environment_id:identifier,expected_native_id:z.string().min(1).max(2048).optional(),
  model:z.string().max(200).regex(/^[^\x00-\x1f\x7f]*$/).refine(v=>v.trim()===v).optional(),
  effort:z.string().max(30).optional(),provider:z.string().max(160).optional(),service_tier:z.string().max(64).optional(),
});
type Params={id:string;environment?:string};
function owned(req:FastifyRequest<{Params:Params}>,reply:FastifyReply,access?:'read'|'write'){
  const user=req.user!.id,session=getSession(req.params.id);
  const agent=session && agentForSession(session);
  if(!session||!agent||session.created_by_user_id!==user||
    !userCanUseSessionTool(user,session.id,agent.descriptor.id,session.mode==='terminal'?'terminal':'session',access==='write'?'write':'read')){
    reply.code(404).send({error:'Session not found'});return;
  }
  if(access&&!requirePermission(req,reply,'agent_api',access))return;
  const port=sessionEnvironment(session,user);
  if(!port){reply.code(409).send({code:'unsupported',error:'当前引擎不支持此换号方式'});return;}
  const destination=(value:string)=>{
    if(!identifier.safeParse(value).success||port.validId?.(value)===false)
      throw Object.assign(Error('Provider 或模型格式无效'),{statusCode:400});
    const id=agent.environment?.storageId?.(value)??value;
    assertEnvironmentUse(agent.descriptor.id,id,user);
    return id;
  };
  return {user,session,agent,port,destination};
}

export const sessionEnvironmentRoutes:FastifyPluginAsync=async app=>{
  app.setErrorHandler((error,_,reply)=>{
    const failure=error as Error & {statusCode?:number};
    return reply.code(failure.statusCode||409).send({error:failure.message||'环境操作失败'});
  });
  app.get<{Params:Params}>('/sessions/:id/environments',async(req,reply)=>{
    const ctx=owned(req,reply);if(!ctx)return;
    const current=ctx.agent.launch.boundEnvironmentId!(ctx.session);
    const choices=uniqueKeyChoices(ctx.port.list(ctx.user),undefined,current);
    return {current,history_mode:ctx.port.historyMode,preserve_settings:!!ctx.port.preserveSettings,environments:choices.map(({api_key_id:_,...choice})=>choice)};
  });
  app.get<{Params:Params}>('/sessions/:id/environments/:environment/models',async(req,reply)=>{
    const ctx=owned(req,reply,'read');if(!ctx)return;
    reply.header('Cache-Control','private, no-store');
    return ctx.port.models(ctx.destination(req.params.environment!));
  });
  app.post<{Params:Params}>('/sessions/:id/environments/:environment/preflight',async(req,reply)=>{
    const ctx=owned(req,reply,'write');if(!ctx)return;
    const id=ctx.destination(req.params.environment!);
    const input=z.object({model:z.string().max(200).optional()}).safeParse(req.body??{});
    if(!input.success)return reply.code(400).send({error:'模型格式无效'});
    const {model}=input.data;
    const path=ctx.session.project_id?(getDb().prepare('SELECT path FROM projects WHERE id=?').get(ctx.session.project_id) as {path:string}|undefined)?.path:undefined;
    return ctx.port.preflight(id,path,model);
  });
  app.post<{Params:Params}>('/sessions/:id/environment',async(req,reply)=>{
    const ctx=owned(req,reply,'write');if(!ctx)return;
    const input=selection.safeParse(req.body);
    if(!input.success)return reply.code(400).send({error:'Provider 或模型格式无效'});
    const {environment_id,expected_native_id,model,effort,provider,service_tier}=input.data;
    const preserve=ctx.port.preserveSettings&&expected_native_id&&model===undefined&&effort===undefined&&provider===undefined&&service_tier===undefined;
    const preference=model!==undefined&&effort!==undefined?{model,effort,provider,service_tier}:undefined;
    if(!preserve&&!preference)return reply.code(400).send({error:'请选择环境、模型和推理强度'});
    const id=ctx.destination(environment_id);
    if(expected_native_id&&expected_native_id!==nativeConversationId(ctx.session))
      return reply.code(409).send({error:'原生会话已变化，请重新读取'});
    if(!ctx.port.list(ctx.user).some(option=>option.id===id&&option.enabled&&option.can_control))
      return reply.code(403).send({error:'无权控制目标账号或账号已停用'});
    const result=await ctx.port.switch(ctx.session,ctx.user,id,preference,expected_native_id);
    if(!result.ok)return reply.code(result.submission==='unknown'?503:409).send({error:result.error});
    return {...result,session:getSession(ctx.session.id)};
  });
};

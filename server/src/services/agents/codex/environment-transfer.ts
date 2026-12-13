import {tabFileAlias,tabFileDirectory} from '../../tab-storage.js';
import {getDb} from '../../../db/index.js';
import {userCanUseSessionTool,userCanUseToolForProject} from '../../../auth.js';
import {userHasPermission} from '../../rbac.js';
import {assertEnvironmentUse,canControlEnvironment,environmentAccessChanged} from '../environment-access.js';
import {getSession,newSessionConversation} from '../../session-manager.js';
import {nativeConversationId} from '../../session-identity.js';
import {engineForThread,runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
import {engineForEnvironment,getCodexEnvironment,sessionEnvironmentId,environmentConnection} from './environments.js';
import {stageEnvironmentHistory} from './account-files.js';
import {preparePagedHistory,needsXinduHistoryFilter} from './history-bundle.js';
import {readAgentManagement} from '../management-store.js';
import {findCodexRollout} from '../../prompt-context.js';
import {checkAccountArtifacts,checkAccountProject,checkAccountAttachments} from './account-transport.js';
import {readEngineModelsForEnvironment} from './controls.js';
import {cachedEngineModelCatalog} from './engine-balance.js';
import type {ModelPreference} from '../types.js';
import {agentForSession} from '../index.js';
import {sessionAgentContext} from '../session.js';
import {recordUsageImports,recordUsageFork} from './usage-provenance.js';
import {codexPlatformToolConfig} from './commands.js';

async function turnIds(request:(method:string,params:unknown)=>Promise<any>,threadId:string):Promise<string[]>{
 const ids:string[]=[];let cursor:string|undefined;const seen=new Set<string>();
 for(let page=0;page<20;page++){
  const result=await request('thread/turns/list',{threadId,limit:100,sortDirection:'asc',itemsView:'notLoaded',...cursor?{cursor}:{}});
  if(!result||!Array.isArray(result.data)||result.data.some((turn:any)=>typeof turn.id!=='string'||!turn.id))throw Error('无法验证会话历史，切换已取消，原会话保持不变');
  ids.push(...result.data.map((turn:any)=>turn.id));
  if(!result.nextCursor)return ids;
  if(typeof result.nextCursor!=='string'||seen.has(result.nextCursor))throw Error('无法验证会话历史，切换已取消，原会话保持不变');
  seen.add(result.nextCursor);cursor=result.nextCursor;
 }
 throw Error('会话历史过长，无法完整验证，切换已取消，原会话保持不变');
}

/** Fork the full native rollout, never seed a lossy user/assistant summary.
 * The existing tab lifecycle supplies serialization, history snapshots and
 * rollback; a failed target is never made the active binding. */
export async function transferCodexEnvironment(sessionId:string,userId:string,targetId:string,preference:ModelPreference|undefined,expectedNativeId?:string,options?:{promoteTerminal:boolean}) {
 const original=getSession(sessionId);
 if(!original||original.cli_type!=='codex'||original.created_by_user_id!==userId)throw Object.assign(Error('只能切换自己创建的 Codex agent'),{statusCode:403});
 const sourceId=sessionEnvironmentId(original);assertEnvironmentUse('codex',sourceId,userId);assertEnvironmentUse('codex',targetId,userId);
 const promote=options?.promoteTerminal===true;
 if(promote&&(original.mode!=='terminal'||targetId!==sourceId))return {ok:false,error:'会话或账号已变化'};
 const canReplace=()=>promote?userCanUseToolForProject(userId,original.project_id,'session','codex'):canControlEnvironment(targetId,userId);
 if(!canReplace())throw Object.assign(Error(promote?'当前用户没有项目 Codex 对话权限':'该环境尚未授予你会话控制权限'),{statusCode:403});
 const native=nativeConversationId(original);if(!native)throw Object.assign(Error('会话尚未绑定 Codex，请先恢复会话'),{statusCode:409});
 if(expectedNativeId!==undefined&&expectedNativeId!==native)throw Object.assign(Error('原生会话已变化，请重新读取'),{statusCode:409});
 const verifySource=expectedNativeId===undefined?undefined:async()=>{
  if(!userHasPermission(userId,'agent_api','write')||!userCanUseSessionTool(userId,sessionId,'codex','session','write')||
    !canReplace()||!getCodexEnvironment(targetId).enabled)throw Error('会话或目标账号权限已变化');
  const adapter=agentForSession(original);
  const context=sessionAgentContext(original,{sharedAccess:true});
  if(await adapter.input.hasQueuedFollowUp?.(context))throw Error('原会话有待处理消息，请等待处理完成后切换');
 };
 const target=getCodexEnvironment(targetId);let fresh:string|undefined;
 let paged:Awaited<ReturnType<typeof preparePagedHistory>>|undefined;
 const targetEngine=await engineForEnvironment(targetId);
 const result=await newSessionConversation(sessionId,undefined,{environmentId:promote?original.agent_environment_id??undefined:targetId,copiesHistory:true,promoteToConversation:promote,prepare:async context=>{
  const platformToolEnvironment=context.platformToolEnvironment;
  const platformConfig=codexPlatformToolConfig(platformToolEnvironment);
  const assertAccess=()=>{assertEnvironmentUse('codex',sourceId,userId);assertEnvironmentUse('codex',targetId,userId);};assertAccess();
  const sourceEngine=await engineForThread(native);
  await verifySource?.();
  // Keep one source connection alive while preparing the target. A persisted
  // thread may be unloaded when its last terminal disconnected.
  return runInCodexEngine(sourceEngine,()=>withCodexConnection(async sourceRequest=>{
  const before=await sourceRequest('thread/read',{threadId:native});
  if(before.thread?.status?.type==='active')throw Error('当前任务仍在执行，请等待本轮结束后切换 Codex 环境');
  if(!before.thread)throw Error('原会话不存在或无法读取，原会话保持不变');
  const sourceTurns=before.thread.historyMode==='paginated'?await turnIds(sourceRequest,native):null;
  const settings=await sourceRequest('thread/resume',{
   threadId:native,excludeTurns:true,
   ...(before.thread.status?.type==='notLoaded' && platformToolEnvironment && !promote ? {config:platformConfig} : {}),
  });
  const model=preference?.model??settings.model??before.thread.model;
  const effort=preference?.effort??settings.reasoningEffort??before.thread.reasoningEffort;
  if(typeof model!=='string'||!model||typeof effort!=='string')throw Error('无法确认原会话的模型或推理强度，请读取目标账号模型列表并显式选择');
  const snapshot=cachedEngineModelCatalog(targetId);
  const models=promote?[]:snapshot.models.length?snapshot.models:await readEngineModelsForEnvironment(targetId);
  const choice=promote?{model,provider:before.thread.modelProvider,service_tiers:undefined}:models.find(m=>m.model===model&&(!preference?.provider||m.provider===preference.provider)&&m.efforts.some(e=>e.value===effort));
  if(!choice)throw Error(preference?'目标环境不支持所选模型或推理强度，请重新读取目标账号模型列表':'目标账号不支持原模型或推理强度，请读取目标账号模型列表并显式选择');
  if(preference?.service_tier!==undefined&&preference.service_tier!=='default'&&!choice.service_tiers?.some(t=>t.id===preference.service_tier))throw Error('目标模型不支持该服务档位');
  if(target.kind==='account'&&!promote) {
   const connection=environmentConnection(target);
   await checkAccountProject(connection,context.projectPath!);
   if (process.env.AGENTMANAGER_TAB_STORAGE_DIR) await checkAccountArtifacts(connection,tabFileDirectory(sessionId,'artifacts',true));
   const attachments=getDb().prepare('SELECT attachments FROM conversation_attachments WHERE session_id=?').all(sessionId) as Array<{attachments:string}>;
   const paths=[...new Set(attachments.flatMap(row=>{try{return (JSON.parse(row.attachments) as Array<{path:string}>).map(x=>x.path);}catch{return [];}}))];
   await checkAccountAttachments(connection, paths.map(path=>tabFileAlias(sessionId,path)));
  }
  const source=promote?undefined:before.thread.historyMode==='paginated'?before.thread.path:await findCodexRollout(native);
  if(!promote&&(typeof source!=='string'||!source.startsWith('/')))throw Error('找不到可完整复制的原生会话历史，原会话保持不变');
  const sandbox=({readOnly:'read-only',workspaceWrite:'workspace-write',dangerFullAccess:'danger-full-access'} as Record<string,string>)[settings.sandbox?.type];
  if(!sandbox||!settings.approvalPolicy)throw Error('无法确认原会话权限，迁移尚未执行');
  if(sandbox==='read-only'&&settings.sandbox.networkAccess===true)throw Error('该只读会话包含自定义网络权限，暂不能完整复制权限配置，原会话保持不变');
  let filterXindu=false;
  if(!promote){
   let endpoint:unknown;
   if(target.kind==='provider')endpoint=readAgentManagement('codex').providers.find(p=>p.id===target.provider)?.fields.baseUrl;
   else {
    const result=await runInCodexEngine(targetEngine,()=>withCodexConnection(r=>r('config/read',{}))).catch(()=>null);
    const config=result?.config,provider=config?.model_provider;endpoint=provider?config?.model_providers?.[provider]?.base_url:undefined;
    if(!endpoint)try{const status=(await import('./engine-balance.js')).cachedEngineBalance(targetId);if(status.auth_mode==='api')endpoint=status.origin;}catch{/* Unknown compatibility never enables rewriting. */}
   }
   filterXindu=needsXinduHistoryFilter(endpoint);
   if(before.thread.historyMode==='paginated')paged=await preparePagedHistory(sourceId,source,targetId,filterXindu);
  }
  if(paged)recordUsageImports(targetId,paged.importedIds);
  const forkBoundary=new Date().toISOString();
  const staged=promote?undefined:paged?{path:paged.path,cleanup:async()=>{}}:await stageEnvironmentHistory(targetId,source,filterXindu);
  try {
   fresh=await runInCodexEngine(targetEngine,()=>withCodexConnection(async request=>{
    // Codex reads the tool overrides at load time. A history fork does not carry them over.
    const fork=await request('thread/fork',{
     threadId:native,...staged?{path:staged.path}:{},model:choice.model,...choice.provider?{modelProvider:choice.provider}:{},
     cwd:context.projectPath,approvalPolicy:settings.approvalPolicy,sandbox,
     ...settings.approvalsReviewer?{approvalsReviewer:settings.approvalsReviewer}:{},
     ...preference?.service_tier!==undefined?{serviceTier:preference.service_tier}:settings.serviceTier?{serviceTier:settings.serviceTier}:{},
     deferGoalContinuation:true,excludeTurns:true,
     ...settings.runtimeWorkspaceRoots?{runtimeWorkspaceRoots:settings.runtimeWorkspaceRoots}:{},
     config:{
      ...platformConfig,
      model_reasoning_effort:effort,
      ...sandbox==='workspace-write'?{sandbox_workspace_write:{
       writable_roots:[...new Set([...(settings.sandbox.writableRoots||[]),tabFileDirectory(sessionId,'artifacts',true)])],
       network_access:settings.sandbox.networkAccess===true,
       exclude_tmpdir_env_var:settings.sandbox.excludeTmpdirEnvVar===true,
       exclude_slash_tmp:settings.sandbox.excludeSlashTmp===true,
      }}:{},
     },
    });
    const id=fork.thread?.id;if(typeof id!=='string'||id===native)throw Error('目标引擎未创建独立的历史副本');
    fresh=id;
    recordUsageFork(targetId,id,forkBoundary);
    const verified=await request('thread/resume',{threadId:id,model:choice.model,excludeTurns:true});
    if(verified.thread?.id!==id||verified.thread?.status?.type==='notLoaded'||(verified.model||verified.thread?.model)!==choice.model)throw Error('目标会话恢复或模型验证失败，原会话保持不变');
    const verifiedEffort=verified.reasoningEffort??verified.thread?.reasoningEffort;
    if(!preference&&typeof verifiedEffort==='string'&&verifiedEffort!==effort)throw Error('目标会话的推理强度与原会话不一致，切换已取消');
    // Only generated import identities are archived. Their files remain as
    // immutable ancestors of the new fork; original account history is intact.
    for(const imported of paged?.importedIds||[])await request('thread/archive',{threadId:imported}).catch(()=>{});
    if(sourceTurns){const targetTurns=await turnIds(request,id);if(sourceTurns.length!==targetTurns.length||sourceTurns.some((turn,index)=>turn!==targetTurns[index]))throw Error('目标引擎无法完整读取复制后的会话历史，切换已取消，原会话保持不变');}
    return id;
   }));
   const after=await sourceRequest('thread/read',{threadId:native});
   if(after.thread?.status?.type==='active')throw Error('迁移期间原会话开始了新任务，已取消切换，请等待本轮完成后重试');
   if(!preference&&((typeof after.thread?.model==='string'&&after.thread.model!==model)||
    (typeof after.thread?.reasoningEffort==='string'&&after.thread.reasoningEffort!==effort)))throw Error('迁移期间原会话的模型或推理强度发生变化，切换已取消');
   if(sourceTurns){const afterTurns=await turnIds(sourceRequest,native);if(sourceTurns.length!==afterTurns.length||sourceTurns.some((turn,index)=>turn!==afterTurns[index]))throw Error('迁移期间原会话历史发生变化，切换已取消，原会话保持不变');}
   assertAccess();return fresh!;
  }finally{await staged?.cleanup();}
  }));
 }},expectedNativeId,undefined,{verifySource});
 if(paged)await paged.finish(result.ok);
 if(!result.ok&&fresh)await runInCodexEngine(targetEngine,()=>withCodexConnection(request=>request('thread/archive',{threadId:fresh}))).catch(()=>{});
 if(result.ok)environmentAccessChanged();
 return result;
}

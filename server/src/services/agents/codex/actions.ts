import {submissionFailure,AgentAccountHandoffError,AgentSubmissionError} from '../submission.js';
import {runInCodexEngine,engineForProvider,currentCodexEngine,type CodexEngine} from './engine-context.js';
import {validateModelPreference,findFreshCodexModel,codexFreshModelUnavailable} from './controls.js';
import type {ModelPreference} from '../types.js';
import {CodexRpcError,withCodexConnection,persistIdleCodexThread,injectCodexPlatformSkills,invalidateCodexPlatformSkills} from './stream.js';
import {codexPlatformToolConfig} from './commands.js';

/** Native RPCs only: no PTY keystrokes and no synthetic model turn. */
export async function compactCodexConversation(threadId:string) {
  let dispatched=false;
  await withCodexConnection(async request=>{
    const {thread}=await request('thread/read',{threadId});
    if(thread?.status?.type==='active')throw new AgentSubmissionError('当前任务仍在运行，请在本轮结束后压缩','rejected');
    if(!thread||thread.status?.type==='notLoaded')throw new AgentSubmissionError('会话未连接，压缩尚未启动，请先重连','rejected');
    // A failed/blocked native turn can leave systemError while the loaded
    // engine accepts /compact. Native RPC remains the authority for admission.
    dispatched=true;await request('thread/compact/start',{threadId});
    invalidateCodexPlatformSkills(threadId);
  }).catch(error=>{throw submissionFailure(error,dispatched);});
}

/** Persist an otherwise empty thread without generating a reply. The native
 * client cannot resume an empty thread until its rollout has been flushed. */
export async function prepareFreshCodexConversation(threadId:string,cwd:string,preference?:ModelPreference,environmentEngine?:CodexEngine,toolEnvironment?:Record<string,string>,skillInstructions?:string) {
  return withCodexConnection(async request=>{
    const current=await request('thread/read',{threadId});
    if(!current.thread)throw Error('原生会话不存在，历史已保留');
    // The engine can omit model_provider in config/read even though its
    // loaded thread identifies the provider. Bind that identity only to this
    // operation and keep an explicitly configured engine authoritative.
    const engine=currentCodexEngine();
    return runInCodexEngine(!engine.provider&&typeof current.thread.modelProvider==='string'&&current.thread.modelProvider?{...engine,provider:current.thread.modelProvider}:engine,async()=>{
    const model=async()=>{
      if(environmentEngine){
        const requested=preference||{model:current.thread.model,effort:current.thread.reasoningEffort||''};
        return runInCodexEngine(environmentEngine,()=>validateModelPreference(requested,{currentEngineOnly:true,forFresh:true}));
      }
      if(preference) {
        return runInCodexEngine(engineForProvider(preference.provider),
          () => validateModelPreference(preference,{currentEngineOnly:true,startup:true}));
      }
      if(!await findFreshCodexModel(m=>m.model===current.thread.model&&(!m.provider||m.provider===current.thread.modelProvider)))
        throw await codexFreshModelUnavailable('原模型当前不可用，请先选择新会话的模型',current.thread.modelProvider);
      return undefined;
    };
    const [chosen,settings]=await Promise.all([model(),request('thread/resume',{threadId,excludeTurns:true})]);
    const serviceTier=chosen?.service_tier??(chosen?.provider&&chosen.provider!==current.thread.modelProvider?'default':settings.serviceTier);
    const sandbox=({readOnly:'read-only',workspaceWrite:'workspace-write',dangerFullAccess:'danger-full-access'} as Record<string,string>)[settings.sandbox?.type];
    if(!['read-only','workspace-write','danger-full-access'].includes(sandbox)||!settings.approvalPolicy)throw Error('无法确认原会话权限，原会话已保留');
    if(sandbox==='read-only'&&settings.sandbox.networkAccess===true)throw Error('此只读会话有自定义网络权限，请在原始终端新开会话');
    const targetEngine=environmentEngine||engineForProvider(chosen?.provider||current.thread.modelProvider);
    const create=async(target:typeof request)=>{
    const result=await target('thread/start',{
      cwd,model:chosen?.model||current.thread.model,modelProvider:chosen?.provider||current.thread.modelProvider,
      approvalPolicy:settings.approvalPolicy,sandbox,...settings.approvalsReviewer?{approvalsReviewer:settings.approvalsReviewer}:{},...serviceTier?{serviceTier}:{},
      ...(settings.runtimeWorkspaceRoots?{runtimeWorkspaceRoots:settings.runtimeWorkspaceRoots}:{}),
      config:{...codexPlatformToolConfig(toolEnvironment),...((chosen?.effort||current.thread.reasoningEffort)?{model_reasoning_effort:chosen?.effort||current.thread.reasoningEffort}:{}),
        ...(sandbox==='workspace-write'?{sandbox_workspace_write:{writable_roots:settings.sandbox.writableRoots||[],network_access:settings.sandbox.networkAccess===true,exclude_tmpdir_env_var:settings.sandbox.excludeTmpdirEnvVar===true,exclude_slash_tmp:settings.sandbox.excludeSlashTmp===true}}:{})},
    }).catch(error=>{
      if(error instanceof CodexRpcError){
        if(error.handoffReason)throw new AgentAccountHandoffError(error.handoffReason,error.message);
        throw error;
      }
      throw new AgentSubmissionError('新原生会话是否创建尚未确认，原会话已保留','unknown');
    });
    const id=result.thread?.id;
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id)||id===threadId)
      throw new AgentSubmissionError('新原生会话是否创建尚未确认，原会话已保留','unknown');
    try {
      if (skillInstructions) await injectCodexPlatformSkills(target,id,skillInstructions);
      await persistIdleCodexThread(target,id);
      return id;
    } catch(error){
      try{await target('thread/archive',{threadId:id});}
      catch{throw new AgentSubmissionError('新原生会话清理尚未确认，原会话已保留','unknown');}
      throw error;
    }
    };
    // Source and target often share an engine. Reuse the existing initialized
    // connection instead of paying for a second handshake on every fresh tab.
    return runInCodexEngine(targetEngine,()=>targetEngine.socket===engine.socket?create(request):withCodexConnection(create));
    });
  });
}

/** Stop old background shells and release our subscription. Native app-server
 * reclaims unsubscribed thread memory after its own inactivity grace period.
 * Do not archive a user thread: that could also affect its descendant tabs. */
export async function releaseCodexConversation(threadId:string) {
  await withCodexConnection(async request=>{
    await request('thread/backgroundTerminals/clean',{threadId});
    await request('thread/unsubscribe',{threadId});
  });
}

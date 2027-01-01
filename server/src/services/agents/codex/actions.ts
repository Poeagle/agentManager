import {realpathSync} from 'node:fs';
import {standbyStage,hasDedicatedStandbySource,forgetFreshCodexConversation,reserveFresh,takeFresh,joinFreshProbe,type StartParams} from './fresh-reservation.js';
import {submissionFailure,AgentAccountHandoffError,AgentSubmissionError} from '../submission.js';
import {runInCodexEngine,engineForProvider,currentCodexEngine,type CodexEngine} from './engine-context.js';
import {validateModelPreference,findFreshCodexModel,codexFreshModelUnavailable} from './controls.js';
import type {ModelPreference} from '../types.js';
import {type CodexRequest,CodexRpcError,withCodexConnection,recoverManagedCodexThread,persistIdleCodexThread,invalidateCodexPlatformSkills} from './stream.js';
import {codexPlatformToolConfig,codexResumeParams} from './commands.js';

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

async function withFreshPlan<T>(threadId:string,cwd:string,preference:ModelPreference|undefined,
  environmentEngine:CodexEngine|undefined,toolEnvironment:Record<string,string>|undefined,
  prepare:(request:CodexRequest,params:StartParams)=>Promise<T>,background?:()=>boolean,moving=false,connection?:CodexRequest) {
  const plan=async(request:CodexRequest)=>{
    let current=await request('thread/read',{threadId});
    let recovered:Awaited<ReturnType<typeof recoverManagedCodexThread>>;
    if(background){
      if(current.thread?.id!==threadId||!background())throw Error('原生绑定已变化');
      if(current.thread.status?.type==='notLoaded'){
        // Only the owner-authorized managed pool may wake a cold binding.
        // Reuse its settings receipt. Never inject history into the source.
        if(!hasDedicatedStandbySource(threadId)||!toolEnvironment)throw Error('源会话未加载');
        standbyStage(threadId,'recovery');
        recovered=await recoverManagedCodexThread(request,threadId,current.thread,toolEnvironment);
        if(!background()||!hasDedicatedStandbySource(threadId))throw Error('原生绑定已变化');
        current=recovered;
      }
    }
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
    if(background)standbyStage(threadId,'settings');
    const [chosen,settings]=await Promise.all([model().catch(error=>{
      if(background)standbyStage(threadId,'model');
      throw error;
    }),recovered??request('thread/resume',codexResumeParams(threadId,moving?undefined:toolEnvironment))]);
    const serviceTier=chosen?.service_tier??(chosen?.provider&&chosen.provider!==current.thread.modelProvider?'default':settings.serviceTier);
    const sandbox=({readOnly:'read-only',workspaceWrite:'workspace-write',dangerFullAccess:'danger-full-access'} as Record<string,string>)[settings.sandbox?.type];
    if(!['read-only','workspace-write','danger-full-access'].includes(sandbox)||!settings.approvalPolicy)throw Error('无法确认原会话权限，原会话已保留');
    if(sandbox==='read-only'&&settings.sandbox.networkAccess===true)throw Error('此只读会话使用自定义网络权限，无法沿用该配置新开会话');
    // The same provider can serve multiple accounts. For inheritance always
    // stay on the source socket, even if a provider route also exists.
    const targetEngine=environmentEngine||(!chosen?.provider||chosen.provider===current.thread.modelProvider
      ?currentCodexEngine():engineForProvider(chosen.provider));
    const effort=chosen?.effort||current.thread.reasoningEffort||settings.reasoningEffort;
    const params:StartParams={
      cwd,model:chosen?.model||current.thread.model,modelProvider:chosen?.provider||current.thread.modelProvider,
      approvalPolicy:settings.approvalPolicy,sandbox,...settings.approvalsReviewer?{approvalsReviewer:settings.approvalsReviewer}:{},...serviceTier?{serviceTier}:{},
      ...(!moving && settings.runtimeWorkspaceRoots?{runtimeWorkspaceRoots:settings.runtimeWorkspaceRoots}:{}),
      config:{...codexPlatformToolConfig(toolEnvironment),...(effort?{model_reasoning_effort:effort}:{}),
        ...(sandbox==='workspace-write'?{sandbox_workspace_write:{writable_roots:moving?[]:settings.sandbox.writableRoots||[],network_access:settings.sandbox.networkAccess===true,exclude_tmpdir_env_var:settings.sandbox.excludeTmpdirEnvVar===true,exclude_slash_tmp:settings.sandbox.excludeSlashTmp===true}}:{})},
    };
    const create=(target:CodexRequest)=>prepare(target,params);
    // Source and target often share an engine. Reuse the existing initialized
    // connection instead of paying for a second handshake on every fresh tab.
    return runInCodexEngine(targetEngine,()=>targetEngine.socket===engine.socket?create(request):withCodexConnection(create));
    });
  };
  return connection?plan(connection):withCodexConnection(plan);
}

export function warmFreshCodexConversation(threadId:string,cwd:string,tools:Record<string,string>,stillCurrent:()=>boolean=()=>true,burst=false,preference?:ModelPreference) {
  return reserveFresh(threadId,stillCurrent,create=>withFreshPlan(threadId,cwd,preference,undefined,tools,create,stillCurrent),burst);
}

/** Persist and verify the new thread before the old binding may be stopped. */
export async function prepareFreshCodexConversation(threadId:string,cwd:string,preference?:ModelPreference,environmentEngine?:CodexEngine,toolEnvironment?:Record<string,string>,skillInstructions?:string,projectMoveBrief?:string,checkpoint?:{items:object[];request?:CodexRequest;joined?:ReturnType<typeof joinFreshProbe>}) {
  const compactedItems=checkpoint?.items;
  const started=performance.now();
  const joined=checkpoint?(checkpoint.joined??joinFreshProbe(threadId)):undefined;
  return withFreshPlan(threadId,cwd,preference,environmentEngine,toolEnvironment,async(target,params)=>{
    const prepared=performance.now();
    // Parallel probes overlap. Record only elapsed times, never RPC parameters,
    // replies or thread identifiers. An effort update requires a second probe.
    const timings={probeLeadMs:0,probes:0,blankReadMs:0,queueMs:0,turnsMs:0,settingsMs:0,injectMs:0,verifyMs:0};
    const measured:CodexRequest=async(method,args)=>{
      const start=performance.now();
      try { return await target(method,args); }
      finally {
        const ms=Math.round(performance.now()-start);
        switch(method){
          case 'thread/read': timings.probes++; timings.blankReadMs+=ms; break;
          case 'thread/queue/list': timings.queueMs+=ms; break;
          case 'thread/turns/list': timings.turnsMs+=ms; break;
          case 'thread/settings/update': timings.settingsMs+=ms; break;
          case 'thread/inject_items': timings.injectMs+=ms; break;
          case 'thread/resume': timings.verifyMs+=ms; break;
        }
      }
    };
    // Source-specific roots and prewarmed threads cannot cross project boundaries.
    const warm=environmentEngine||projectMoveBrief!==undefined?undefined:await takeFresh(threadId,measured,params,timings,joined);
    // A pool miss is still before any input or binding change. Use the same
    // verified launch path as a new source, on the already open connection.
    const result=warm?{thread:{id:warm}}:await target('thread/start',params).catch(error=>{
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
      const ready=performance.now();
      await persistIdleCodexThread(measured,id,projectMoveBrief,skillInstructions,settings=>{
        const actualCwd = settings.cwd ?? settings.thread.cwd;
        if ((projectMoveBrief !== undefined || compactedItems) && actualCwd !== cwd) {
          try {
            if (typeof actualCwd !== 'string' || realpathSync(actualCwd) !== realpathSync(cwd)) throw Error();
          } catch {
            throw Error('目标工作目录校验失败，原会话已保留');
          }
        }
        const model=settings.model??settings.thread.model;
        const provider=settings.modelProvider??settings.thread.modelProvider;
        const effort=settings.reasoningEffort??settings.thread.reasoningEffort;
        const expectedEffort=params.config.model_reasoning_effort;
        if((model!=null&&model!==params.model)||
           (provider!=null&&params.modelProvider&&provider!==params.modelProvider)||
           (expectedEffort&&effort!==undefined&&effort!==expectedEffort)||
           (params.serviceTier&&settings.serviceTier!==undefined&&(settings.serviceTier??'default')!==params.serviceTier))
          throw Error('新会话设置与预期不一致，原会话已保留');
      },compactedItems);
      const done=performance.now();
      console.info('[Codex fresh]',{warm:!!warm,planMs:Math.round(prepared-started),startMs:Math.round(ready-prepared),
        persistAndVerifyMs:Math.round(done-ready),...timings});
      return id;
    } catch(error){
      forgetFreshCodexConversation(id);
      try{await target(compactedItems?'thread/delete':'thread/archive',{threadId:id});}
      catch{throw new AgentSubmissionError('新原生会话清理尚未确认，原会话已保留','unknown');}
      throw error;
    }
  },undefined,projectMoveBrief!==undefined,checkpoint?.request);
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

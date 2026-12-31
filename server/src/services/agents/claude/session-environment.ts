import type {SessionEnvironmentPort} from '../types.js';
import {assertEnvironmentUse} from '../environment-access.js';
import {claudeKeyRoute,visibleClaudeEnvironments,claudeProviderModelsForEnvironment,claudeModelChoice,
  claudeProviderChoiceForEnvironment,claudeRuntimeProvider,verifyClaudeProviderModel} from './providers.js';

export const sessionEnvironment:SessionEnvironmentPort={
  selector:'provider',historyMode:'fresh',
  list:user=>visibleClaudeEnvironments(user).map(env=>({...env,api_key_id:claudeKeyRoute(env.provider)})),
  models(id){
    const models=claudeProviderModelsForEnvironment(id);
    return {models:models.map(model=>claudeModelChoice(id,model)),state:'ready',
      default_model:claudeProviderChoiceForEnvironment(id)?.defaultModel??models[0]??null,checked_at:null};
  },
  async preflight(id,_path,model){
    const {models}=await this.models(id);
    let message='已读取 '+models.length+' 个 Claude 模型';
    if(model){
      const provider=claudeRuntimeProvider({agent_environment_id:id});
      if(!provider)throw Error('无法读取目标 Claude Provider');
      const observed=await verifyClaudeProviderModel(provider,model);
      message='模型 '+observed+' 与所选模型一致';
    }
    return {ok:true,checks:[{stage:'provider',ok:true,message}],models};
  },
  async switch(session,user,id,preference,expected){
    const {getSession,newSessionConversation}=await import('../../session-manager.js');
    const {readAgentRuntime}=await import('../session.js');
    const {agentForSession}=await import('../registry.js');
    const current=getSession(session.id);
    if(!current || current.created_by_user_id!==user || agentForSession(current).environment?.session!==this)
      throw Error('会话或账号已变化');
    if((await readAgentRuntime(current)).state==='running')throw Error('Claude 会话正在执行，请完成后切换 Provider');
    if(!preference||!claudeProviderModelsForEnvironment(id).includes(preference.model))
      throw Object.assign(Error('模型不属于所选 Claude Provider'),{statusCode:400});
    const selection={model:preference.model,effort:''};
    return newSessionConversation(session.id,selection,{environmentId:id,prepare:context=>{
      assertEnvironmentUse('claude',id,user);
      return agentForSession(current).lifecycle.prepareFresh({...context,session:{...context.session,agent_environment_id:id}},selection);
    }},expected);
  },
};

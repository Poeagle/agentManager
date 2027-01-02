import type {SessionEnvironmentPort} from '../types.js';
import {allCodexEnvironments,visibleCodexEnvironments,preflightEnvironment} from './environments.js';
import {cachedEngineBalance,cachedEngineModelCatalog} from './engine-balance.js';
import {grokCredentialConfigured} from './grok-subscription.js';
import {geminiCredentialConfigured} from './gemini-subscription.js';
import {readEngineModelsForEnvironment} from './controls.js';

export const describeCodexEnvironment=<Environment extends Pick<ReturnType<typeof allCodexEnvironments>[number],'id'|'kind'|'provider'|'upstreamName'|'keyName'>>(environment:Environment)=>{
  const balance=cachedEngineBalance(environment.id);
  const providerId=environment.kind==='provider'?environment.provider:undefined;
  const grok=providerId?grokCredentialConfigured(providerId):false;
  const gemini=providerId?geminiCredentialConfigured(providerId):false;
  return {...environment,auth_mode:grok?'grok':gemini?'gemini':balance.auth_mode,balance_group:balance.groupKey??null,
   ...(environment.upstreamName?{upstream_name:environment.upstreamName}:{}),
   ...(environment.keyName?{key_name:environment.keyName}:{}),
   source:environment.kind==='native'?'managed_host':environment.kind==='provider'?'managed_provider':'system_user'};
 };

export const sessionEnvironment:SessionEnvironmentPort={
  selector:'account',historyMode:'copy',preserveSettings:true,
  validId:id=>/^[a-z][a-z0-9_.-]{0,63}(?::[a-z0-9][a-z0-9_.-]{0,63})?$/.test(id)||
    /^provider:_(?:key_[a-f0-9]{24}|claude_[a-z0-9][a-z0-9_.-]{0,63})$/.test(id),
  list:user=>visibleCodexEnvironments(user,true).map(env=>({...describeCodexEnvironment(env),can_control:!!env.can_control,api_key_id:env.provider})),
  models:id=>cachedEngineModelCatalog(id),
  async preflight(id,path){
    const result=await preflightEnvironment(id,path);
    return {...result,...result.ok?{models:await readEngineModelsForEnvironment(id)}:{}};
  },
  async switch(session,user,id,preference,expected){
    const {transferCodexEnvironment}=await import('./environment-transfer.js');
    return transferCodexEnvironment(session.id,user,id,preference,expected);
  },
};

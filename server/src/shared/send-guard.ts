type ConditionType = 'context_percent' | 'context_tokens' | 'idle_minutes';
type LegacyConditionType = ConditionType | 'account_remaining_percent';
export type SendGuardCondition<T extends LegacyConditionType = ConditionType> = {type: T; value: number};
export interface SendGuardGroup<T extends LegacyConditionType = ConditionType> {
  operator: 'and' | 'or';
  conditions: Array<SendGuardCondition<T> | SendGuardGroup<T>>;
}

export const SEND_GUARD_ACTION_LABELS = {
  new: '新开会话',
  brief: '简要压缩',
  compact: '原生压缩',
} as const;
export type SendGuardAction = keyof typeof SEND_GUARD_ACTION_LABELS;
export const MAX_AUTOMATIC_SEND_RULES = 8;

interface LegacyAutomaticSendGuardRule {
  action: SendGuardAction;
  target?: 'available_account';
  conditions: SendGuardGroup<LegacyConditionType>;
}

export interface LegacySendGuardPolicy {
  enabled: boolean;
  reminder_enabled?: boolean;
  conditions: SendGuardGroup<LegacyConditionType>;
  automatic_rules?: LegacyAutomaticSendGuardRule[];
}

export const MAX_REMINDER_SEND_RULES = 20;
export const MAX_SEND_GUARD_PROVIDERS = 32;
export type SendGuardRule = {
  action: SendGuardAction | 'remind';
  conditions: SendGuardGroup;
  /** Omitted means all Providers, including sessions without a confirmed binding. */
  provider_ids?: string[];
};

export interface SendGuardPolicy {
  enabled: boolean;
  reminder_enabled?: boolean;
  rules: SendGuardRule[];
}

export type StoredSendGuardRule = Omit<SendGuardRule,'conditions'> & Omit<LegacyAutomaticSendGuardRule,'action'>;
export type StoredSendGuardPolicy = Omit<SendGuardPolicy,'rules'> & {rules:StoredSendGuardRule[]};

function removeQuotaConditions(group:SendGuardGroup<LegacyConditionType>):SendGuardGroup|null {
  const conditions:SendGuardGroup['conditions']=[];
  for(const condition of group.conditions){
    if('conditions' in condition){
      const nested=removeQuotaConditions(condition);
      if(nested){conditions.push(nested);continue;}
    }else if(condition.type!=='account_remaining_percent'){
      conditions.push({type:condition.type,value:condition.value});
      continue;
    }
    // Keep independent OR branches without broadening a saved AND rule.
    if(group.operator==='and')return null;
  }
  return conditions.length?{operator:group.operator,conditions}:null;
}

export function normalizeSendGuardPolicy(policy: LegacySendGuardPolicy | StoredSendGuardPolicy): SendGuardPolicy {
  const normalized:StoredSendGuardPolicy='rules' in policy?policy:{
    enabled:policy.enabled,
    ...(policy.reminder_enabled!==undefined?{reminder_enabled:policy.reminder_enabled}:{}),
    rules:[...(policy.automatic_rules??[]),{action:'remind',conditions:policy.conditions}],
  };
  return {...normalized,rules:normalized.rules.flatMap(({target:_legacyTarget,conditions,...rule})=>{
    const retained=removeQuotaConditions(conditions);
    return retained?[{...rule,conditions:retained}]:[];
  })};
}

/** Agent IDs qualify Provider IDs from their management catalog. */
export function sendGuardProviderKey(agentId:string,providerId:string):string {
  return `${agentId}:${providerId}`;
}

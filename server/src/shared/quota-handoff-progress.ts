export type AccountHandoffReason = 'quota_exhausted' | 'model_unsupported';

// Safe for both conversation cards and scheduled run receipts. Never expose
// native errors, model catalog responses or another account's identity.
export const handoffStopMessages = {
  quota_model_unavailable: '当前订阅额度已用尽，备用订阅均不支持原模型，未更换模型。',
  model_unavailable: '当前账号和备用订阅均不支持原模型，未更换模型。',
  quota_accounts_failed: '备用订阅账号均未能接续。',
  quota_no_account: '没有可尝试的其他订阅账号。',
};

export interface QuotaHandoffProgress {
  reason?: AccountHandoffReason;
  stage: 'checking' | 'preparing' | 'switching' | 'switched' | 'no_account' | 'failed';
  source_account: string | null;
  target_account: string | null;
  failed_turn_id: string | null;
  remaining_ms: number;
}

export function quotaHandoffLabel(progress:QuotaHandoffProgress):string {
  const source=progress.source_account?`「${progress.source_account}」`:'当前账号';
  const target=progress.target_account?`「${progress.target_account}」`:'备用账号';
  const reason=progress.reason==='model_unsupported'?'不支持所选模型':'额度已耗尽';
  switch(progress.stage){
    case 'checking':return `${source}${reason}，正在查找可用账号…`;
    case 'preparing':return `${source}${reason}，正在整理简要历史，准备切换到${target}…`;
    case 'switching':return `${source}${reason}，正在切换到${target}…`;
    case 'switched':return `已从${source}切换到${target}`;
    case 'no_account':return `${source}${reason}，没有可尝试的备用订阅账号`;
    case 'failed':return `${source}${reason}，自动换号未完成`;
  }
}

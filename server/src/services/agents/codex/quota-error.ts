import type {AccountHandoffReason} from '../../../shared/quota-handoff-progress.js';

/** Codex subscription exhaustion is distinct from transient throttling and API billing. */
export function codexQuotaExhausted(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const source = error as Record<string, unknown>;
  const info = source.codexErrorInfo ?? source.codex_error_info ?? source.code;
  const name = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : '';
  if (name && ['usagelimitexceeded', 'usagelimitreached'].includes(name.replaceAll('_', '').toLowerCase())) return true;
  return typeof source.message === 'string' &&
    /(?:you(?:'ve| have) (?:hit|reached) your (?:codex )?usage limit|\bcodex (?:usage|subscription) limit (?:reached|exceeded)|\busage_limit_(?:reached|exceeded)\b)/i.test(source.message);
}

export function codexAccountHandoffReason(error: unknown): AccountHandoffReason | undefined {
  if (!error || typeof error !== 'object') return;
  const {message, code} = error as Record<string, unknown>;
  if (code === 'account_model_unsupported' || typeof message === 'string' &&
    /\bthe ['"][a-z0-9][a-z0-9._:-]*['"] model is not supported when using Codex with a ChatGPT account\b/i.test(message))
    return 'model_unsupported';
  if (codexQuotaExhausted(error)) return 'quota_exhausted';
}

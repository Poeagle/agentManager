import { useQuery } from '@tanstack/react-query';
import { ApiError, fetchJSON } from '../lib/api';

export const customerPath = '/agent-management/customer-keys';
export type Forwarding = 'direct' | 'sdk';
export type Account = {
  sdk?: {
    settings_id: string;
    agent_id: string;
    environment_id: string;
    forwarding: Forwarding;
    concurrency: number;
    instances: number;
    idle_seconds: number;
    prewarm?: boolean;
    state?: 'idle' | 'warming' | 'ready';
  };
  id: string;
  name: string;
  kind: string;
  base_url: string;
  enabled: boolean;
  models: { model: string; protocol: string }[];
};
export type Key = {
  forwarding?: Forwarding;
  id: string;
  name: string;
  account: string;
  models: string[];
  base_url?: string;
  concurrency_limit: number | null;
  created_at?: number;
  can_edit?: boolean;
  daily_token_limit?: number | null;
  daily_usd_limit?: number | null;
  today_tokens?: number | null;
  today_usd?: number | null;
  pending?: number;
  can_reveal?: boolean;
  masked_key?: string | null;
  can_restore?: boolean;
  daily_limit: number | null;
  today: number;
  requests: number;
  receipts: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
};
export type Catalog = {
  accounts: Account[];
  keys: Key[];
  internal_keys: InternalKey[];
  internal_usage: Pick<Key, 'account' | 'today' | 'requests' | 'receipts' | 'input_tokens' | 'output_tokens' | 'cached_tokens' | 'last_used_at'>[];
  local_only: boolean;
  network?: 'local' | 'lan' | 'https';
};
type InternalKey = Pick<Key, 'id' | 'account' | 'forwarding' | 'base_url'> & {
  agents: { agent_id: string; name?: string; model: string; label?: string }[];
};

export function useCustomerCatalog(enabled = true, watchSdk = false) {
  return useQuery({
    enabled,
    queryKey: ['customer-model-keys'],
    queryFn: ({ signal }) => fetchJSON<Catalog>(customerPath, { signal }),
    refetchInterval: q => watchSdk && q.state.data?.accounts?.some(a => a.sdk?.state === 'warming') ? 2000 : false,
    retry: (attempt, error) =>
      attempt < 4 && (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)),
    gcTime: 0,
  });
}

// Published legacy event names and their query dependencies.
export const DAILY_USAGE_QUERY_KEY = ['daily-user-usage'] as const;
export const accountQueryGroups = {
  account: [['grok-allowance'], ['agent-weekly-quota', 'codex'], ['codex-reset-credits'], ['codex-engine-balance'], ['claude-balance']],
  insights: [['codex-insights'], ['codex-group-insights'], DAILY_USAGE_QUERY_KEY],
} as const;
export type AccountGroup = keyof typeof accountQueryGroups;
export const accountEvents=new Map<string,AccountGroup>([
  ['codex.account-status.updated','account'],
  ['codex.insights.updated','insights'],
]);

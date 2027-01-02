/** Application composition root. Native implementations are selected here. */
import { getAgent, registerAgent } from './registry.js';
import { codexAdapter } from './codex/adapter.js';
import { claudeAdapter } from './claude/adapter.js';
export * from './registry.js';
export type * from './types.js';
import { modelAccounts, registerModelAccounts } from './model-accounts.js';
import { registerApiLogin } from './shared-api.js';
import { loginFor } from './codex/api-login.js';
import { codexAccounts } from './codex/subscription.js';
registerApiLogin((id, fields) => loginFor(id, fields));
registerModelAccounts(() => codexAccounts);
export { modelAccounts };
export {protocolProxyPlugin} from './claude/messages-proxy.js';
export { observeModelCatalogs, receiveModelCatalog } from './codex/engine-balance.js';
export { codexProviderProxyPlugin as modelBridge } from './codex/responses-chat-bridge.js';
// Current quota reconciliation uses one account ledger. Usage from all other
// engines still comes from the native statistics ports.
export {dailyLedger} from './codex/daily-ledger.js';
import { stdioAdapter } from './stdio/adapter.js';
import { deepSeek } from './deepseek/driver.js';
import { freehand } from './freehand/driver.js';
import { pi } from './pi/driver.js';
import { openCode } from './opencode/driver.js';
// Product defaults belong to composition, not the entry that starts a session.
export const defaultProjectAgent = claudeAdapter.descriptor.id;
export const defaultCoordinatorAgent = codexAdapter.descriptor.id;
export function coordinatorDefaults(userId: string) {
  const agent = getAgent(defaultCoordinatorAgent);
  const account = agent.launch.preferredEnvironment?.(userId);
  return {agentId: agent.descriptor.id, userId, environmentId: account?.id, name: account?.name};
}

registerAgent(codexAdapter);
registerAgent(claudeAdapter);
registerAgent(stdioAdapter('opencode', 'openCode', '#2563eb', openCode, modelAccounts));
registerAgent(stdioAdapter('deepseek', 'dsh', '#4d6bfe', deepSeek, modelAccounts));
registerAgent(stdioAdapter('pi', 'Pi', '#0d9488', pi, modelAccounts));
registerAgent(stdioAdapter('freehand', 'Freehand', '#7c3aed', freehand, modelAccounts));

// Account ledger composition: analytics only consumes normalized receipts and route aliases.
import {windowReceipts,claudeEnvironment} from './codex/api-usage-report.js';
import type {UsageWindow} from './api-usage-history.js';
export {usageTimezone} from './codex/usage-time.js';
export function usageEnvironments(route:string){
  return ['provider:'+route,claudeEnvironment(route),...(route==='native'?['native']:[])];
}
export function* usageReceipts(w:UsageWindow,onGap:()=>void){
  for(const engine of ['codex','claude'] as const){
    for(const row of windowReceipts(w,engine,onGap))yield {engine,row};
  }
}

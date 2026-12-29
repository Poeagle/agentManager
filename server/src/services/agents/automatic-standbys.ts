import {isAdmin} from '../../auth.js';
import {getDb} from '../../db/index.js';
import {agentDocsAllowed} from '../agent-docs.js';
import {inspectSendGuard, sendGuardPolicy} from '../conversation-send-guard.js';
import {userHasPermission} from '../rbac.js';
import {canUseSessionEnvironment} from './environment-access.js';
import {agentDescriptors, getAgent, type AgentSession} from './index.js';
import {sessionAgentContext} from './session.js';

// Only renew one recent candidate per opted-in engine. A foreground hint and
// a send will join the same reservation, even if its handshake is still running.
export async function warmAutomaticSwitches(signal: AbortSignal) {
  const policy = sendGuardPolicy();
  if (!policy.enabled || !policy.rules.some(r => r.action === 'brief' || r.action === 'new')) return;
  const recent = getDb().prepare(`SELECT id, project_id, created_by_user_id, agent_id, cli_type,
      native_session_id, agent_environment_id, agent_session_host, status, mode
    FROM sessions WHERE COALESCE(agent_id,cli_type)=? AND status IN ('running','detached')
      AND mode='session' AND COALESCE(agent_session_host,'managed')='managed' AND parent_session_id IS NULL
      AND project_id IS NOT NULL AND created_by_user_id IS NOT NULL AND native_session_id IS NOT NULL
      AND COALESCE(private_knowledge_state,'')!='isolated'
    ORDER BY updated_at DESC, id LIMIT 3`);
  await Promise.all(agentDescriptors().map(async ({id}) => {
    const {lifecycle} = getAgent(id);
    if (!lifecycle.warmOnAutomaticSwitch || !lifecycle.warmFresh) return;
    for (const session of recent.all(id) as AgentSession[]) {
      if (signal.aborted) return;
      const owner = session.created_by_user_id!;
      try {
        if (!isAdmin(owner) || !userHasPermission(owner,'agent_api','write') ||
            !agentDocsAllowed(session,'write') || !canUseSessionEnvironment(session,owner)) continue;
        const guard = await inspectSendGuard(session, owner, null, {...policy, reminder_enabled:false});
        if (!guard.can_new || guard.idle_minutes === null || guard.idle_minutes > 24 * 60 ||
            (guard.required_action !== 'brief' && guard.required_action !== 'new')) continue;
        if (signal.aborted) return;
        await lifecycle.warmFresh(sessionAgentContext(session,{actorUserId:owner}), 'automatic');
        return;
      } catch {
        // Missing local history or a revoked binding must not block other agents.
      }
    }
  }));
}

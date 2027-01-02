import { setImmediate } from 'node:timers/promises';
import { nanoid } from 'nanoid';
import { rmdirSync } from 'node:fs';
import { tabStoragePath } from '../../tab-storage.js';
import { join } from 'node:path';
import type { AgentContext, IdleLaunch, IdleLaunchScope, ModelPreference } from '../types.js';
import type { Runtime } from './runtime.js';

export const standbyLifetimeMs = 150_000;

interface Slot {
  sessionId: string;
  creation: boolean;
  controller: AbortController;
  ready: Promise<boolean>;
  runtime?: Runtime;
  timer: NodeJS.Timeout;
}

// Each blank owns a logical connection, an isolated home and a gateway. Never share
// them between an unbound creation and an existing tab's replacement.
export function stdioStandby(
  id: string,
  start: (c: AgentContext, signal: AbortSignal, preference?: ModelPreference) => Promise<Runtime>,
  discard: (c: AgentContext) => Promise<void>,
) {
  // Distinct from new-tab and same-engine fresh slots. Never reuse after a
  // source switch or across accounts, workspaces or model selections.
  const transferKey = (c: AgentContext, source: string, p: ModelPreference) => JSON.stringify([
    'transfer',c.session.id,source,c.session.created_by_user_id,c.session.project_id,c.projectPath,
    c.session.agent_environment_id,p.model,p.effort,
  ]);
  const slots = new Map<string, Slot>();
  const closing = new Set<Promise<void>>();
  const idleKey = (s: IdleLaunchScope) => JSON.stringify([
    s.userId, s.projectId, s.path, s.environment, s.preference?.model, s.preference?.effort,
  ]);
  function take(key: string) {
    const slot = slots.get(key);
    if (slot) {
      clearTimeout(slot.timer);
      slots.delete(key);
    }
    return slot;
  }
  function drop(key: string) {
    const slot = take(key);
    if (!slot) return;
    slot.controller.abort();
    const done = slot.ready.then(async () => {
      if (slot.runtime) await discard(slot.runtime.context);
      // A driver may have provisioned a writable delivery directory. Only
      // remove empty directories belonging to an unclaimed creation ID.
      if (slot.creation) {
        const path = tabStoragePath(slot.sessionId);
        try { rmdirSync(join(path, 'artifacts')); rmdirSync(path); } catch { /* absent or non-empty */ }
      }
    }).catch(() => console.warn('Unable to release unused Agent standby')).finally(() => closing.delete(done));
    closing.add(done);
  }
  function reserve(key: string, sessionId: string, creation: boolean, launch: (signal: AbortSignal) => Promise<Runtime>) {
    const current = slots.get(key);
    if (current) {
      if (!current.runtime || current.runtime.renewBlank()) {
        current.timer.refresh();
        return current.ready;
      }
      drop(key);
    }
    // Leave room for explicit creation even when several tabs are active.
    if (slots.size + closing.size >= (creation ? 4 : 3)) return Promise.resolve(false);
    const controller = new AbortController();
    const slot: Slot = {
      controller,
      sessionId,
      creation,
      timer: setTimeout(() => drop(key), standbyLifetimeMs).unref(),
      // Let the current input/switch response flush before initializing the journal.
      ready: setImmediate(undefined, {signal:controller.signal}).then(() => launch(controller.signal)).then(runtime => {
        slot.runtime = runtime;
        return !controller.signal.aborted && runtime.isBlank();
      }).catch(() => false),
    };
    slots.set(key, slot);
    void slot.ready.then(ok => { if (!ok && slots.get(key) === slot) drop(key); });
    return slot.ready;
  }
  const idlePool = {
    async warm(scope: IdleLaunchScope, count = 1, reservedId?:string) {
      if (count !== 1) return false;
      const {userId, projectId, path, environment, preference} = scope;
      const session = {id:reservedId ?? nanoid(12), project_id:projectId, created_by_user_id:userId, cli_type:id,
        agent_id:id, mode:'session', agent_environment_id:environment};
      const {agentDocsEnvironment, withStandbyHandshake} = await import('../../agent-docs.js');
      return reserve(idleKey(scope), session.id, true, signal => withStandbyHandshake(session, () =>
        start({session, actorUserId:userId, projectPath:path, nativeId:null, platformToolEnvironment:agentDocsEnvironment(session)}, signal, preference)));
    },
    claim(scope: IdleLaunchScope): IdleLaunch | undefined {
      const key = idleKey(scope);
      const slot = slots.get(key);
      if (!slot?.runtime) return;
      if (!slot.runtime.isBlank()) {
        drop(key);
        return;
      }
      take(key);
      const runtime = slot.runtime;
      let used = false;
      return {
        sessionId:slot.sessionId,
        async activate(c) {
          if (used || !runtime.activateBlank(c, scope.preference)) throw Error('预备会话已变化，请重新准备');
          used = true;
          return {nativeId:runtime.context.nativeId!, sessionHost:'managed'};
        },
        release() {
          if (used) return;
          used = true;
          const done = discard(runtime.context).catch(() => console.warn('Unable to discard unbound Agent'))
            .finally(() => closing.delete(done));
          closing.add(done);
        },
      };
    },
  };
  return {
    idlePool,
    async warmTransfer(c: AgentContext, source: string, preference: ModelPreference) {
      if (!c.session.id || !c.projectPath || !c.session.project_id || c.nativeId || c.engineTransfer) return false;
      const key = transferKey(c, source, preference);
      for (const [other, slot] of slots) {
        if (slot.sessionId === c.session.id && other !== key && other.startsWith('["transfer",')) drop(other);
      }
      return reserve(key,c.session.id,false,signal => start(c,signal,preference));
    },
    async warmFresh(c: AgentContext, preference: ModelPreference) {
      const {session, nativeId, actorUserId, projectPath} = c;
      if (!nativeId || !projectPath || !actorUserId || actorUserId !== session.created_by_user_id ||
          !session.id || !session.project_id || session.mode !== 'session' || session.parent_session_id ||
          session.private_knowledge_state === 'isolated') return;
      const {agentDocsAllowed, agentDocsEnvironment} = await import('../../agent-docs.js');
      if (!agentDocsAllowed(session, 'write')) return;
      await reserve(nativeId, session.id, false, signal => start({
        session, actorUserId, nativeId:null, projectPath, platformToolEnvironment:agentDocsEnvironment(session),
      }, signal, preference));
    },
    async fresh(c: AgentContext, preference?: ModelPreference) {
      const source = c.engineTransfer?.sourceNativeId;
      const slot = source && preference ? take(transferKey(c, source, preference)) : c.nativeId && take(c.nativeId);
      if (!slot) return;
      await slot.ready;
      if (!slot.runtime) return;
      let activated = false;
      try {
        activated = slot.runtime.activateBlank(c, preference);
        if (activated) return slot.runtime;
      } finally {
        if (!activated) await discard(slot.runtime.context);
      }
    },
    drop,
    async close() {
      for (const key of slots.keys()) drop(key);
      await Promise.all([...closing]);
    },
  };
}

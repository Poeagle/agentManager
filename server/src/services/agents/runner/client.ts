import { nanoid } from 'nanoid';
import { agentDescriptors, getAgent } from '../index.js';
import { withStandbyHandshake } from '../../agent-docs.js';
import { sharedAgentStream } from '../stream-hub.js';
import { setRemoteModelLinks, type ModelLink } from '../model-gateway.js';
import type { AgentAdapter, AgentContext, AgentRuntime, IdleLaunch } from '../types.js';
import { methods } from './protocol.js';
import { RunnerTransport } from './transport.js';

// The Web service keeps authorization, history, management and fan-out.
// Each live adapter (including its standby pool) has exactly one owner.
export function remoteAdapter(adapter: AgentAdapter, transport: RunnerTransport): AgentAdapter {
  const agent = adapter.descriptor.id;
  const result = { ...adapter };
  for (const method of methods) {
    const [group, name] = method.split('.');
    const key = group as keyof AgentAdapter;
    const port = result[key];
    if (!port || !(name in port)) continue;
    Object.assign(result, {
      [group]: {
        ...port,
        [name]: (context: AgentContext, ...args: unknown[]) => {
          return transport.call({ agent, op: method, context, args });
        },
      },
    });
  }
  const watch = (op: 'runtime' | 'children') => (context: AgentContext, changed: () => void) => {
    let timer: NodeJS.Timeout;
    const subscribe = () =>
      transport.watch({ agent, op, context, args: [] }, changed, () => {
        timer = setTimeout(() => {
          stop = subscribe();
          changed();
        }, 2000).unref();
      });
    let stop = subscribe();
    return () => {
      clearTimeout(timer);
      stop();
    };
  };
  const live = new Map<string, AgentRuntime['state']>();
  const binding = (s: AgentContext['session'], native: string | null) =>
    JSON.stringify([s.id, s.created_by_user_id, s.agent_environment_id, native]);
  result.runtime = {
    ...result.runtime,
    subscribe: watch('runtime'),
    liveExecution: (s, native) => live.get(binding(s, native)),
    // A settled file index cannot exclude a turn still running on the host.
    indexedExecution: undefined,
  };
  if (result.nativeChildren) result.nativeChildren = { ...result.nativeChildren, subscribe: watch('children') };
  result.stream = sharedAgentStream({
    scope: adapter.stream.scope,
    observe(context, emit) {
      const key = binding(context.session, context.nativeId);
      const stop = transport.watch(
        { agent, op: 'observe', context, args: [] },
        ({ frame }) => {
          if (!frame) return;
          const state = frame.type === 'snapshot' ? frame : frame.type === 'patch' ? frame.state : undefined;
          if (state?.busy) live.set(key, state.interactions?.length ? 'waiting_for_input' : 'running');
          else if (state || frame.type === 'unavailable') live.delete(key);
          emit(frame);
        },
        () => emit({ type: 'unavailable', reason: '正在重新连接 Agent 宿主', reconnect: true }),
      );
      return Object.assign(
        () => {
          live.delete(key);
          stop();
        },
        { respond: stop.respond },
      );
    },
  });
  result.lifecycle = { ...result.lifecycle, drainForShutdown: undefined, hasActiveTurns: undefined };
  if (adapter.lifecycle.warmInput) {
    result.lifecycle.warmInput = (context, check) =>
      transport.call<void>({ agent, op: 'warmInput', context, args: [] }, check);
  }
  if (adapter.launch.idlePool)
    result.launch = {
      ...result.launch,
      idlePool: {
        warm(scope, count = 1) {
          const id = nanoid(12);
          return withStandbyHandshake(
            { id, project_id: scope.projectId, created_by_user_id: scope.userId, cli_type: agent },
            () => transport.call<boolean>({ agent, op: 'warm', args: [scope, count, id] }),
          );
        },
        async claim(scope) {
          const sessionId = await transport.call<string | undefined>({ agent, op: 'claim', args: [scope] });
          if (!sessionId) return;
          return {
            sessionId,
            activate: (context) => transport.call({ agent, op: 'activate', context, args: [] }),
            release: () => void transport.call({ agent, op: 'release', args: [sessionId] }).catch(() => {}),
          } satisfies IdleLaunch;
        },
      },
    };
  return result;
}

export function installRunner(logger: import('fastify').FastifyBaseLogger) {
  const transport = new RunnerTransport(undefined, ({ fields, message }) => logger.info(fields, message));
  const adapters = agentDescriptors()
    .map(({ id }) => getAgent(id))
    .filter((a) => a.lifecycle.hasActiveTurns);
  for (const adapter of adapters) Object.assign(adapter, remoteAdapter(adapter, transport));
  setRemoteModelLinks(() => transport.call<ModelLink[]>({ agent: '', op: 'links', args: [] }));
  return () => transport.close();
}

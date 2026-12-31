import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Session } from '../lib/api';
import { EnvironmentDiagnostic } from './EnvironmentDiagnostic';
import { environmentSelector, type AgentDescriptor } from '../lib/agents';

type RequestedModel = { provider: string; model: string; effort: string };

export function ConversationEnvironmentSelector({
  agent, phoneTarget,
  sessionId, busy, active = true, beforeTransfer, onWorkingChange, onTransferred, requested, onRequestHandled, nativeId, currentModel, currentEffort,
}: {
  phoneTarget?: HTMLElement;
  agent: AgentDescriptor; sessionId: string; busy: boolean; active?: boolean; onTransferred?: () => void;
  beforeTransfer?: () => Promise<string>; onWorkingChange?: (working: boolean) => void;
  requested?: RequestedModel; onRequestHandled?: () => void;
  nativeId?: string | null; currentModel?: string | null; currentEffort?: string | null;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['session-environments', sessionId],
    queryFn: () => api.sessionEnvironments.forSession(sessionId),
    enabled: active,
    retry: false,
    staleTime: 30_000,
  });
  const [target, setTarget] = useState('');
  const [error, setError] = useState('');
  const transferring = useRef(false);
  const providerSelector = environmentSelector(agent) === 'provider';

  const transfer = useCallback(async (environmentId: string, selection?: RequestedModel) => {
    if (busy || transferring.current) return;
    transferring.current = true;
    onWorkingChange?.(true);
    setTarget(environmentId);
    setError('');

    try {
      const catalog = await client.fetchQuery({
        queryKey: ['session-environment-models', sessionId, environmentId],
        queryFn: async ({ signal }) => {
          const snapshot = await api.sessionEnvironments.sessionModels(sessionId, environmentId, signal);
          if (snapshot.models.length || snapshot.state==='ready') return snapshot;
          // Shared Keys may never have a background snapshot. Only probe the explicitly chosen target.
          const result = await api.sessionEnvironments.sessionPreflight(sessionId, environmentId, signal);
          if (!result.ok) throw Error(result.checks.find(check => !check.ok)?.message || '目标账号预检失败。');
          return { ...snapshot, models: result.models ?? [] };
        },
        staleTime: query => query.state.data?.models.length ? 30_000 : 0,
        retry: false,
      });
      if (!catalog.models.length) throw Error('目标环境未返回可用模型，请检查模型配置。');
      const model = selection
        ? catalog.models.find(item => item.model === selection.model && item.provider === selection.provider)
        : catalog.models.find(item => item.model === currentModel)
          ?? catalog.models.find(item => item.model === catalog.default_model)
          ?? catalog.models[0];
      if (!model) throw Error('目标账号当前不支持所选模型。');
      const requestedEffort = selection?.effort ?? currentEffort;
      const effort = model.efforts.find(option => option.value === requestedEffort)?.value
        ?? model.efforts.find(option => option.value === model.defaultEffort)?.value
        ?? model.efforts[0]?.value ?? '';
      const expectedNativeId = await beforeTransfer?.() ?? nativeId;
      const { session } = await api.sessionEnvironments.transfer(sessionId, {
        environment_id: environmentId, model: model.model, effort: agent.capabilities.effort ? effort : '',
        ...(!providerSelector && model.provider && { provider: model.provider }),
        ...(expectedNativeId && { expected_native_id: expectedNativeId }),
      });

      const environmentKey = ['session-environments', sessionId];
      void client.cancelQueries({ queryKey: environmentKey, exact: true });
      client.setQueryData<typeof query.data>(environmentKey, data => data ? { ...data, current: environmentId } : data);
      const sessionKeys = [['sessions'], ...(session?.project_id ? [['project-sessions', session.project_id]] : [])];
      if (session) {
        for (const queryKey of sessionKeys) {
          void client.cancelQueries({ queryKey, exact: true });
          client.setQueryData<{ sessions: Session[] }>(queryKey, data => data ? {
            ...data, sessions: data.sessions.map(row => row.id === sessionId ? session : row),
          } : data);
        }
      }
      for (const queryKey of [...sessionKeys, environmentKey, ['conversation-controls', sessionId], ['conversation', sessionId]]) {
        void client.invalidateQueries({ queryKey, exact: true });
      }
      window.dispatchEvent(new CustomEvent('agentmanager:environment-transferred', { detail: { sessionId } }));
      onTransferred?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '切换失败，原会话已保留');
    } finally {
      transferring.current = false;
      onWorkingChange?.(false);
      setTarget('');
    }
  }, [agent.capabilities.effort, beforeTransfer, busy, client, currentEffort, currentModel, providerSelector, nativeId, onTransferred, onWorkingChange, sessionId]);

  useEffect(() => {
    if (!active || !requested || !query.data || busy || transferring.current) return;
    onRequestHandled?.();
    const destination = query.data.environments.find(e => e.kind === 'provider' && e.provider === requested.provider)
      ?? query.data.environments.find(e => e.kind === 'native');
    if (!destination?.can_control || destination.enabled === false) {
      setError('目标模型服务尚未授权，请联系管理员');
      return;
    }
    void transfer(destination.id, requested);
  }, [active, busy, onRequestHandled, query.data, requested, transfer]);

  if (!query.data) return phoneTarget && query.isError
    ? createPortal(<button type="button" className="phone-account-choice" disabled={query.isFetching}
        onClick={() => void query.refetch()}>重试加载{providerSelector ? '服务' : '账号'}</button>, phoneTarget)
    : null;
  const { current } = query.data;
  const environments = query.data.environments.filter(environment => environment.can_control || environment.id === current);
  const canSwitch = environments.some(environment => environment.id !== current && environment.can_control && environment.enabled !== false);
  const destination = environments.find(environment => environment.id === target);
  const currentName = environments.find(environment => environment.id === current)?.name ?? '当前环境不可用';
  const choice = <label className={phoneTarget ? 'phone-account-choice' : 'conversation-control-select'}>
      <span>{phoneTarget ? currentName : providerSelector ? 'Provider' : '账号'}</span>
      <select aria-label={`选择 ${agent.label} ${providerSelector ? 'Provider' : '账号环境'}`}
        disabled={busy || !!target || !canSwitch} value={phoneTarget ? current : target || current}
        onChange={event => void transfer(event.target.value)}>
        {!environments.some(environment => environment.id === current) && <option value={current} disabled>当前环境不可用</option>}
        {environments.map(environment => <option key={environment.id} value={environment.id}
          disabled={!environment.can_control || environment.enabled === false}>{environment.name}</option>)}
      </select>
      {!phoneTarget && <ChevronDown size={12} />}
    </label>;
  if (phoneTarget) return <>
    {createPortal(choice, phoneTarget)}
    {destination && <div className="phone-model-notice" role="status">正在切换到 {destination.name}…</div>}
    {error && <div className="phone-model-notice" role="alert">
      <EnvironmentDiagnostic message={error} />
      <button type="button" onClick={() => setError('')}>关闭</button>
    </div>}
  </>;
  return <>
    {choice}
    {destination && <span role="status">正在切换到 {destination.name}…</span>}
    {error && <span className="min-w-0 max-w-full" role="alert"><EnvironmentDiagnostic message={error} /></span>}
  </>;
}

import { getDb } from '../../../db/index.js';
import { readAgentManagement, updateAgentManagement } from '../management-store.js';
import type { AgentManagementPort, AgentManagementState, AgentProviderState } from '../types.js';
import type { ModelSource } from './provider.js';

// The source ID doubles as the link ID within one adapter. A link cannot be
// redirected, and contains neither a credential nor a copy of the model list.
export function linkedProviders(agent: string, owner: ModelSource) {
  const prefix = 'linked:' + agent + ':';
  const original = (id: string) => (id.startsWith(prefix) ? owner.bindingFor(id.slice(prefix.length)) : id);
  function list(user: string, choices = owner.choices(user)) {
    const options = new Map(choices.map((p) => [p.id, p]));
    return readAgentManagement(agent).providers.flatMap((link) => {
      const item = options.get(owner.bindingFor(link.id));
      if (!item || link.kind !== 'shared_api' || !link.enabled) return [];
      return [{ link, item }];
    });
  }
  const source: ModelSource = {
    ...owner,
    choices(user) {
      const choices = owner.choices(user);
      return [
        ...choices,
        ...list(user, choices).map(({ link, item }) => ({ ...item, id: prefix + link.id, name: link.name })),
      ];
    },
    removed(id) {
      if (id.startsWith(prefix) && !readAgentManagement(agent).providers.some((p) => prefix + p.id === id))
        return true;
      return owner.removed(original(id));
    },
    route: (id) => owner.route(original(id)),
  };
  function management(base: AgentManagementState): Partial<AgentManagementPort> {
    const inspect: AgentManagementPort['inspect'] = async (_force, user) => {
      const providers: AgentProviderState[] = user
        ? list(user).map(({ link, item }) => ({
            id: link.id,
            name: link.name,
            kind: 'shared_api',
            managed: true,
            enabled: true,
            models: item.models,
            defaultModel: item.defaultModel,
            status: 'ready',
            statusText: '已关联 ' + item.name,
            authentication: { status: 'authenticated', method: '共享 API', mode: 'api' },
            fields: [
              { key: 'source', label: '来源 Provider', type: 'text', value: item.name, readOnly: true },
            ],
          }))
        : [];
      return { ...base, providers, checkedAt: new Date().toISOString() };
    };
    function requireSource(id: string, user?: string) {
      if (!user || !owner.choices(user).some((p) => p.id === owner.bindingFor(id)))
        throw Object.assign(Error('来源 Provider 不可用或未授权'), { statusCode: 403 });
    }
    return {
      inspect,
      sharedApi: owner.sharedApi,
      catalogProviders: () => [],
      createProvider: async (input, user) => {
        const id = input.id,
          name = typeof input.name === 'string' ? input.name.trim() : '';
        if (
          input.kind !== 'shared_api' ||
          typeof id !== 'string' ||
          !id ||
          !name ||
          name.length > 80 ||
          /[\u0000-\u001f]/.test(name) ||
          Object.keys(input).some((key) => !['id', 'name', 'kind'].includes(key))
        )
          throw Error('请仅提供共享类型、来源 ID 和名称');
        requireSource(id, user);
        updateAgentManagement(agent, (current) => {
          if (
            current.providers.some((p) => p.id === id || p.name === name) ||
            owner.choices(user!).some((p) => p.name === name)
          )
            throw Object.assign(Error('此来源已关联或名称已存在'), { statusCode: 409 });
          current.providers.push({ id, name, kind: 'shared_api', enabled: true, fields: {} });
          return current;
        });
        return inspect(false, user);
      },
      deleteProvider: async (id, user) => {
        requireSource(id, user);
        updateAgentManagement(agent, (current) => {
          if (!current.providers.some((p) => p.id === id))
            throw Object.assign(Error('关联不存在'), { statusCode: 404 });
          if (
            getDb()
              .prepare(
                "SELECT 1 FROM sessions WHERE agent_environment_id=? AND status IN ('pending','launching','running','detached','released') LIMIT 1",
              )
              .get(prefix + id)
          )
            throw Object.assign(Error('仍有 agent 使用此关联，请先关闭'), { statusCode: 409 });
          return { ...current, providers: current.providers.filter((p) => p.id !== id) };
        });
        return inspect(false, user);
      },
    };
  }
  return { source, management };
}

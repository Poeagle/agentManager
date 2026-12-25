import type { FastifyInstance } from 'fastify';
import {deniedFeature,featureRequirement,type FeatureLimits} from './feature-permissions.js';
import { getAgentApiContract } from '../routes/agent.js';
import { agentDocsDispatcherPaths } from './agent-docs-mcp.js';
import { platformApiExtras } from './platform-ai/api-registry.js';
import { dashboardOperations, type OperationTransport } from './agent-docs-operations.js';
import { grantsAllow, type PermissionGrants, type PermissionKey, type PermissionLevel } from './rbac.js';

type Access = 'tab' | 'platform' | 'public' | 'user' | 'internal';
type Grant = readonly [PermissionKey, PermissionLevel];
type Definition = ReturnType<typeof getAgentApiContract>['endpoints'][number] | typeof platformApiExtras[number] | {
  method: string; path: string; category: string; description: string;
};
type Entry = {
  endpoint: Definition & { endpoint_id: string; access: Access; invoke?: true; transport: OperationTransport; parameters?: string };
  grant?: Grant;
};

const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const ignored = new Set(['a', 'an', 'and', 'api', 'for', 'id', 'of', 'the', 'to', 'with']);

// Han bigrams let agents use short phrases without relying on the Node ICU dictionary.
function terms(text: string): string[] {
  const words = normalize(text).match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
  return [...new Set(words.flatMap(word => {
    if (/^\p{Script=Han}{2,}$/u.test(word)) {
      const chars = [...word];
      return chars.slice(1).map((char, index) => chars[index] + char);
    }
    if (ignored.has(word)) return [];
    return [word.replace(/([a-z]{3,})s$/, '$1')];
  }))];
}

/** Index documented, registered operations once. Check live grants on each lookup. */
export function buildAgentDocsApiSearch(app: FastifyInstance) {
  const contract = getAgentApiContract();
  const catalog = new Map<string, Entry>();
  const postings = new Map<string, Map<Entry, number>>();

  const definitions = new Map<string, Definition>();
  for (const definition of [...contract.endpoints, ...platformApiExtras]) {
    const id = `${definition.method} ${definition.path.split('?')[0]}`;
    if (!definitions.has(id)) definitions.set(id, definition);
  }
  for (const [id, operation] of dashboardOperations) {
    if (definitions.has(id)) continue;
    const split = id.indexOf(' ');
    definitions.set(id, { method: id.slice(0, split), path: id.slice(split + 1),
      category: operation.category, description: operation.description });
  }

  for (const [endpoint_id, definition] of definitions) {
    const { method, category, description } = definition;
    const path = definition.path.split('?')[0];
    const registered = app.platformAiApiRegistry?.get(`${method === 'WS' ? 'GET' : method} ${path}`);
    if (!registered) continue;
    const operation = dashboardOperations.get(endpoint_id);
    const keywords = [...('keywords' in definition ? definition.keywords : []), operation?.description ?? ''].join(' ');
    const tab = path.startsWith('/api/agent-docs/') || /^\/api\/skills\/tab(?:\/|$)/.test(path);
    const transport = operation?.transport ?? (tab ? 'tab' : path === '/api/health' ? 'public' : 'json');
    const access: Access = ['json', 'http', 'socket', 'secret'].includes(transport) ? 'platform' : transport as Access;
    let grant: Grant | undefined;
    if (tab) {
      grant = ('userPermission' in definition ? definition.userPermission : undefined)
        ?? ['agent_api', method === 'GET' || agentDocsDispatcherPaths.has(path) ? 'read' : 'write'];
    }
    if (path.startsWith('/api/diagrams/')) grant = ['agent_api',method === 'GET' ? 'read' : 'write'];
    if (path === '/api/users' && method === 'GET') grant = ['users', 'read'];
    if (path === '/api/rbac/roles' && method === 'GET') grant = ['roles', 'read'];

    const entry: Entry = { endpoint: { ...definition, path, endpoint_id, access, transport,
      ...(transport === 'json' && { invoke: true }),
      ...(operation?.parameters && { parameters: operation.parameters }),
    }, ...(grant && { grant }) };
    catalog.set(normalize(endpoint_id), entry);

    const weighted = new Map<string, number>();
    for (const [text, weight] of [[description, 1], [category, 2], [endpoint_id, 3], [keywords, 6]] as const) {
      for (const term of terms(text)) weighted.set(term, weight);
    }
    for (const [term, weight] of weighted) {
      const matches = postings.get(term) ?? new Map<Entry, number>();
      matches.set(entry, weight);
      postings.set(term, matches);
    }
  }

  const visible = (entry: Entry, grants: PermissionGrants, limits:FeatureLimits) => {
    if (entry.grant && !grantsAllow(grants,...entry.grant)) return false;
    const {method,path} = entry.endpoint;
    if (path==='/api/rbac/users/:id/features' && (!grantsAllow(grants,'users','read') || !grantsAllow(grants,'roles',method==='GET'?'read':'write'))) return false;
    const {features,level} = featureRequirement(method,path);
    return !deniedFeature(limits,[...features,'agent_docs'],level);
  };
  const summarize = ({ endpoint }: Entry) => ({
    endpoint_id: endpoint.endpoint_id, category: endpoint.category,
    description: endpoint.description.length > 160 ? endpoint.description.slice(0, 157) + '…' : endpoint.description,
    access: endpoint.access,
    ...(endpoint.invoke && { invoke: true }),
    ...(!['tab', 'json'].includes(endpoint.transport) && { transport: endpoint.transport }),
  });

  return {
    version: contract.version,
    endpointIds: new Set([...catalog.values()].map(({ endpoint }) =>
      `${endpoint.method === 'WS' ? 'GET' : endpoint.method} ${endpoint.path}`)),
    list(grants: PermissionGrants, limits:FeatureLimits={}) {
      return [...catalog.values()].filter(entry => entry.endpoint.access !== 'internal' && visible(entry, grants, limits)).map(summarize);
    },
    describe(id: string, grants: PermissionGrants, limits:FeatureLimits={}) {
      const entry = catalog.get(normalize(id));
      return entry && visible(entry, grants, limits) ? entry.endpoint : undefined;
    },
    search(query: string, grants: PermissionGrants, limit: number, method?: string, limits:FeatureLimits={}, scope:(item:{endpoint_id:string})=>boolean=()=>true) {
      const allowed = (entry: Entry) => entry.endpoint.access !== 'internal' && (!method || entry.endpoint.method === method) && visible(entry, grants, limits) && scope(entry.endpoint);
      const exact = catalog.get(normalize(query));
      if (exact) return allowed(exact) ? [summarize(exact)] : [];
      // Session cleanup mentions schedules as a side effect, never as the target.
      const scheduleOnly = /定时任务|定时程序|计划任务/.test(query) && !/会话|标签页|关闭前|agent|session/i.test(query);
      // Matching the schedule noun alone is insufficient to suggest deleting it.
      const wantsDelete = method === 'DELETE' || /删除|移除|清除|delete|remove/i.test(query);
      const tokens = terms(query.replace(/正在运行的|正在执行的/g, ''));
      const candidates = new Map<Entry, { entry: Entry; hits: number; score: number }>();
      for (const token of tokens) {
        for (const [entry, weight] of postings.get(token) ?? []) {
          const match = candidates.get(entry) ?? { entry, hits: 0, score: 0 };
          match.hits++;
          match.score += weight;
          candidates.set(entry, match);
        }
      }
      const minimum = Math.max(1, Math.ceil(tokens.length / 2));
      return [...candidates.values()]
        .filter(({ entry, hits }) => hits >= minimum && allowed(entry) &&
          !(scheduleOnly && (entry.endpoint.method === 'DELETE' && (!wantsDelete || entry.endpoint.category !== 'Scheduled tasks') ||
            entry.endpoint.path.endsWith('/delete'))))
        .sort((a, b) => b.hits - a.hits || b.score - a.score || a.entry.endpoint.endpoint_id.localeCompare(b.entry.endpoint.endpoint_id))
        .slice(0, limit)
        .map(({ entry }) => summarize(entry));
    },
  };
}

import type { FastifyInstance } from 'fastify';
import { apiKeyRoutePermission } from '../auth.js';
import { getAgentApiContract } from '../routes/agent.js';
import { agentDocsInvokePath, agentDocsMcpPath } from './agent-docs-mcp.js';
import { documentedCommandRestriction, platformApiExtras } from './platform-ai/api-registry.js';
import { grantsAllow, type PermissionGrants, type PermissionKey, type PermissionLevel } from './rbac.js';

type Access = 'tab' | 'platform' | 'public' | 'user';
type Grant = [PermissionKey, PermissionLevel];
type Definition = ReturnType<typeof getAgentApiContract>['endpoints'][number] | typeof platformApiExtras[number];
type Entry = {
  endpoint: Definition & { endpoint_id: string; access: Access; invoke?: true };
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

  for (const definition of [...contract.endpoints, ...platformApiExtras]) {
    const { method, category, description } = definition;
    const keywords = 'keywords' in definition ? definition.keywords.join(' ') : '';
    const path = definition.path.split('?')[0];
    const endpoint_id = `${method} ${path}`;
    const registered = app.platformAiApiRegistry?.get(`${method === 'WS' ? 'GET' : method} ${path}`);
    if (!registered || catalog.has(normalize(endpoint_id))) continue;

    let access: Access = 'platform';
    let grant: Grant | null;
    if (path.startsWith('/api/agent-docs/') || /^\/api\/skills\/tab(?:\/|$)/.test(path)) {
      access = 'tab';
      grant = ['agent_api', method === 'GET' || path === agentDocsMcpPath || path === agentDocsInvokePath ? 'read' : 'write'];
    } else if ('userPermission' in definition && definition.userPermission) {
      access = 'user';
      grant = [...definition.userPermission];
    } else if (path === '/api/health') {
      access = 'public';
      grant = null;
    } else if (category === 'Authentication' && 'public' in definition && definition.public) {
      access = 'user';
      grant = null;
    } else {
      grant = method === 'WS' ? ['agent_api', 'write'] : apiKeyRoutePermission(method, path);
      if (path === '/api/rbac/me') grant = ['agent_api', 'read'];
      if (!grant) continue;
    }

    const invoke = access === 'platform' && method !== 'WS' && !path.includes('*') &&
      (registered.callable || registered.restriction === documentedCommandRestriction);
    const entry: Entry = { endpoint: { ...definition, endpoint_id, access, ...(invoke ? { invoke: true } : {}) }, ...(grant && { grant }) };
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

  const visible = (entry: Entry, grants: PermissionGrants) => !entry.grant || grantsAllow(grants, ...entry.grant);
  const summarize = ({ endpoint }: Entry) => ({
    endpoint_id: endpoint.endpoint_id, category: endpoint.category,
    description: endpoint.description.length > 160 ? endpoint.description.slice(0, 157) + '…' : endpoint.description,
    access: endpoint.access,
    ...(endpoint.invoke && { invoke: true }),
  });

  return {
    version: contract.version,
    describe(id: string, grants: PermissionGrants) {
      const entry = catalog.get(normalize(id));
      return entry && visible(entry, grants) ? entry.endpoint : undefined;
    },
    search(query: string, grants: PermissionGrants, limit: number, method?: string) {
      const allowed = (entry: Entry) => (!method || entry.endpoint.method === method) && visible(entry, grants);
      const exact = catalog.get(normalize(query));
      if (exact) return allowed(exact) ? [summarize(exact)] : [];
      const tokens = terms(query);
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
        .filter(({ entry, hits }) => hits >= minimum && allowed(entry))
        .sort((a, b) => b.hits - a.hits || b.score - a.score || a.entry.endpoint.endpoint_id.localeCompare(b.entry.endpoint.endpoint_id))
        .slice(0, limit)
        .map(({ entry }) => summarize(entry));
    },
  };
}

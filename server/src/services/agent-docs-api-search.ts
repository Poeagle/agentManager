import type { FastifyInstance } from 'fastify';
import {routeDenial,type FeatureLimits} from './feature-permissions.js';
import { jsonInputs, jsonOutput } from './agent-docs-json-contracts.js';
import { getAgentApiContract } from '../routes/agent.js';
import { agentDocsDispatcherPaths } from './agent-docs-mcp.js';
import { platformApiExtras } from './platform-ai/api-registry.js';
import { dashboardOperations, privateStartupEndpoints, type OperationTransport } from './agent-docs-operations.js';
import { grantsAllow, type PermissionGrants, type PermissionKey, type PermissionLevel } from './rbac.js';

type Access = 'tab' | 'platform' | 'public' | 'user' | 'internal';
type Grant = readonly [PermissionKey, PermissionLevel];
type Definition = ReturnType<typeof getAgentApiContract>['endpoints'][number] | typeof platformApiExtras[number] | {
  method: string; path: string; category: string; description: string; resource: string; operations: readonly string[];
};
type Entry = {
  endpoint: Definition & { endpoint_id: string; access: Access; invoke?: true; transport: OperationTransport; parameters?: string };
  json?: {request:ReturnType<typeof jsonInputs>;output:ReturnType<typeof jsonOutput>};
  grant?: Grant;
  phrases: Set<string>;
};

const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const intentText = (text: string) => normalize(text).replace(/待办/g,'任务').replace(/正在运行的|正在执行的/g,'');
// Compare whole keyword sets before partial matches, independent of word order.
const phraseKey = (text:string) => terms(text).sort().join(' ');
const ignored = new Set(['a', 'an', 'and', 'api', 'for', 'id', 'of', 'the', 'to', 'with']);

// Han bigrams let agents use short phrases without relying on the Node ICU dictionary.
function terms(text: string): string[] {
  const words = intentText(text).match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
  return [...new Set(words.flatMap(word => {
    if (/^\p{Script=Han}{2,}$/u.test(word)) {
      const chars = [...word];
      return chars.slice(1).map((char, index) => chars[index] + char);
    }
    if (ignored.has(word)) return [];
    return [word.replace(/([a-z]{3,})s$/, '$1')];
  }))];
}

type Selector = { resource?: string; operation?: string; method?: string; offset: number; limit: number };
type Scope = (item: { endpoint_id: string }) => boolean;

export function apiPathParameters(path: string) {
  return [...path.matchAll(/:([A-Za-z_][A-Za-z_0-9]*)/g)].map(match => match[1]);
}

// Fastify plugins share the completed route registry, never a user or permission snapshot.
const indexes = new WeakMap<NonNullable<FastifyInstance['platformAiApiRegistry']>, ReturnType<typeof indexOperations>>();
export function buildAgentDocsApiSearch(app: FastifyInstance) {
  const registry = app.platformAiApiRegistry;
  if (!registry) return indexOperations(app);
  const cached = indexes.get(registry);
  if (cached) return cached;
  const index = indexOperations(app);
  indexes.set(registry,index);
  return index;
}

function indexOperations(app: FastifyInstance) {
  const contract = getAgentApiContract();
  const catalog = new Map<string, Entry>();
  const resources = new Map<string, Entry[]>();
  const postings = new Map<string, Map<Entry, number>>();

  const definitions = new Map<string, Definition>();
  for (const definition of [...contract.endpoints, ...platformApiExtras]) {
    const id = `${definition.method} ${definition.path.split('?')[0]}`;
    if (!definitions.has(id)) definitions.set(id, definition);
  }
  for (const [id, operation] of dashboardOperations) {
    if (!operation.capability) {
      if (!definitions.has(id)) throw new Error('Missing API definition for '+id);
      continue;
    }
    if (definitions.has(id)) throw new Error('Duplicate API definition for '+id);
    const [resource, action] = operation.capability.split('.');
    const split = id.indexOf(' ');
    definitions.set(id, { method: id.slice(0, split), path: id.slice(split + 1), resource, operations: [action],
      category: operation.category, description: operation.description });
  }

  const creation = definitions.get('POST /api/scheduled-tasks');
  const schedule = creation && 'request' in creation ? creation.request : undefined;
  const actions = new Map<string,Entry>();
  for (const [endpoint_id, definition] of definitions) {
    const { method, category, description } = definition;
    const path = definition.path.split('?')[0];
    const registered = app.platformAiApiRegistry?.has(`${method === 'WS' ? 'GET' : method} ${path}`);
    if (!registered) continue;
    const operation = dashboardOperations.get(endpoint_id);
    const phrases = new Set([...('keywords' in definition ? definition.keywords : []), operation?.description ?? ''].map(intentText));
    const keywords = [...phrases].join(' ');
    const tab = path.startsWith('/api/agent-docs/') || /^\/api\/skills\/tab(?:\/|$)/.test(path);
    const transport = operation?.transport ?? (tab ? 'tab' : path === '/api/health' ? 'public' : 'json');
    const access: Access = ['json', 'http', 'socket', 'secret'].includes(transport) ? 'platform' : transport as Access;
    let grant: Grant | undefined;
    if (tab) {
      grant = ('userPermission' in definition ? definition.userPermission : undefined)
        ?? ['agent_api', method === 'GET' || agentDocsDispatcherPaths.has(path) ? 'read' : 'write'];
    }
    if (path.startsWith('/api/settings/agent-programs')) grant = ['settings', method === 'GET' ? 'read' : 'write'];
    if (path === '/api/tasks' || path === '/api/tasks/:id') grant = ['agent_api',method === 'GET' ? 'read' : 'write'];
    if (path.startsWith('/api/diagrams/')) grant = ['agent_api',method === 'GET' ? 'read' : 'write'];
    if (path === '/api/agent-docs/projects' && method==='GET') grant = undefined;
    if (path === '/api/rbac/roles' && method === 'GET') grant = ['roles', 'read'];

    const entry: Entry = { phrases:new Set([...phrases].map(phraseKey)), endpoint: { ...definition, path, endpoint_id, access, transport,
      ...(transport === 'json' && { invoke: true as const }),
      ...(operation?.parameters && { parameters: operation.parameters }),
    }, ...(grant && { grant }) };
    if (transport==='json') entry.json = {
      output:jsonOutput(endpoint_id),
      request:jsonInputs(endpoint_id,apiPathParameters(path),'request' in definition ? definition.request : undefined,schedule),
    };
    catalog.set(normalize(endpoint_id), entry);
    if (access !== 'internal') {
      const group = resources.get(definition.resource) ?? [];
      for (const op of definition.operations) {
        const key = definition.resource+'.'+op;
        if (actions.has(key)) throw new Error('Ambiguous API operation for '+endpoint_id);
        actions.set(key,entry);
      }
      group.push(entry);
      resources.set(definition.resource, group);
    }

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
    if (privateStartupEndpoints.has(entry.endpoint.endpoint_id)) return false;
    if (entry.grant && !grantsAllow(grants,...entry.grant)) return false;
    const {method,path} = entry.endpoint;
    if (path==='/api/rbac/users/:id/features' && (!grantsAllow(grants,'users','read') || !grantsAllow(grants,'roles',method==='GET'?'read':'write'))) return false;
    return !routeDenial(method,path,{grants,limits},true);
  };
  const summarize = ({ endpoint }: Entry) => ({
    endpoint_id: endpoint.endpoint_id, resource: endpoint.resource, operations: endpoint.operations,
    description: endpoint.description.length > 84 ? endpoint.description.slice(0, 81) + '…' : endpoint.description,
    access: endpoint.access,
    ...(endpoint.invoke && { invoke: true }),
    ...(!['tab', 'json'].includes(endpoint.transport) && { transport: endpoint.transport }),
  });

  // One exact lookup supplies the contract, including the chosen variant's fixed arguments.
  const describe = ({endpoint,json}: Entry, operation?: string) => {
    const {operation_inputs, ...detail} = endpoint as Entry['endpoint'] & {
      operation_inputs?: Record<string, {body: Record<string, unknown>}>;
    };
    if (!json) return {...detail, invoke:undefined, call: undefined};
    const preset = operation && operation_inputs?.[operation];
    const path_params = apiPathParameters(endpoint.path);
    return {...detail, invoke:true as const, ...json, ...(preset && {
      request:jsonInputs(endpoint.endpoint_id,path_params,{},undefined),
      description:'Set enabled to '+preset.body.enabled+' for future runs. Omit body. Active runs are unaffected.',
    }), call: {path_params, request_id_required:endpoint.method !== 'GET', ...preset}};
  };
  const allowed = (grants: PermissionGrants, limits: FeatureLimits, scope: Scope, method?: string) =>
    (entry: Entry) => entry.endpoint.access !== 'internal' && (!method || entry.endpoint.method === method)
      && visible(entry, grants, limits) && scope(entry.endpoint);
  const names = [...resources.keys()].sort();
  for (const group of resources.values()) group.sort((a,b) => a.endpoint.operations[0].localeCompare(b.endpoint.operations[0]));
  return {
    version: contract.version,
    discover({resource, operation, method, offset, limit}: Selector, grants: PermissionGrants, limits: FeatureLimits = {}, scope: Scope = () => true) {
      const permitted = allowed(grants, limits, scope, method);
      // Apply authorization before paging, including resource names and continuation hints.
      const page = <T>(rows: T[]) => ({
        items: rows.slice(offset, offset + limit), next_offset: offset + limit < rows.length ? offset + limit : null,
      });
      if (!resource) {
        const {items, next_offset} = page(names.filter(name => resources.get(name)!.some(permitted)));
        return {resources: items, next_offset};
      }
      const exact = operation ? actions.get(resource+'.'+operation) : undefined;
      const candidates = operation ? (exact ? [exact] : []) : resources.get(resource) ?? [];
      const {items, next_offset} = page(candidates.filter(permitted));
      return {endpoints: items.map(entry => operation ? describe(entry, operation) : summarize(entry)), next_offset};
    },
    endpointIds: new Set([...catalog.values()].map(({ endpoint }) =>
      `${endpoint.method === 'WS' ? 'GET' : endpoint.method} ${endpoint.path}`)),
    list(grants: PermissionGrants, limits:FeatureLimits={}) {
      return [...catalog.values()].filter(entry => entry.endpoint.access !== 'internal' && visible(entry, grants, limits)).map(summarize);
    },
    resolve(resource: string, operation: string, grants: PermissionGrants, limits: FeatureLimits) {
      const entry = actions.get(resource+'.'+operation);
      return entry && visible(entry, grants, limits) ? describe(entry, operation) : undefined;
    },
    describe(id: string, grants: PermissionGrants, limits:FeatureLimits={}) {
      const entry = catalog.get(normalize(id));
      return entry && visible(entry, grants, limits) ? describe(entry) : undefined;
    },
    search(query: string, grants: PermissionGrants, limit: number, method = 'GET', limits: FeatureLimits = {}, scope: Scope = () => true) {
      const permitted = allowed(grants, limits, scope, method);
      const exact = catalog.get(normalize(query));
      if (exact) return permitted(exact) ? [summarize(exact)] : [];
      if (/^(get|post|patch|put|delete|ws)\s+\/api\//i.test(query.trim())) return [];
      const tokens = terms(query);
      const key = tokens.sort().join(' ');
      const candidates = new Map<Entry, { entry: Entry; hits: number; score: number }>();
      for (const token of tokens) {
        for (const [entry, weight] of postings.get(token) ?? []) {
          const match = candidates.get(entry) ?? { entry, hits: 0, score: 0 };
          match.hits++;
          match.score += weight;
          candidates.set(entry, match);
        }
      }
      // Keyword lookup is auxiliary. It never infers a write from the user's wording.
      const minimum = Math.max(1, Math.min(2, Math.ceil(tokens.length / 2)));
      return [...candidates.values()]
        .filter(({entry, hits}) => hits >= minimum && permitted(entry)
          && (entry.endpoint.method !== 'POST' || !entry.endpoint.operations.some(action => ['close','delete'].includes(action))
            || entry.phrases.has(key)))
        .sort((a, b) => Number(b.entry.phrases.has(key)) - Number(a.entry.phrases.has(key))
          || b.hits - a.hits || b.score - a.score
          || Number(b.entry.endpoint.operations[0] === 'list') - Number(a.entry.endpoint.operations[0] === 'list')
          || a.entry.endpoint.endpoint_id.localeCompare(b.entry.endpoint.endpoint_id))
        .filter((item, _, rows) => !rows[0].entry.phrases.has(key) || item.entry.phrases.has(key))
        .slice(0, limit)
        .map(({ entry }) => summarize(entry));
    },
  };
}

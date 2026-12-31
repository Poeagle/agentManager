import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerApiRoutes, registerApiWebsocket } from '../src/routes/index.js';
import { registerStartupRoutes } from '../src/startup-routes.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import { buildAgentDocsApiSearch } from '../src/services/agent-docs-api-search.js';
import { createTestDatabase } from './helpers/database.js';
import { getAgentApiContract } from '../src/routes/agent.js';
import { platformInvocation } from '../src/routes/agent-docs-inputs.js';

it('checks built-in Skill links, commands, examples and workflow migrations offline', () => {
  execFileSync('python3', ['-B', join(import.meta.dirname, 'builtin_skills.py')], { timeout: 15_000 });
});

it('rejects stale acceptance evidence and unsafe workflow traces offline', () => {
  execFileSync('python3', ['-B', join(import.meta.dirname, 'workflow_acceptance.py')], { timeout: 20_000 });
}, 25_000);

it('validates published MCP and call-api examples against the platform invocation schema', async ({onTestFinished}) => {
  const database=createTestDatabase(), app=Fastify();
  onTestFinished(async () => {
    try { await app.close(); } finally { database.cleanup(); }
  });
  installPlatformApiRegistry(app);
  registerStartupRoutes(app,async()=>{ throw new Error('unexpected restart'); });
  await registerApiWebsocket(app);
  await registerApiRoutes(app);
  await app.ready();
  const catalog=buildAgentDocsApiSearch(app);
  const grants={agent_api:'write',users:'write',roles:'write',settings:'read'} as const;
  const refs = join(import.meta.dirname, '../src/data/agent-skills/agent-docs/references');
  const checked = new Set<string>();
  const definitions = new Map(getAgentApiContract().endpoints.map(e=>[e.method+' '+e.path.split('?')[0],e]));
  for (const file of readdirSync(refs).filter(name => name.endsWith('.md'))) {
    const source = readFileSync(join(refs, file), 'utf8');
    expect(source,file).not.toMatch(/\bplatform_(?:capabilities|request)\b/);
    for (const [, kind, body] of source.matchAll(/^```(json|sh)\n([\s\S]*?)^```/gm)) {
      const mcp = kind === 'json';
      const examples = mcp ? [body] : Array.from(body.matchAll(/platform_api\.py call-api <<'JSON'.*\n([\s\S]*?)\nJSON\b/g), m => m[1]);
      for (const example of examples) {
        const { action, ...args } = JSON.parse(example);
        if (mcp && !args.endpoint_id && action!=='call') continue;
        const byId = args.endpoint_id !== undefined;
        const label = file + ' ' + (args.endpoint_id ?? args.resource+'.'+args.operation);
        if (byId) {
          expect(args.resource,label).toBeUndefined();
          expect(args.operation,label).toBeUndefined();
        }
        const entry = byId ? catalog.describe(args.endpoint_id,grants)
          : catalog.resolve(args.resource,args.operation,grants,{});
        expect(entry?.invoke,label).toBe(true);
        const id = entry!.endpoint_id;
        checked.add(id);
        expect.soft(action, label).toBe(mcp ? 'call' : undefined);
        expect.soft(platformInvocation.safeParse(args).success, label).toBe(true);
        const read = entry!.method === 'GET';
        const contract=entry as unknown as {request:Record<string,{in:string;required:boolean}>;output:{fields:string[]}};
        for(const location of ['query','body','path_params']){
          for(const key of Object.keys(args[location]??{})){
            expect.soft(contract.request[key]?.in,label+' '+key).toBe(location);
          }
        }
        for(const key of args.select??[]) expect.soft(contract.output.fields,label).toContain(key.split('.')[0]);
        expect.soft(args.request_id !== undefined, label).toBe(!read);
        if (read) expect.soft(args.body, label).toBeUndefined();
        if (read && id.startsWith('GET /api/scheduled-tasks/')) {
          const endpoint=definitions.get(id);
          expect(endpoint,label).toBeDefined();
          for (const [key,field] of Object.entries(endpoint?.request ?? {})) {
            if (field?.required) expect(args.query,label).toHaveProperty(key);
          }
        }
        const params = Array.from(id.matchAll(/:(\w+)/g), m => m[1]);
        expect.soft(Object.keys(args.path_params ?? {}).sort(), label).toEqual(params.sort());
      }
    }
  }
  expect([...checked]).toEqual(expect.arrayContaining([
    'GET /api/projects/:id','GET /api/tasks','PATCH /api/tasks/:id','GET /api/scheduled-tasks/agent-quota','GET /api/scheduled-tasks/codex-models',
    'PUT /api/agent-management/:agentId/providers/:providerId', 'GET /api/files/stat',
    'POST /api/sessions/:id/resume', 'POST /api/diagrams/render',
  ]));
});

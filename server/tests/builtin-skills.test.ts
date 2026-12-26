import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { getAgentApiContract } from '../src/routes/agent.js';
import { platformInvocation } from '../src/routes/agent-docs-inputs.js';

it('checks built-in Skill links, commands, examples and workflow migrations offline', () => {
  execFileSync('python3', ['-B', join(import.meta.dirname, 'builtin_skills.py')], { timeout: 15_000 });
});

it('rejects stale acceptance evidence and unsafe workflow traces offline', () => {
  execFileSync('python3', ['-B', join(import.meta.dirname, 'workflow_acceptance.py')], { timeout: 20_000 });
}, 25_000);

it('validates published MCP and call-api examples against the platform invocation schema', () => {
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
        if (mcp && !args.endpoint_id) continue;
        const label = file + ' ' + args.endpoint_id;
        checked.add(args.endpoint_id);
        expect.soft(action, label).toBe(mcp ? 'call' : undefined);
        expect.soft(platformInvocation.safeParse(args).success, label).toBe(true);
        const read = args.endpoint_id.startsWith('GET ');
        expect.soft(args.request_id !== undefined, label).toBe(!read);
        if (read) expect.soft(args.body, label).toBeUndefined();
        if (read && args.endpoint_id.startsWith('GET /api/scheduled-tasks/')) {
          const endpoint=definitions.get(args.endpoint_id);
          expect(endpoint,label).toBeDefined();
          for (const [key,field] of Object.entries(endpoint?.request ?? {})) {
            if (field?.required) expect(args.query,label).toHaveProperty(key);
          }
        }
        const params = Array.from(String(args.endpoint_id).matchAll(/:(\w+)/g), m => m[1]);
        expect.soft(Object.keys(args.path_params ?? {}).sort(), label).toEqual(params.sort());
      }
    }
  }
  expect([...checked]).toEqual(expect.arrayContaining([
    'GET /api/tasks','GET /api/scheduled-tasks/agent-quota','GET /api/scheduled-tasks/codex-models',
    'PUT /api/agent-management/:agentId/providers/:providerId', 'GET /api/files/stat',
    'POST /api/sessions/:id/resume', 'POST /api/diagrams/render',
  ]));
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

test('dev verification checks live behavior even when health stays green', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'verify-dev-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/verify-dev.mjs');
  const version = '3.9.7';
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'server/src/routes'), { recursive: true });
  copyFileSync(new URL('../verify-dev.mjs', import.meta.url), script);
  writeFileSync(join(root, 'server/src/routes/agent.ts'), "  version: '" + version + "',");

  let scenario;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = data => res.end(JSON.stringify(data));
    if (url.pathname === '/api/health') {
      assert.equal(req.headers.authorization, undefined);
      return send({ status: scenario === 'unhealthy' ? 'stopping' : 'running' });
    }
    assert.equal(req.headers.authorization, 'Bearer test-session');
    if (scenario === 'denied') {
      res.writeHead(403);
      return send({ error: 'private response' });
    }
    if (url.pathname === '/api/agent-docs/invoke') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { endpoint_id, query } = JSON.parse(body);
      assert.match(endpoint_id, /^GET \/api\/files\/(stat|read)$/);
      assert.equal(query.path, join(root, 'package.json'));
      const read = endpoint_id.endsWith('/read');
      return send({ data: {
        version: scenario === 'old files' ? undefined : read && scenario === 'changed' ? 'v2' : 'v1',
        content: read ? 'private response' : undefined,
      } });
    }
    assert.equal(req.method, 'GET');
    assert.equal(url.pathname, '/api/agent-docs/apis');
    if (url.searchParams.get('resource') === 'scheduled_task') {
      assert.equal(url.searchParams.get('operation'), 'pause');
      const endpoint = {endpoint_id:'PATCH /api/scheduled-tasks/:id', invoke:true,
        call:{path_params:['id'],request_id_required:true,body:{enabled:scenario === 'wrong preset'}}};
      return send({catalog_version:version,endpoints:scenario === 'ambiguous' ? [endpoint,endpoint] : [endpoint]});
    }
    const id = url.searchParams.get('endpoint_id');
    const description = scenario === 'old program' && id.startsWith('PATCH') ? '' : 'Set platform_api:true';
    return send({
      catalog_version: scenario === 'old catalog' ? '0.0.0' : version,
      endpoint: { endpoint_id: id, description, request: { program: { description } } },
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const run = () => promisify(execFile)(process.execPath, [script], {
    env: {
      AGENT_MANAGER_COLLABORATION_URL: 'http://127.0.0.1:' + server.address().port + '/api/agent-docs',
      AGENT_MANAGER_COLLABORATION_SESSION: 'test-session',
    },
  });
  for (const [state, message] of [
    ['unhealthy', /health/], ['old files', /version/], ['changed', /version/], ['old catalog', /0\.0\.0/],
    ['old program', /PATCH.*platform_api/], ['denied', /403/], ['wrong preset', /scheduled_task.pause/], ['ambiguous', /scheduled_task.pause/],
  ]) {
    scenario = state;
    await assert.rejects(run(), error => {
      assert.equal(error.code, 1);
      if (state !== 'unhealthy') assert.match(error.stdout, /health running/);
      assert.match(error.stderr, message);
      assert.doesNotMatch(error.stdout + error.stderr, /private response|test-session/);
      return true;
    });
  }
  scenario = 'reloaded';
  const { stdout } = await run();
  assert.ok(stdout.includes(version));
  assert.doesNotMatch(stdout, /private response|test-session/);
});

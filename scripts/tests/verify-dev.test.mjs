import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { renameSync, readFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createSourceRevision } from '../../server/scripts/dev-source.mjs';

test('dev verification checks live behavior even when health stays green', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'verify-dev-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/verify-dev.mjs');
  const version = '3.9.7';
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'server/src/routes'), { recursive: true });
  copyFileSync(new URL('../verify-dev.mjs', import.meta.url), script);
  mkdirSync(join(root, 'server/scripts'));
  copyFileSync(new URL('../../server/scripts/dev-source.mjs', import.meta.url), join(root, 'server/scripts/dev-source.mjs'));
  writeFileSync(join(root, 'server/package.json'), '{}');
  writeFileSync(join(root, 'server/src/routes/agent.ts'), "  version: '" + version + "',");

  const revision = createSourceRevision(join(root, 'server'))();
  let scenario;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = data => res.end(JSON.stringify(data));
    if (url.pathname === '/api/health') {
      assert.equal(req.headers.authorization, undefined);
      return send({ status: scenario === 'unhealthy' ? 'stopping' : 'running',
        dev_revision: scenario === 'stale same version' ? 'b'.repeat(64) : revision,
      });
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
    ['unhealthy', /health/], ['stale same version', /dev_revision/], ['old files', /version/], ['changed', /version/], ['old catalog', /0\.0\.0/],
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

test('dev supervisor waits for active work and observes repeated atomic replacements', async t => {
  const {setTimeout:delay}=await import('node:timers/promises');
  const {fileURLToPath}=await import('node:url');
  const root=mkdtempSync(fileURLToPath(new URL('../../server/.dev-reload-',import.meta.url)));
  let child, closed;
  t.after(async()=>{
    if(child){child.kill('SIGTERM');await closed;}
    rmSync(root,{recursive:true,force:true});
  });
  mkdirSync(join(root,'src'));
  mkdirSync(join(root,'scripts'));
  for(const file of ['scripts/dev-source.mjs','scripts/dev-watch.mjs','src/dev-reload.ts'])
    copyFileSync(new URL('../../server/'+file,import.meta.url),join(root,file));
  writeFileSync(join(root,'package.json'),'{"type":"module"}');
  const replace=(catalog,field)=>{
    writeFileSync(join(root,'stage'), 'export const data='+JSON.stringify({catalog,field}));
    renameSync(join(root,'stage'),join(root,'src/route.ts'));
  };
  replace(1,'initial');
  writeFileSync(join(root,'src/index.ts'),`
    import Fastify from 'fastify';
    import {writeFileSync,existsSync} from 'node:fs';
    import {registerDevReload} from './dev-reload.js';
    import {data} from './route.js';
    const app=Fastify();
    registerDevReload(app,()=>!existsSync('busy'), async()=>{await app.close();process.exit(0);});
    app.get('/probe',async()=>({...data,pid:process.pid,revision:process.env.AGENTMANAGER_DEV_REVISION}));
    const url=await app.listen({host:'127.0.0.1',port:0});
    writeFileSync('ready',url);
  `);
  child=spawn(process.execPath,['scripts/dev-watch.mjs'],{cwd:root,stdio:['ignore','pipe','inherit']});
  child.stdout.resume();
  closed=once(child,'exit');
  const revision=createSourceRevision(root);
  const read=()=>fetch(readFileSync(join(root,'ready'),'utf8')+'/probe',{signal:AbortSignal.timeout(1000)}).then(r=>r.json());
  async function waitFor(catalog,field){
    const expected=revision();
    for(let n=0;n<150;n++){
      try{
        const data=await read();
        if(data.field===field){
          assert.equal(data.catalog,catalog);
          assert.equal(data.revision,expected);
          return data.pid;
        }
      }catch(e){if(e.code==='ERR_ASSERTION') throw e;}
      await delay(150);
    }
    assert.fail('missing '+field);
  }
  const initial=await waitFor(1,'initial');
  writeFileSync(join(root,'busy'),'1');
  replace(1,'same-version');
  await delay(3200);
  assert.equal((await read()).pid,initial);
  rmSync(join(root,'busy'));
  const next=await waitFor(1,'same-version');
  replace(2,'new-version');
  const final=await waitFor(2,'new-version');
  assert.equal(new Set([initial,next,final]).size,3);
  t.diagnostic('isolated backend PIDs '+[initial,next,final].join(' -> '));
});

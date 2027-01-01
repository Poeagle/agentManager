import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative} from 'node:path';
import {test} from 'node:test';
import {runE2e} from '../run-e2e.mjs';
import {createE2eWorkspace} from '../e2e-workspace.mjs';

const modules={
 '':'node_modules/@playwright/test/cli.js',
 server:'node_modules/tsx/dist/cli.mjs',
 dashboard:'node_modules/vite/bin/vite.js',
};
function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'agentmanager-e2e-bootstrap-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const install=workspace=>{
  const path=join(directory,workspace,modules[workspace]);
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,'');
 };
 return {directory,install};
}

test('installs missing lockfile dependencies with dev packages and runs the locked browser',async t=>{
 const {directory,install}=fixture(t),calls=[];
 const result=await runE2e(['e2e/codex-environments.spec.ts'],{directory,execute(_command,args,cwd){
  const workspace=relative(directory,cwd);
  if(args.includes('ci')){
   assert.ok(args.includes('--include=dev'));
   calls.push(`npm:${workspace}`);
   install(workspace);
  }else{
   assert.equal(args[0],join(directory,modules['']));
   calls.push(args.slice(1).join(' '));
  }
  return 0;
 }});
 assert.equal(result,0);
 assert.deepEqual(calls,['npm:','npm:server','npm:dashboard','install chromium','test e2e/codex-environments.spec.ts']);
});

test('lists tests using the local CLI without provisioning a browser or starting servers',async t=>{
 const {directory,install}=fixture(t);
 install('');
 const calls=[];
 const result=await runE2e(['--list'],{directory,execute(command,args){calls.push([command,...args]);return 0;}});
 assert.equal(result,0);
 assert.deepEqual(calls,[[process.execPath,join(directory,modules['']),'test','--list']]);
});

test('explains how to replace dashboard dependencies linked outside the worktree', {
  skip: process.platform === 'win32',
}, async t => {
  const { directory, install } = fixture(t);
  install('');
  install('server');
  const external = fixture(t);
  external.install('dashboard');
  const dashboard = join(directory, 'dashboard');
  mkdirSync(dashboard);
  symlinkSync(join(external.directory, 'dashboard', 'node_modules'), join(dashboard, 'node_modules'), 'dir');

  await assert.rejects(runE2e(['e2e/mermaid-rendering.spec.ts'], {
    directory,
    execute() { assert.fail('must check dashboard dependencies before running Playwright'); },
  }), /dashboard\/node_modules is a symbolic link.*npm run install:dashboard/s);
});

test('returns dependency installation failures before running Playwright',async t=>{
 const {directory}=fixture(t);
 const calls=[];
 const result=await runE2e([],{directory,execute(_command,args){calls.push(args);return 17;}});
 assert.equal(result,17);
 assert.equal(calls.length,1);
 assert.ok(calls[0].includes('--include=dev'));
});


test('owns isolated fixtures and refuses a second browser server in the same worktree', t => {
  const { directory } = fixture(t);
  const repo = join(directory, 'repo');
  const outerTemp = join(directory, 'temp');
  mkdirSync(repo);
  mkdirSync(join(outerTemp, '.git'), { recursive: true });
  const workspace = createE2eWorkspace(repo, outerTemp);
  t.after(() => {
    if (existsSync(workspace.scratch)) workspace.cleanup();
  });
  writeFileSync(join(workspace.testRoot, 'existing-fixture'), 'keep');
  assert.equal(realpathSync(dirname(workspace.scratch)), realpathSync(outerTemp));
  assert.throws(() => createE2eWorkspace(repo, outerTemp), /already reserved/);
  assert.ok(existsSync(join(workspace.testRoot, 'existing-fixture')));
  workspace.cleanup();
  assert.ok(!existsSync(workspace.testRoot));
  assert.ok(!existsSync(workspace.scratch));
});

test('uses external scratch even when inherited TMPDIR is inside a Git worktree', { skip: process.platform === 'win32' }, t => {
  const { directory } = fixture(t);
  const repo = join(directory, 'repo');
  const innerTemp = join(repo, 'temp');
  mkdirSync(innerTemp, { recursive: true });
  writeFileSync(join(repo, '.git'), 'gitdir: /fixture');
  const workspace = createE2eWorkspace(repo, innerTemp);
  t.after(workspace.cleanup);
  assert.ok(!workspace.scratch.startsWith(repo + '/'));
  assert.ok(existsSync(workspace.scratch));
});


test('lets the supervised worker finish shutdown before removing its workspace', {
  skip: process.platform === 'win32', timeout: 8_000,
}, async t => {
  const { directory } = fixture(t);
  const entry = join(directory, 'supervised.mjs');
  const result = join(directory, 'shutdown-result');
  const supervise = new URL('../e2e-process.mjs', import.meta.url).href;
  const workspace = new URL('../e2e-workspace.mjs', import.meta.url).href;
  writeFileSync(entry, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { superviseE2eProcess } from ${JSON.stringify(supervise)};
    import { createE2eWorkspace } from ${JSON.stringify(workspace)};
    const root = ${JSON.stringify(directory)};
    if (process.send) {
      process.once('disconnect', () => process.exit(1));
      const [fixtureRoot, scratch] = process.argv.slice(2);
      process.once('SIGTERM', () => {
        writeFileSync(join(fixtureRoot, 'shutdown-checkpoint'), 'checkpointed');
        writeFileSync(join(root, 'shutdown-result'), scratch);
        process.exit(0);
      });
      console.log('ready');
    } else {
      const fixture = createE2eWorkspace(root);
      process.once('exit', fixture.cleanup);
      superviseE2eProcess(process.argv[1], [fixture.testRoot, fixture.scratch]);
    }
  `);
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  });
  const [ready] = await once(child.stdout, 'data');
  assert.equal(String(ready).trim(), 'ready');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  const scratch = readFileSync(result, 'utf8');
  assert.ok(!existsSync(scratch));
  assert.ok(!existsSync(join(directory, '.test-data', 'e2e')));
});

test('only accepts EPERM for an empty worker group', {skip: process.platform === 'win32'}, async () => {
  const { finishGroup } = await import('../e2e-process.mjs');
  const denied = () => { throw Object.assign(new Error('kill EPERM'), {code:'EPERM'}); };
  await finishGroup(123, denied, () => false);
  let checks = 0;
  await finishGroup(123, denied, () => ++checks === 1);
  assert.equal(checks, 2);
  await assert.rejects(finishGroup(123, denied, () => true), /EPERM/);
  await assert.rejects(finishGroup(123, denied, () => { throw new Error('ps failed'); }), /ps failed/);
});

test('fails a passing browser run when supervisor cleanup is incomplete', async t => {
  const {directory, install} = fixture(t);
  Object.keys(modules).forEach(install);
  let marker;
  const result = await runE2e([], {directory, execute(command, args, cwd, env) {
    if (args.includes('test') && env?.E2E_CLEANUP_DIR) {
      marker = join(env.E2E_CLEANUP_DIR, 'worker-123');
      writeFileSync(marker, '');
    }
    return 0;
  }});
  assert.equal(result, 1);
  assert.ok(marker && !existsSync(dirname(marker)));
});

test('install commands refuse linked dashboard dependencies before cleaning any tree', {
  skip: process.platform === 'win32',
}, async t => {
  const { directory, install } = fixture(t);
  const live = fixture(t);
  live.install('dashboard');
  install('');
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  mkdirSync(join(directory, 'scripts'));
  copyFileSync(new URL('../check-dependency-dirs.mjs', import.meta.url), join(directory, 'scripts/check-dependency-dirs.mjs'));
  for (const workspace of ['', 'server', 'dashboard']) {
    const cwd = join(directory, workspace);
    mkdirSync(cwd, { recursive: true });
    const pkg = { name: workspace || 'root', version: '1.0.0' };
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(workspace ? pkg : { ...pkg, scripts }));
    writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }));
  }
  symlinkSync(join(live.directory, 'dashboard/node_modules'), join(directory, 'dashboard/node_modules'), 'dir');
  for (const command of ['install:all', 'install:dashboard']) {
    const child = spawn('npm', ['run', command], {
      cwd: directory, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, npm_config_offline: 'true', npm_config_cache: join(directory, 'cache') },
    });
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    const [code] = await once(child, 'close');
    assert.ok(existsSync(join(live.directory, 'dashboard', modules.dashboard)), 'live Vite was deleted');
    assert.ok(existsSync(join(directory, modules[''])), 'root was cleaned before dashboard was checked');
    assert.equal(code, 1);
    assert.match(error, /dashboard\/node_modules.*link/i);
  }
});

test('E2E never auto-installs into linked or dangling dependency directories', {
  skip: process.platform === 'win32',
}, async t => {
  for (const workspace of ['', 'server', 'dashboard']) {
    const { directory } = fixture(t);
    const live = fixture(t);
    const cwd = join(directory, workspace);
    mkdirSync(cwd, { recursive: true });
    if (workspace !== 'dashboard') mkdirSync(join(live.directory, 'node_modules'));
    symlinkSync(join(live.directory, 'node_modules'), join(cwd, 'node_modules'), 'dir');
    await assert.rejects(runE2e(workspace ? [] : ['--list'], {
      directory,
      execute() { assert.fail('installation started before checking all dependency paths'); },
    }), /node_modules.*link/i);
  }
});

import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

async function resolveConfig(port: string, command: 'serve' | 'build' = 'serve', cacheDir?: string, mode = 'development') {
  const env = { ...process.env, VITE_PORT: port };
  delete env.VITE_CACHE_DIR;
  if (cacheDir !== undefined) env.VITE_CACHE_DIR = cacheDir;
  // Load Vite in Node, not jsdom: esbuild's typed arrays must share a realm.
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { loadConfigFromFile } from 'vite';
    const { config } = await loadConfigFromFile({ command: '${command}', mode: '${mode}' });
    process.stdout.write(JSON.stringify({
      cacheDir: config.cacheDir, server: { port: config.server.port, watch: config.server.watch, hmr: config.server.hmr },
      resolve: config.resolve, optimizeDeps: config.optimizeDeps,
    }));
  `], { cwd: process.cwd(), env, encoding: 'utf8' }));
}

it('isolates dependency caches between live development, browser tests and builds', async () => {
  const live = await resolveConfig('42011');
  const browserTests = await resolveConfig('43111');
  const build = await resolveConfig('42011', 'build');
  expect(new Set([live.cacheDir, browserTests.cacheDir, build.cacheDir]).size).toBe(3);
  expect(live.server?.port).toBe(42011);
  expect(browserTests.server?.port).toBe(43111);
});

it('serves browser fixtures without source watches or hot updates', async () => {
  const fixture = await resolveConfig('43111', 'serve', undefined, 'e2e');
  expect(fixture.server).toMatchObject({ watch: null, hmr: false });
  const live = await resolveConfig('42011');
  expect(live.server.watch).not.toBeNull();
  expect(live.server.hmr).not.toBe(false);
});

it('honors an explicit cache directory for a dedicated UI process', async () => {
  const configured = await resolveConfig('43111', 'serve', '.test-data/vite-fixture');
  expect(configured.cacheDir).toBe('.test-data/vite-fixture');
});

it('deduplicates React and prebundles the lazy Markdown editor with the renderer', async () => {
  const resolved = await resolveConfig('42011');
  expect(resolved.resolve?.dedupe).toEqual(expect.arrayContaining(['react', 'react-dom']));
  expect(resolved.optimizeDeps?.include).toEqual(expect.arrayContaining([
    'react', 'react-dom/client', 'react/jsx-runtime', '@tiptap/react', '@tiptap/starter-kit', '@tiptap/markdown',
  ]));
});

async function runDevServerTest(scenario: string) {
  const workspace = await mkdtemp(join(await realpath(tmpdir()), 'vite-watch-'));
  const script = `
    import assert from 'node:assert/strict';
    import { mkdir, truncate, unlink, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { createServer, loadConfigFromFile } from 'vite';

    async function waitFor(check, message) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await check()) return;
        await delay(25);
      }
      throw new Error(message);
    }

    const workspace = process.argv[1];
    let vite;
    try {
      const root = join(workspace, 'dashboard');
      const shared = join(workspace, 'server', 'src', 'shared');
      await mkdir(root);
      await mkdir(shared, { recursive: true });

      async function startServer(optimizeDeps = { noDiscovery: true, include: [] }) {
        const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' });
        vite = await createServer({
          ...config, configFile: false, root, logLevel: 'silent', cacheDir: join(root, '.vite'),
          optimizeDeps,
          server: { watch: config.server.watch, middlewareMode: true, ws: false, fs: { allow: [workspace] } },
        });
      }
      ${scenario}
    } finally {
      await vite?.close();
    }
  `;
  try {
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, workspace], {
      cwd: process.cwd(), timeout: 12000,
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

it.each(['restart', 'lockfile update'])('serves a new import after removing a cached package (%s)', async (change) => {
  await runDevServerTest(`
      const modules = join(root, 'node_modules');
      const entry = join(root, 'entry.ts');
      const optimize = { entries: ['entry.ts'], include: [] };
      for (const name of ['old-lib', 'new-lib']) {
        const dir = join(modules, name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
        await writeFile(join(dir, 'index.js'), "export const value = '" + name + "';");
      }
      // Vite reuses the optimizer cache if npm's hidden lockfile hasn't changed.
      await writeFile(join(modules, '.package-lock.json'), '{}');
      const lockfile = join(root, 'package-lock.json');
      await writeFile(lockfile, '{}');
      async function readDependency() {
        const { code } = await vite.transformRequest('/entry.ts');
        const url = code.match(/from "([^"]+)"/)[1];
        assert.match(url, /deps.*[?]v=/);
        return (await vite.transformRequest(url)).code;
      }
      await writeFile(entry, "import { value } from 'old-lib'; console.log(value);");
      await startServer(optimize);
      assert.match(await readDependency(), /old-lib/);
      const restart = ${change === 'restart'};
      if (restart) await vite.close();
      await unlink(join(modules, 'old-lib', 'index.js'));
      await writeFile(entry, "import { value } from 'new-lib'; console.log(value);");
      if (restart) {
        await startServer(optimize);
      } else {
        const previous = vite.environments.client;
        await writeFile(lockfile, JSON.stringify({ dependencies: { 'new-lib': {} } }));
        await waitFor(() => vite.environments.client !== previous, 'Vite kept the stale dependency cache');
      }
      assert.match(await readDependency(), /new-lib/);

      // A healthy cache should still be reusable on the next startup.
      await vite.close();
      await startServer(optimize);
      assert.ok(!vite.config.optimizeDeps.force);
      assert.match(await readDependency(), /new-lib/);
  `);
}, 15000);

it('detects recreated shared modules and serves their new exports in a running dev server', async () => {
  await runDevServerTest(`
      const importer = join(root, 'entry.ts');
      const dependency = join(shared, 'conversation-context.ts');
      await writeFile(importer, "export { existing } from '../server/src/shared/conversation-context';");
      await writeFile(dependency, 'export function existing() {}');
      await startServer();

      const readImporter = () => vite.transformRequest('/entry.ts');
      const dependencyUrl = result => result.code.match(/from "([^"]+)"/)[1];
      const watched = () => (vite.watcher.getWatched()[shared] ?? []).includes('conversation-context.ts');
      const oldUrl = dependencyUrl(await readImporter());
      const original = await vite.transformRequest(oldUrl);
      assert.match(original.code, /function existing/);
      assert.doesNotMatch(original.code, /function added/);
      await waitFor(watched, 'Vite never watched the shared module');

      await unlink(dependency);
      await waitFor(() => !watched(), 'Vite missed removal of the shared module');
      await writeFile(dependency, 'export function existing() {}\\nexport function added() {}');
      await waitFor(watched, 'Vite missed recreation of the shared module');
      await writeFile(importer, "export { existing, added } from '../server/src/shared/conversation-context';");

      await waitFor(async () => {
        const updated = await readImporter();
        const url = dependencyUrl(updated);
        if (!updated.code.includes('added') || url === oldUrl) return false;
        return (await vite.transformRequest(url)).code.includes('function added');
      }, 'The updated importer still points to a stale shared module');
    `);
}, 15000);

it('keeps serving the editor export during a short truncate-and-rewrite', async () => {
  await runDevServerTest(`
      const file = join(root, 'ProgramEditor.tsx');
      await writeFile(file, 'export function ProgramEditor() { return "before"; }');
      await startServer();

      const readEditor = async () => (await vite.transformRequest('/ProgramEditor.tsx')).code;
      assert.match(await readEditor(), /export function ProgramEditor/);
      await waitFor(() => vite.watcher.getWatched()[root]?.includes('ProgramEditor.tsx'),
        'Vite never watched the editor');

      // A request between truncation and the final write must not cache an empty module.
      await truncate(file);
      await delay(15);
      const duringWrite = await readEditor();
      await writeFile(file, 'export function ProgramEditor() { return "after"; }');
      assert.match(duringWrite, /export function ProgramEditor/);
      await waitFor(async () => (await readEditor()).includes('after'),
        'Vite did not serve the completed edit');
      assert.match(await readEditor(), /export function ProgramEditor/);
    `);
}, 15000);

it('keeps the editable Mermaid adapter out of the cached ELK dependency', async () => {
  const config = await resolveConfig('42011');
  expect(config.optimizeDeps?.exclude).toContain('elkjs/lib/elk.bundled.js');
  expect(config.optimizeDeps?.include).toContain('elkjs/lib/elk.bundled');
});

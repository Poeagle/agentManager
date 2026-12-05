import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it.skipIf(process.platform === 'win32')('reloads the development backend when only a bundled Skill changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-skill-dev-watch-'));
  try {
    const reference = 'src/data/agent-skills/fixture/references/workflow.md';
    const skill = join(root, reference);
    await mkdir(join(root, 'src/data/agent-skills/fixture/references'), { recursive: true });
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { dev: packageJson.scripts.dev } }));
    await symlink(new URL('../node_modules', import.meta.url), join(root, 'node_modules'), 'dir');
    await writeFile(join(root, 'src/index.ts'), `
      import { readFileSync } from 'node:fs';
      console.log(readFileSync(${JSON.stringify(reference)}, 'utf8'));
      setInterval(() => {}, 60_000);
    `);
    await writeFile(skill, 'initial-skill-reference');
    const server = spawn('npm', ['run', 'dev'], {
      cwd: root,
      env: { ...process.env, CHOKIDAR_USEPOLLING: 'true' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(server, 'close');
    let output = '';
    server.stdout.on('data', chunk => { output += chunk.toString(); });
    server.stderr.on('data', chunk => { output += chunk.toString(); });
    try {
      await vi.waitFor(() => expect(output).toContain('initial-skill-reference'), { timeout: 5_000 });
      await writeFile(skill, 'updated-skill-reference');
      await vi.waitFor(() => expect(output).toContain('updated-skill-reference'), { timeout: 5_000 });
    } finally {
      if (server.pid) {
        try { process.kill(-server.pid, 'SIGTERM'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      await closed;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

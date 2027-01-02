import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it.skipIf(process.platform === 'win32')('keeps the development backend running when only a bundled Skill changes', async () => {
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
    await mkdir(join(root, 'scripts'));
    for (const file of ['dev-watch.mjs', 'dev-source.mjs']) {
      await copyFile(new URL(`../scripts/${file}`, import.meta.url), join(root, 'scripts', file));
    }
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
      await new Promise(resolve => setTimeout(resolve, 2500));
      expect(output).not.toContain('updated-skill-reference');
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

it('publishes the latest Skill contents after a burst of edits', async () => {
  const { watchBuiltinSkills } = await import('../src/services/platform-skills.js');
  const root = await mkdtemp(join(tmpdir(), 'agent-skill-refresh-'));
  const source = join(root, 'source');
  const skill = join(source, 'fixture', 'SKILL.md');
  await mkdir(join(source, 'fixture'), { recursive: true });
  const stop = watchBuiltinSkills(root, source);
  try {
    await writeFile(skill, 'first');
    await writeFile(skill, 'latest');
    await vi.waitFor(async () => {
      expect(await readFile(join(root, 'builtin/.claude/skills/fixture/SKILL.md'), 'utf8')).toBe('latest');
    });
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});

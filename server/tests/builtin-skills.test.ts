import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { it } from 'vitest';

it('checks built-in Skill links, commands, examples and workflow migrations offline', () => {
  execFileSync('python3', ['-B', join(import.meta.dirname, 'builtin_skills.py')], { timeout: 15_000 });
});

import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTestTempDirectory } from './test-temp-directory.mjs';

export function createE2eWorkspace(repoRoot, preferred) {
  const testRoot = join(repoRoot, '.test-data', 'e2e');
  mkdirSync(dirname(testRoot), { recursive: true });
  try {
    mkdirSync(testRoot, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`E2E fixture directory is already reserved at ${testRoot}. Use a separate worktree for concurrent runs.`, { cause: error });
  }

  let scratch;
  try {
    scratch = createTestTempDirectory('oa-e2e-', preferred);
  } catch (error) {
    rmSync(testRoot, { recursive: true, force: true });
    throw error;
  }

  return {
    testRoot,
    scratch,
    cleanup() {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } finally {
        rmSync(testRoot, { recursive: true, force: true });
      }
    },
  };
}

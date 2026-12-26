import { rmSync } from 'fs';
import { join } from 'path';
import { createTestTempDirectory } from '../../../scripts/test-temp-directory.mjs';
import { config } from '../../src/config.js';
import { closeDb, createEmptyDb } from '../../src/db/index.js';

export function createTestDatabase(): { dir: string; path: string; cleanup: () => void } {
  closeDb();
  // Keep test sockets below the macOS Unix-domain limit. Platform TMPDIR is
  // often deeply nested, while /tmp is the canonical short temporary root.
  const dir = createTestTempDirectory('agentmanager-test-', process.platform === 'darwin' ? '/tmp' : undefined);
  const path = join(dir, 'agentmanager.db');
  config.dbPath = path;
  createEmptyDb();
  return {
    dir,
    path,
    cleanup: () => {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

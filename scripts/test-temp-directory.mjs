import { existsSync, lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

function outsideGit(directory) {
  for (let path = directory; ; path = dirname(path)) {
    const marker = join(path, '.git');
    try {
      if (!lstatSync(marker).isDirectory() || existsSync(join(marker, 'HEAD'))) return false;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (path === dirname(path)) return true;
  }
}

export function createTestTempDirectory(prefix, preferred = tmpdir()) {
  for (const candidate of new Set([preferred, ...(process.platform === 'win32' ? [] : ['/tmp'])])) {
    if (!existsSync(candidate)) continue;
    const path = realpathSync(candidate);
    if (outsideGit(path)) return mkdtempSync(join(path, prefix));
  }
  throw new Error('Set TMPDIR to an existing directory outside Git for test attachments and sockets.');
}

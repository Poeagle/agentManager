import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// npm ci can empty a symlink target before it removes the link or runs preinstall.
export function checkDependencyDirs(directory, workspaces) {
  for (const workspace of workspaces) {
    const modules = join(workspace, 'node_modules');
    for (const path of [workspace, modules]) {
      if (!path || !lstatSync(join(directory, path), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      throw new Error(path + ' is a symbolic link. npm ci could erase dependencies in another checkout. '
        + 'Remove only a link you created, then run '
        + (workspace === 'dashboard' ? 'npm run install:dashboard' : 'npm run install:all')
        + ' in this worktree. See docs/testing.md.');
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    checkDependencyDirs(process.cwd(), process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { AgentMessage } from './agents/types.js';
import type { HistoryFile } from '../shared/history-search.js';
import { tabArtifactDirectory, tabFileDirectory, tabUserFileLocation, tabUserFile } from './tab-storage.js';

// Only retain references inside the stable agent's store. The message is not
// authority to read a path. Recheck the directory and the opened file on read.
export function messageFiles(id: string, message: AgentMessage): HistoryFile[] {
  const items =
    message.role === 'user'
      ? (message.attachments ?? [])
      : message.generated_image
        ? [{ ...message.generated_image, kind: 'image' as const }]
        : [];
  return items.slice(0, 8).flatMap((item) => {
    const file = tabUserFileLocation(item.path);
    if (!file || file.id !== id || file.kind !== (message.role === 'user' ? 'attachments' : 'artifacts')) return [];
    const path = relative(tabFileDirectory(id, file.kind), file.path).split(sep).join('/');
    if (path.length > 2048 || path.split('/').some((p) => !p || p.startsWith('.'))) return [];
    return [{ store: file.kind, path, name: item.name.slice(0, 256), kind: item.kind }];
  });
}

export async function listArtifacts(id: string, directory: string, offset: number, aborted: () => boolean) {
  const root = tabArtifactDirectory(id);
  if (!root) throw Object.assign(Error('交付物目录不可用'), { statusCode: 403 });
  const path = join(root, directory);
  const files: { name: string; path: string; size: number; modified: string }[] = [],
    directories: string[] = [];
  let index = 0;
  const entries: import('node:fs').Dirent[] = [];
  try {
    if ((await realpath(path)) !== path) throw Object.assign(Error('目录不可访问'), { statusCode: 403 });
    for await (const entry of await opendir(path)) {
      if (aborted()) break;
      if (index++ < offset) continue;
      if (index > offset + 256) break;
      if (!entry.name.startsWith('.') && !entry.isSymbolicLink()) entries.push(entry);
    }
    // Only direct entries from the validated agent directory. Check every
    // component for links, and keep filesystem concurrency and ordering bounded.
    for (let start = 0; start < entries.length && !aborted(); start += 16) {
      const batch = await Promise.all(
        entries.slice(start, start + 16).map(async (entry) => {
          const file = join(path, entry.name);
          if ((await realpath(file).catch(() => null)) !== file) return;
          if (entry.isDirectory()) return relative(root, file).split(sep).join('/');
          if (!entry.isFile()) return;
          const info = await lstat(file).catch(() => undefined);
          if (info?.isFile())
            return { path: file, name: entry.name, modified: info.mtime.toISOString(), size: info.size };
        }),
      );
      for (const item of batch) {
        if (typeof item === 'string') directories.push(item);
        else if (item) files.push(item);
      }
    }
    if (index > offset + 256) return { files, directories, next_offset: index - 1 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw Object.assign(Error('无法读取交付物目录'), { statusCode: 403 });
  }
  return { files, directories };
}

export async function readArtifact(
  id: string,
  name: string,
  offset: number,
  encoding: 'utf8' | 'base64',
  store: HistoryFile['store'] = 'artifacts',
) {
  const artifacts = tabArtifactDirectory(id);
  if (!artifacts) return;
  const root = store === 'artifacts' ? artifacts : tabFileDirectory(id, store);
  const path = join(root, name);
  const file = tabUserFile(path);
  if (file?.id !== id || file.kind !== store) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => undefined,
  );
  if (!handle) return;
  try {
    const info = await handle.stat();
    const actual = await lstat(path).catch(() => undefined);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.dev !== actual?.dev ||
      info.ino !== actual.ino ||
      (await realpath(path).catch(() => null)) !== path ||
      offset > info.size
    )
      return;
    const buffer = Buffer.alloc(24 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    let end = bytesRead;
    if (encoding === 'utf8' && offset + end < info.size && end > 4) {
      // Keep a split UTF-8 code point for the next byte range.
      let start = end - 1;
      while (start > end - 4 && (buffer[start] & 192) === 128) start--;
      const first = buffer[start];
      const width = first >= 240 ? 4 : first >= 224 ? 3 : first >= 192 ? 2 : 1;
      if (start + width > end) end = start;
    }
    return {
      path: name,
      size: info.size,
      modified: info.mtime.toISOString(),
      encoding,
      offset,
      content: buffer.subarray(0, end).toString(encoding),
      next_offset: end && offset + end < info.size ? offset + end : null,
    };
  } finally {
    await handle.close();
  }
}

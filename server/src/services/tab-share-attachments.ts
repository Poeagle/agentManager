import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { isProjectAttachment } from './attachment-storage.js';
import { openAgentSecret, sealAgentSecret } from './agents/management-store.js';
import { sessionWorkspacePath } from './agents/session.js';
import type { ConversationAttachment } from './conversation-attachments.js';
import { MAX_FILE_UPLOAD_BYTES } from './file-upload.js';
import type { TabShareAccess } from './tab-share-links.js';
import { tabFileAlias, tabUserFile } from './tab-storage.js';

const rasterTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif',
};

function attachmentPath(access: TabShareAccess, path: string, kind: 'attachments' | 'artifacts', allowLegacy: boolean) {
  if (!isAbsolute(path) || path.length > 4096 || path.includes('\0')) return;
  const resolved = tabFileAlias(access.session.id, path);
  const tabFile = tabUserFile(resolved);
  if (tabFile) return tabFile.id === access.session.id && tabFile.kind === kind ? tabFile.path : undefined;
  const workspace = allowLegacy && kind === 'attachments' && sessionWorkspacePath(access.session);
  if (workspace && isProjectAttachment(resolved, workspace, true)) return resolved;
}

const purpose = (access: TabShareAccess) => 'tab-share-attachment:' + access.binding;

export function sharedAttachment(access: TabShareAccess, item: ConversationAttachment,
  kind: 'attachments' | 'artifacts' = 'attachments', allowLegacy = true) {
  const path = attachmentPath(access, item.path, kind, allowLegacy);
  if (!path || item.kind === 'image' && !rasterTypes[extname(path).toLowerCase()]) return;
  const id = sealAgentSecret(JSON.stringify({ path, kind, image: item.kind === 'image' }), purpose(access));
  return { id, name: basename(item.name), kind: item.kind, offset: item.offset };
}

/** Native local images may predate the upload journal. Only recover images in this tab's own storage. */
export function sharedNativeImages(access: TabShareAccess, text: string, paths: string[]) {
  if (!paths.length || paths.length > 8) return { text, attachments: [] };
  const marks = [...text.matchAll(/\[Image #(\d+)\]/g)];
  const unique = new Set(marks.map(mark => mark[1]));
  const positioned = marks.length === paths.length && unique.size === paths.length;
  const attachments: NonNullable<ReturnType<typeof sharedAttachment>>[] = [];
  let body = '', start = 0;
  for (const mark of positioned ? marks : []) {
    const path = paths[Number(mark[1]) - 1];
    if (!path) continue;
    const item = sharedAttachment(access, { kind: 'image', name: basename(path), path }, 'attachments', false);
    if (!item) continue;
    body += text.slice(start, mark.index);
    attachments.push({ ...item, offset: body.length });
    start = mark.index + mark[0].length;
  }
  if (!positioned) for (const path of paths) {
    const item = sharedAttachment(access, { kind: 'image', name: basename(path), path }, 'attachments', false);
    if (item) attachments.push(item);
  }
  return { text: body + text.slice(start), attachments };
}

export async function openSharedAttachment(access: TabShareAccess, id: string) {
  if (id.length > 6500 || !/^[A-Za-z0-9+/]+={0,2}$/.test(id)) return;
  try {
    const locator: { path: string; kind: 'attachments' | 'artifacts'; image: boolean } = JSON.parse(openAgentSecret(id, purpose(access)));
    const path = attachmentPath(access, locator.path, locator.kind, true);
    if (!path) return;
    const canonical = await realpath(path);
    if (canonical !== path && attachmentPath(access, canonical, locator.kind, true) !== canonical) return;
    const mime = locator.image ? rasterTypes[extname(canonical).toLowerCase()] : 'application/octet-stream';
    if (!mime) return;
    const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const [info, current] = await Promise.all([file.stat(), lstat(canonical)]);
      const max = locator.image ? 10 * 1024 * 1024 : MAX_FILE_UPLOAD_BYTES;
      if (info.isFile() && info.size <= max && current.dev === info.dev && current.ino === info.ino &&
          await realpath(canonical) === canonical) return { file, mime, size: info.size };
    } catch { /* The file may have been removed while opening it. */ }
    await file.close();
  } catch { /* A stale locator or missing file is unavailable. */ }
}

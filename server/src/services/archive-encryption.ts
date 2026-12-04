import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { config } from '../config.js';

const magic = Buffer.from('OCTENC1\0');
const nonceBytes = 12;
const tagBytes = 16;
export const archiveCipherOverhead = magic.length + nonceBytes + tagBytes;
let loaded: { path: string; key: Buffer } | undefined;
let automaticPath: { database: string; path: string } | undefined;

function keyPath() {
  const selected = process.env.AGENTMANAGER_ARCHIVE_KEY_FILE?.trim();
  if (selected !== 'auto') return selected;
  if (automaticPath?.database === config.dbPath) return automaticPath.path;
  const id = createHash('sha256').update(join(realpathSync(dirname(resolve(config.dbPath))), basename(config.dbPath))).digest('hex').slice(0, 24);
  const path = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'octoally', 'archive-keys', id + '.key');
  automaticPath = { database: config.dbPath, path };
  return path;
}

export function archiveEncryptionEnabled() {
  return Boolean(process.env.AGENTMANAGER_ARCHIVE_KEY_FILE?.trim());
}

export function validateArchiveKey(protectedRoots: string[], existing: boolean) {
  const path = keyPath();
  if (!path) {
    if (existing) throw Error('该实例已启用归档加密，启动时须提供密钥');
    return;
  }
  if (!isAbsolute(path)) throw Error('归档加密密钥需要绝对路径');
  const parent = dirname(path);
  if (!existing && process.env.AGENTMANAGER_ARCHIVE_KEY_FILE?.trim() === 'auto') mkdirSync(parent, { mode: 0o700, recursive: true });
  const actual = join(realpathSync(parent), basename(path));
  for (const root of [realpathSync(dirname(resolve(config.dbPath))), ...protectedRoots]) {
    const child = relative(root, actual);
    if (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)) {
      throw Error('归档密钥必须存放在数据与归档目录之外');
    }
  }
  if (!existing && process.env.AGENTMANAGER_ARCHIVE_KEY_FILE?.trim() === 'auto') {
    try {
      const fd = openSync(actual, 'wx', 0o600);
      try { writeFileSync(fd, randomBytes(32)); fsyncSync(fd); }
      finally { closeSync(fd); }
      const directory = openSync(dirname(actual), constants.O_RDONLY | constants.O_DIRECTORY);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  key();
}

function key() {
  const path = keyPath();
  if (!path) throw Error('缺少归档加密密钥');
  if (loaded?.path === path) return loaded.key;
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) || (uid !== undefined && stat.uid !== uid)) {
      throw Error('归档密钥必须是服务账号所有的 32 字节私有文件');
    }
    const bytes = readFileSync(file);
    if (bytes.length !== 32) throw Error('归档密钥长度无效');
    loaded = { path, key: bytes };
    return bytes;
  } finally { closeSync(file); }
}

export function archiveCiphertext(data: Buffer) {
  return data.subarray(0, magic.length).equals(magic);
}

export function sealArchive(data: Buffer, identity: string) {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce, { authTagLength: tagBytes });
  cipher.setAAD(Buffer.from(identity));
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([magic, nonce, cipher.getAuthTag(), encrypted]);
}

export function openArchive(data: Buffer, identity: string) {
  if (data.length < archiveCipherOverhead || !archiveCiphertext(data)) throw Error('归档密文格式无效');
  const tagStart = magic.length + nonceBytes;
  const decipher = createDecipheriv('aes-256-gcm', key(), data.subarray(magic.length, tagStart), { authTagLength: tagBytes });
  decipher.setAAD(Buffer.from(identity));
  decipher.setAuthTag(data.subarray(tagStart, archiveCipherOverhead));
  try { return Buffer.concat([decipher.update(data.subarray(archiveCipherOverhead)), decipher.final()]); }
  catch { throw Error('归档密文校验失败'); }
}

const snapshotPrefix = 'octoally-archive-v1:';

export function archiveSnapshotEncrypted(value: string) {
  return value.startsWith(snapshotPrefix);
}

export function writeArchiveSnapshot(value: string, identity: string) {
  return archiveEncryptionEnabled() ? snapshotPrefix + sealArchive(Buffer.from(value), identity).toString('base64') : value;
}

export function readArchiveSnapshot(value: string, identity: string) {
  if (archiveSnapshotEncrypted(value)) return openArchive(Buffer.from(value.slice(snapshotPrefix.length), 'base64'), identity).toString('utf8');
  if (archiveEncryptionEnabled()) throw Error('归档快照尚未完成加密迁移');
  return value;
}

export const snapshotIdentity = (sessionId: string, nativeId: string, field: 'notice' | 'prefix') =>
  JSON.stringify(['managed-knowledge', sessionId, nativeId, field]);

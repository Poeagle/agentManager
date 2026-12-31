import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { config as serverConfig } from '../../config.js';
import { getDb } from '../../db/index.js';

function keyPath(): string { return join(dirname(serverConfig.dbPath), '.platform-ai.key'); }

function encryptionKey(): Buffer {
  let key: Buffer;
  try { key = readFileSync(keyPath()); }
  catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
    const hasSecrets = getDb().prepare(`SELECT 1 FROM platform_ai_channels WHERE secrets != ''
      UNION ALL SELECT 1 FROM platform_ai_attachments WHERE source != ''
      UNION ALL SELECT 1 FROM settings WHERE key = 'platform_ai_api_key' AND value != '' LIMIT 1`).get();
    if (hasSecrets) throw new Error('Platform AI encryption key is missing; restore the key beside the database');
    key = randomBytes(32);
    try { writeFileSync(keyPath(), key, { flag: 'wx', mode: 0o600 }); }
    catch (writeError: any) {
      if (writeError?.code !== 'EEXIST') throw writeError;
      key = readFileSync(keyPath());
    }
  }
  if (key.length !== 32) throw new Error('Invalid platform AI encryption key');
  return key;
}

export function sealSecret(value: string, purpose: string): string {
  if (!value) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(purpose));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function openSecret(value: string, purpose: string): string {
  if (!value) return '';
  const data = Buffer.from(value, 'base64');
  if (data.length < 29) throw new Error('Invalid encrypted platform AI secret');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

export function validateHttpUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('URL must use HTTP(S) without credentials or a fragment');
  }
  return url.toString();
}

/** Never persist upstream error bodies: providers may echo authorization data. */
export function publicFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Platform AI operation failed';
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
}

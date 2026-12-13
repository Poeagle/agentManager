import { getDb } from '../db/index.js';
import {
  archiveEncryptionEnabled, archiveSnapshotEncrypted, readArchiveSnapshot, snapshotIdentity,
  validateArchiveKey, writeArchiveSnapshot,
} from './archive-encryption.js';
import { migrateKnowledgeEncryption } from './shared-knowledge.js';
import { migrateTabArchiveEncryption } from './tab-conversation-memory.js';
import { tabStorageRoot } from './tab-storage.js';

const keyMarker = 'archive_encryption_key_v1';
const migrationMarker = 'archive_encryption_migration_v1';

interface Snapshot {
  session_id: string;
  native_id: string;
  notice: string;
  platform_prefix: string | null;
}

export async function initializeArchiveEncryption() {
  const db = getDb();
  const setting = db.prepare('SELECT value FROM settings WHERE key=?');
  const proof = (setting.get(keyMarker) as { value: string } | undefined)?.value;
  validateArchiveKey([tabStorageRoot()], Boolean(proof));
  if (!archiveEncryptionEnabled()) return;
  const record = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
  if (proof) {
    if (readArchiveSnapshot(proof, keyMarker) !== keyMarker || !archiveSnapshotEncrypted(proof)) {
      throw Error('归档加密密钥与该实例不匹配');
    }
  } else record.run(keyMarker, writeArchiveSnapshot(keyMarker, keyMarker));

  // No requests or background DB writers have started. Keep the key proof even if migration fails.
  if (!setting.get(migrationMarker)) {
    await migrateKnowledgeEncryption();
    await migrateTabArchiveEncryption();
    db.pragma('secure_delete = ON');
    const update = db.prepare('UPDATE managed_knowledge_context SET notice=?, platform_prefix=? WHERE session_id=?');
    const list = db.prepare('SELECT * FROM managed_knowledge_context WHERE session_id>? ORDER BY session_id LIMIT 64');
    db.transaction(() => {
      const shares = db.prepare('SELECT session_id,shared_history FROM session_user_access WHERE shared_history IS NOT NULL AND session_id>? ORDER BY session_id LIMIT 64');
      const encrypt = db.prepare('UPDATE session_user_access SET shared_history=? WHERE session_id=? AND source_session_id IS NOT NULL');
      let lastShare = '';
      for (;;) {
        const rows = shares.all(lastShare) as Array<{session_id:string;shared_history:string}>;
        if (!rows.length) break;
        for (const row of rows) {
          lastShare = row.session_id;
          if (!archiveSnapshotEncrypted(row.shared_history)) encrypt.run(writeArchiveSnapshot(row.shared_history, `shared-history:${lastShare}`), lastShare);
        }
      }
      let cursor = '';
      for (;;) {
        const rows = list.all(cursor) as Snapshot[];
        if (!rows.length) break;
        for (const row of rows) {
          cursor = row.session_id;
          const protect = (value: string, field: 'notice' | 'prefix') => {
            const identity = snapshotIdentity(row.session_id, row.native_id, field);
            if (archiveSnapshotEncrypted(value)) {
              readArchiveSnapshot(value, identity);
              return value;
            }
            return writeArchiveSnapshot(value, identity);
          };
          update.run(protect(row.notice, 'notice'), row.platform_prefix === null ? null : protect(row.platform_prefix, 'prefix'), row.session_id);
        }
      }
    })();
    // SQLite pages that formerly contained titles may still be in the free list or WAL.
    const vacuumResult = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (vacuumResult.some(result => result.busy)) throw Error('归档加密迁移需要独占数据库检查点');
    db.exec('VACUUM');
    const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (checkpoint.some(result => result.busy)) throw Error('归档加密迁移无法截断旧 WAL');
    record.run(migrationMarker, 'complete');
  }
  db.pragma('secure_delete = ON');
}

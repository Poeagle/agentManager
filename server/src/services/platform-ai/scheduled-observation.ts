import { getDb } from '../../db/index.js';
import type {TrackedTask} from './store.js';

// Suppress historical schedule deliveries in the outbox after upgrade.
export function isScheduledObservation(task: Pick<TrackedTask,'id'|'source_ref'>): boolean {
  return !!task.source_ref&&!!getDb().prepare('SELECT 1 FROM platform_ai_schedule_receipts WHERE run_id=? AND task_id=?').get(task.source_ref,task.id);
}

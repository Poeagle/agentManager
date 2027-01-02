import {parentPort, receiveMessageOnPort, workerData} from 'node:worker_threads';
import {closeDb, getDb, openWorkerDatabase} from '../db/index.js';
import {refreshDailyStatistics} from '../db/statistics-daily.js';
import {agentDescriptors, getAgent} from './agents/index.js';
import {yieldPriceRepair} from './agents/session-fact-values.js';
import {repairTraceTools} from './agent-timeline.js';
import {loadModelPricing} from './agents/model-pricing.js';

export type PriceRepairReply = {changed: number} | {agent: string; environment: string};

const port = parentPort!;
const controller = new AbortController();

async function repair() {
  // Shutdown can arrive while the worker is still loading the adapters.
  if (receiveMessageOnPort(port)) return;
  port.once('message', () => controller.abort());
  openWorkerDatabase(workerData.path, false);
  const db = getDb();
  // A short wait for a competing writer also bounds shutdown during a batch.
  db.pragma('busy_timeout = 500');
  loadModelPricing();
  let changed = 0;
  for (const {id} of agentDescriptors()) {
    if (controller.signal.aborted) break;
    const facts = getAgent(id).statistics.facts;
    if (!facts?.repairPrices) continue;
    changed += await facts.repairPrices(controller.signal, environment => {
      port.postMessage({agent:id, environment} satisfies PriceRepairReply);
    });
  }
  // A stopped or failed pass can leave committed receipts with pending daily totals.
  for (let i = 0; i < 16 && !controller.signal.aborted; i++) {
    if (!refreshDailyStatistics(db, 1)) break;
    await yieldPriceRepair(true);
  }
  if (!controller.signal.aborted) await repairTraceTools(controller.signal);
  port.postMessage({changed} satisfies PriceRepairReply);
}

await repair().finally(() => {
  closeDb();
  port.close();
});

import { loadModelPricing } from '../model-pricing.js';
import { config } from '../../../config.js';
import { openWorkerDatabase, closeDb } from '../../../db/index.js';
import { serveRunner } from './host.js';
import { runnerGateway } from './gateway.js';

async function main() {
  openWorkerDatabase(config.dbPath, false);
  loadModelPricing();
  const app = await runnerGateway(record => stop.reportTiming(record));
  const stop = await serveRunner(async () => {
    setTimeout(() => process.exit(1), 5000).unref();
    await app.close();
    closeDb();
    process.exit(0);
  });
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
}
void main().catch(() => process.exit(1));

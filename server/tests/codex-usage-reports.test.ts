import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { createTestDatabase } from './helpers/database.js';
import { getDb } from '../src/db/index.js';
import { initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import { initModelPricing } from '../src/services/agents/model-pricing.js';
import { publishUsageCsv } from '../src/services/agents/codex/usage-csv.js';
import { usageTimezone } from '../src/services/agents/codex/usage-time.js';
import * as workers from '../src/services/agents/codex/worker.js';
import { readUsageReport, refreshUsageReports, stopUsageReports, usageReportTarget } from '../src/services/agents/codex/usage-reports.js';

it('retries a failed startup report independently of usage collection', async () => {
  const fixture = createTestDatabase();
  vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fixture-codex'));
  vi.useFakeTimers();
  try {
    const target = usageReportTarget(['native'], false);
    const report = { initialized:true, rows:[{date:'2026-12-05'}] };
    const create = vi.spyOn(workers, 'createCodexWorker').mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { terminate:async () => 0 });
      const attempt = create.mock.calls.length;
      queueMicrotask(() => {
        if (attempt === 1) child.emit('error', new Error('Report worker failed to start'));
        else child.emit('message', {key:target.key, day:report, hour:report, bytes:256, generatedAt:'2026-12-05T00:00:00Z'});
        child.emit('exit', attempt === 1 ? 1 : 0);
      });
      return child as unknown as Worker;
    });
    await expect(refreshUsageReports()).rejects.toThrow('Report worker failed to start');
    expect(readUsageReport(target, 'day')).toMatchObject({initialized:false, report_pending:false, rows:[]});

    await vi.advanceTimersByTimeAsync(60_000);
    expect(readUsageReport(target, 'hour')).toMatchObject({...report, report_generated_at:'2026-12-05T00:00:00Z'});
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(create).toHaveBeenCalledTimes(2);
  } finally {
    await stopUsageReports();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
});

it('restores the exact prior report before recalculating after a process restart', async () => {
  const fixture = createTestDatabase();
  vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fixture-codex'));
  let child: Worker | undefined;
  try {
    initAccountUsage();
    initModelPricing();
    const db = getDb();
    const timezone = usageTimezone();
    const day = '2026-12-05';
    const checkpoint = day + 'T00:00:00.000Z';
    const tokens = {input_tokens:11,cached_input_tokens:1,reasoning_output_tokens:1,output_tokens:5,total_tokens:16};
    db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checkpoint);
    db.prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
    db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
    db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day, timezone);
    publishUsageCsv('native', { day, timezone, checkpoint, quota:[], history:[], current:[[day,checkpoint,'/fixture','gpt-6.2-sol',null,tokens,1]] });

    const target = usageReportTarget(['native'], false);
    await refreshUsageReports();
    const prior = readUsageReport(target, 'day');
    expect(prior.rows).toMatchObject([{date:day,cwd:'/fixture',tokens}]);
    expect(prior).toHaveProperty('report_generated_at');
    await stopUsageReports();

    child = workers.createCodexWorker('usage-report-worker', {targets:[target], restoreKeys:[target.key]}, 384);
    const [first] = await once(child, 'message');
    expect(first).toMatchObject({
      fromDisk:true, generatedAt:'report_generated_at' in prior ? prior.report_generated_at : undefined,
      day:{rows:JSON.parse(JSON.stringify(prior.rows)),checked_at:checkpoint,partial:prior.partial},
    });
  } finally {
    await child?.terminate();
    await stopUsageReports();
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
}, 15_000);

import type { Worker } from 'node:worker_threads';
import { createCodexWorker } from './worker.js';
import { usageIdentity, usageResponseRowLimit, type cachedAccountUsage, type cachedGroupUsage } from './account-usage.js';
import { cachedEngineBalance } from './engine-balance.js';
import { allCodexEnvironments, getCodexEnvironment, type CodexEnvironment } from './environments.js';
import { usageTimezone } from './usage-time.js';
import { usageReportCacheLimit } from './usage-report-cache.js';

export type UsageReport = ReturnType<typeof cachedAccountUsage> | ReturnType<typeof cachedGroupUsage>;
export type ReportTarget = { key: string; ids: string[]; group: boolean };
export type ReportResult = {
  key: string;
  day: UsageReport;
  hour: UsageReport;
  generatedAt: string;
  bytes: number;
};
export const reportSnapshotRowLimit = 20000;
export const usageReportPageSize = 100;
const snapshots = new Map<string, ReportResult>();
const unavailable = new Set<string>();
let snapshotBytes = 0;
let active: Promise<void> | undefined;
let worker: Worker | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let refreshQueued = false;
let generation = 0;

function targetFor(environments: CodexEnvironment[], group: boolean): ReportTarget {
  const ordered = [...environments].sort((a, b) => a.id.localeCompare(b.id));
  return {
    key: JSON.stringify([group, ordered.map(environment => [environment.id, usageIdentity(environment)])]),
    ids: ordered.map(environment => environment.id),
    group,
  };
}

export function usageReportTarget(ids: string[], group: boolean): ReportTarget {
  return targetFor(ids.map(getCodexEnvironment), group);
}

function reportTargets() {
  const environments = allCodexEnvironments().filter(environment => environment.enabled);
  const groups = new Map<string, CodexEnvironment[]>();
  for (const environment of environments) {
    const balance = cachedEngineBalance(environment.id);
    if (balance.auth_mode !== 'api' || !balance.groupKey) continue;
    const members = groups.get(balance.groupKey) ?? [];
    members.push(environment);
    groups.set(balance.groupKey, members);
  }
  return [
    ...environments.map(environment => targetFor([environment], false)),
    ...[...groups.values()].filter(members => members.length <= 100).map(members => targetFor(members, true)),
  ];
}

function discard(key: string) {
  const value = snapshots.get(key);
  if (!value) return;
  snapshotBytes -= value.bytes;
  snapshots.delete(key);
}

async function buildReports(runGeneration: number) {
  const targets = reportTargets();
  const retainedKeys = new Set(targets.map(target => target.key));
  const pendingKeys = new Set(retainedKeys);
  for (const key of snapshots.keys()) if (!retainedKeys.has(key)) discard(key);
  for (const key of unavailable) if (!retainedKeys.has(key)) unavailable.delete(key);
  if (!targets.length) return;

  const restoreKeys = targets.filter(target => !snapshots.has(target.key)).map(target => target.key);
  const child = createCodexWorker('usage-report-worker', { targets, restoreKeys }, 384);
  worker = child;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Usage report generation timed out')), 120000).unref();
      child.on('message', (result: (ReportResult & {fromDisk?:true}) | { key: string }) => {
        if (runGeneration !== generation || !retainedKeys.has(result.key)) return;
        if (!('day' in result) || !result.fromDisk) pendingKeys.delete(result.key);
        if (!('day' in result) || snapshotBytes - (snapshots.get(result.key)?.bytes ?? 0) + result.bytes > usageReportCacheLimit) {
          unavailable.add(result.key);
          return;
        }
        if (result.fromDisk && snapshots.has(result.key)) return;
        discard(result.key);
        unavailable.delete(result.key);
        snapshots.set(result.key, result);
        snapshotBytes += result.bytes;
      });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('Usage report worker stopped')));
    });
  } catch (error) {
    if (runGeneration !== generation) return;
    for (const key of pendingKeys) unavailable.add(key);
    throw error;
  } finally {
    clearTimeout(timeout);
    await child.terminate();
    if (worker === child) worker = undefined;
  }
}

export function refreshUsageReports(): Promise<void> {
  return refreshReports(3);
}

function refreshReports(retriesRemaining: number): Promise<void> {
  if (active) {
    refreshQueued = true;
    return active;
  }
  clearTimeout(retryTimer);
  const runGeneration = generation;
  let failed = false;
  active = (async () => {
    do {
      refreshQueued = false;
      await buildReports(runGeneration);
    } while (refreshQueued && generation === runGeneration);
  })().catch(error => {
    failed = true;
    throw error;
  }).finally(() => {
    active = undefined;
    if (runGeneration !== generation || retriesRemaining === 0) return;
    if (failed || [...unavailable].some(key => !snapshots.has(key))) {
      // Recover a missing report even when a history scan or export is stalled.
      retryTimer = setTimeout(() => {
        void refreshReports(retriesRemaining - 1).catch(() => {});
      }, 30_000).unref();
    }
  });
  return active;
}

export async function stopUsageReports() {
  generation++;
  clearTimeout(retryTimer);
  refreshQueued = false;
  await worker?.terminate();
  await active?.catch(() => {});
  snapshots.clear();
  unavailable.clear();
  snapshotBytes = 0;
}

export function readUsageReport(target: ReportTarget, granularity: 'day' | 'hour',
  options: { from?: string; to?: string; limit?: number; offset?: number } = {}) {
  const { from, to, limit, offset } = options;
  const scoped = from !== undefined || to !== undefined || limit !== undefined || offset !== undefined;
  const snapshot = snapshots.get(target.key);
  const failed = unavailable.has(target.key);
  if (!snapshot) return {
    initialized: false, checked_at: null, report_pending: !failed, partial: true, timezone: usageTimezone(), rows: [],
    quota_hours: [], error: failed ? '用量报表生成失败，等待后台重试' : null, ...(scoped ? { next_offset: null } : {}),
  };
  const usage = snapshot[granularity];
  const includes = (date: string) => (!from || date >= from) && (!to || date <= to);
  const selected = from || to ? usage.rows.filter(row => includes(row.date)) : usage.rows;
  const rows = selected.length > usageResponseRowLimit ? selected.slice(0, usageResponseRowLimit) : selected;
  const quotaHours = 'quota_hours' in usage ? usage.quota_hours : undefined;
  const result = {
    ...usage, rows,
    ...(from || to ? { quota_hours: quotaHours?.filter(sample => includes(sample.hour.slice(0, 10))) } : {}),
    report_generated_at: snapshot.generatedAt,
    partial: usage.partial || failed || selected.length > usageResponseRowLimit,
    error: failed ? '报表更新失败，已保留上次的结果' : usage.error,
  };
  if (!scoped) return result;
  const start = offset ?? 0;
  const end = start + (limit ?? usageReportPageSize);
  return { ...result, rows: rows.slice(start, end), next_offset: end < rows.length ? end : null };
}

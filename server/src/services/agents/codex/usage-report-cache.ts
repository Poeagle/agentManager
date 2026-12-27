import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { USAGE_RULE_VERSION, writeUsageCacheFile, dailyManifest } from './usage-csv.js';
import type { ReportResult, ReportTarget } from './usage-reports.js';

export const usageReportCacheLimit = 128 * 1024 * 1024;
type Report = Omit<ReportResult, 'bytes'>;
const format = `octoally-usage-report-12:${USAGE_RULE_VERSION}\n`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const filename = (key: string) => `${digest(key)}.report`;

export type ReportRules={zone:string;inputs:unknown[]};
export function restoreContext(account:string,rules:ReportRules,previous=false){
  try{
    const manifest=dailyManifest(account,previous);
    if(!manifest||manifest.timezone!==rules.zone)return;
    return {
      digest:digest(JSON.stringify([manifest.digest,...rules.inputs])),
      checkpoint:manifest.checkpoint,source:manifest.source,day:manifest.day,
    };
  }catch{return undefined;}
}

/** This cache is rebuilt from usage records and is read and written only by
 * the report worker. The key binds it to the same environment and usage source. */
export function openUsageReportCache(database: string, targets: ReportTarget[]) {
  // Only derived aggregates survive disposal of the shared receipt index.
  const root=join(dirname(database),'usage-csv','reports');
  mkdirSync(root, {mode:0o700, recursive:true});
  if(!lstatSync(root).isDirectory())throw Error('Invalid report directory');
  const retained = new Set(targets.filter(target=>!target.group).map(target => filename(target.key)));
  const sizes = new Map<string, number>();
  let total = 0;
  for (const file of readdirSync(root)) {
    if (!/^[a-f0-9]{64}\.report(?:\.[a-f0-9-]{36}\.tmp)?$/.test(file)) continue;
    try {
      const path = join(root, file);
      const info = lstatSync(path);
      if (!info.isFile()) continue;
      if (retained.has(file)) {
        sizes.set(file, info.size);
        total += info.size;
      } else unlinkSync(path);
    } catch { /* Report generation still works without the cache. */ }
  }

  return {
    read(key: string): ReportResult | undefined {
      const file = filename(key);
      const size = sizes.get(file);
      if (!size || size > usageReportCacheLimit) return;
      try {
        const text = readFileSync(join(root, file), 'utf8');
        if (!text.startsWith(format)) return;
        const separator = format.length + 64;
        const body = text.slice(separator + 1);
        if (text[separator] !== '\n' || digest(body) !== text.slice(format.length, separator)) return;
        const report = JSON.parse(body) as Report;
        if (report.key !== key || !Array.isArray(report.day?.rows) || !Array.isArray(report.hour?.rows)
          || !Number.isFinite(Date.parse(report.generatedAt))) return;
        return {...report, bytes: Buffer.byteLength(body)};
      } catch { return undefined; }
    },
    write(report: Report, body: string, bytes: number): void {
      if (![report.day, report.hour].some(usage => 'initialized' in usage && usage.initialized)) return;
      const file = filename(report.key);
      const size = format.length + 65 + bytes;
      const nextTotal = total - (sizes.get(file) ?? 0) + size;
      if (nextTotal > usageReportCacheLimit) return;
      writeUsageCacheFile(join(root, file), format + digest(body) + '\n' + body);
      sizes.set(file, size);
      total = nextTotal;
    },
  };
}

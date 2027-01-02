import type { InsightMetrics, InsightReport } from '../../../server/src/shared/request-insights';

export const currencyLabel = (unit: string) =>
  unit === 'CNY' ? '人民币' : unit === 'USD' ? '美元' : unit === 'credits' ? '额度' : unit;

// Keep traffic metrics unchanged. Project only monetary fields, never adding
// currencies or treating an absent price as a zero-cost request.
export function inCurrency(report: InsightReport, unit?: string): InsightReport {
  if (!unit || report.summary.unit === unit) return report;
  function project<T extends InsightMetrics>(row: T): T {
    if (row.unit === unit) return row;
    const part = row.costByUnit?.find((item) => item.unit === unit);
    return {
      ...row,
      unit,
      priced: part?.priced ?? 0,
      cost: part?.cost ?? null,
      inputCost: part?.inputCost ?? null,
      cacheCost: part?.cacheCost ?? null,
      outputCost: part?.outputCost ?? null,
      costPerRequest: part?.costPerRequest ?? null,
      perMillion: part?.perMillion ?? null,
    };
  }
  return {
    ...report,
    summary: project(report.summary),
    points: report.points.map(project),
    groups: report.groups.map(project),
  };
}

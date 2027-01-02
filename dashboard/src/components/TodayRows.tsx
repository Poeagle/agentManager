import { TableSpanningCell } from './table/DataTable';
import { Fragment, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { InsightReport } from '../../../server/src/shared/request-insights';
import type { AuthStatus, DailyUsageGroup } from '../lib/api';
import { dailyBreakdown, useDailyUsageScope } from '../lib/use-daily-user-usage';
import { recordedCachePercent, totalInputTokens, uncachedInputTokens } from '../lib/session-metadata';
import { codexProviderPlan, codexProviderStatus, useCodexProviderStatuses } from './codex-provider-status';
import { compactUsageCosts } from './estimated-token-cost';
import { metricText } from './metric-text';
import { value, tableAmount, type Series } from './insight-metrics';
import { formatUsageTokens, numeric, usagePercent } from './usage-report-data';

type Row = InsightReport['groups'][number];
type Props = {
  phone?: boolean;
  group: 'project' | 'account' | 'model';
  rows: Row[];
  columns: Series[];
  onModel: (id: string) => void;
  total: number;
};
function childValue({ usage, estimated_quota_percent }: DailyUsageGroup, k: Series, phone = false) {
  const t = usage.tokens;
  if (k === 'cost') {
    const [cost] = compactUsageCosts(usage.costs?.length ? usage.costs : usage.cost ? [usage.cost] : []);
    return cost?.amount == null ? '—' : (cost.complete ? '' : '≈') + tableAmount(cost.amount, phone);
  }
  if (k === 'weeklyQuota')
    return estimated_quota_percent == null ? '—' : usagePercent(estimated_quota_percent, 2);
  if (k === 'hit') return usagePercent(recordedCachePercent(t), 2);
  const n = {
    input: totalInputTokens(t),
    read: t?.cached_input_tokens,
    fresh: uncachedInputTokens(t),
    output: t?.output_tokens,
    total: t?.total_tokens,
    requests: usage.requests,
    tools: usage.tool_calls,
    write: null,
  }[k];
  return n == null
    ? '—'
    : k === 'requests' || k === 'tools'
      ? n.toLocaleString('en-US')
      : formatUsageTokens(n);
}
function AccountBalance({
  id,
  accounts,
}: {
  id: string;
  accounts: ReturnType<typeof useCodexProviderStatuses>;
}) {
  const env = accounts.query.data?.environments.find((e) => e.id === id);
  if (!env) return null;
  const quota = accounts.quotas.get(id),
    balance = accounts.balances.get(id);
  const status = codexProviderStatus(env.name, quota, balance);
  return <span title={status.title}>{metricText(status.value ?? '—', status.color)}</span>;
}
function Accounts(props: Props) {
  const user = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user;
  const accounts = useCodexProviderStatuses(user?.role === 'admin');
  return <Rows {...props} accounts={accounts} />;
}
export function TodayRows(props: Props) {
  return props.group === 'account' ? <Accounts {...props} /> : <Rows key={props.group} {...props} />;
}
// The main columns always come from insights. Only the personal report has channel hierarchy,
// external usage and idle accounts. Never add its counters to the top-level totals.
function Rows({
  group,
  rows,
  columns,
  onModel,
  total,
  phone,
  accounts,
}: Props & { accounts?: ReturnType<typeof useCodexProviderStatuses> }) {
  const user = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user;
  const { queryKey, timezone, connected } = useDailyUsageScope(user?.id ?? '');
  const { data, isError, refetch } = useQuery({
    ...dailyBreakdown(queryKey, timezone, group === 'account' ? 'engine' : group),
    refetchInterval: connected ? false : 30000,
  });
  const [open, toggle] = useState<Set<string>>(new Set());
  const groups = data?.breakdown?.rows ?? [];
  const byId = new Map(groups.map((g) => [g.key ?? '', g]));
  const roots = new Set(rows.map((r) => r.id));
  const n = columns.length + (phone ? 1 : 2 + Number(!!accounts));
  function render(
    id: string,
    name: string,
    path: string,
    depth: number,
    g?: DailyUsageGroup,
    row?: Row,
  ): ReactNode {
    const children = g?.channels?.length ? g.channels : g?.agents?.length ? g.agents : g?.children;
    const expanded = open.has(path);
    const env = !depth && accounts?.query.data?.environments.find((e) => e.id === id);
    const plan = env && codexProviderPlan(env, accounts?.quotas.get(id)?.data?.quota);
    const count = row?.requests ?? g?.usage.requests ?? 0;
    return (
      <Fragment key={path}>
        <tr>
          <td>
            <div className="ri-label" style={{ paddingInlineStart: depth * (phone ? 6 : 12) }}>
              {children?.length ? (
                <button
                  aria-expanded={expanded}
                  aria-label={(expanded ? '收起 ' : '展开 ') + name}
                  onClick={() =>
                    toggle((old) => {
                      const next = new Set(old);
                      if (expanded) next.delete(path);
                      else next.add(path);
                      return next;
                    })
                  }
                >
                  {expanded ? '⌄' : '›'}
                </button>
              ) : null}
              {!depth && group === 'model' && id ? (
                <button className="ri-name" onClick={() => onModel(id)}>
                  {name}
                </button>
              ) : (
                <span className="ri-name" title={name}>
                  {name}
                </span>
              )}
              {plan && <small>{plan}</small>}
            </div>
          </td>
          {!phone && accounts && <td>{!depth && <AccountBalance id={id} accounts={accounts} />}</td>}
          {columns.map((k) => (
            <td key={k}>{row ? value(row, k, phone) : g ? childValue(g, k, phone) : '—'}</td>
          ))}
          {!phone && <td>{total ? Number(((count * 100) / total).toFixed(2)) + '%' : '—'}</td>}
        </tr>
        {g?.external_usage && (
          <tr>
            <TableSpanningCell columnCount={n}>
              平台外用量（按目录） · {g.external_usage.requests} 次 ·{' '}
              {numeric(g.external_usage.estimated_usd)}
            </TableSpanningCell>
          </tr>
        )}
        {expanded &&
          children?.map((child, i) =>
            render(
              child.key ?? '',
              child.key === 'web' ? '平台' : child.name,
              path + '/' + i,
              depth + 1,
              child,
            ),
          )}
      </Fragment>
    );
  }
  return (
    <>
      {rows.map((row) => render(row.id, row.name, JSON.stringify(row.id), 0, byId.get(row.id), row))}
      {accounts &&
        groups
          .filter((g) => !g.usage.requests && !roots.has(g.key ?? ''))
          .map((g) => render(g.key ?? '', g.name, JSON.stringify(g.key), 0, g))}
      {isError && (
        <tr>
          <TableSpanningCell columnCount={n}>
            分组明细读取失败 <button onClick={() => void refetch()}>重试</button>
          </TableSpanningCell>
        </tr>
      )}
    </>
  );
}

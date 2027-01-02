import { TableSpanningCell } from './table/DataTable';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { InsightReport } from '../../../server/src/shared/request-insights';
import type { AuthStatus, DailyUsageGroup } from '../lib/api';
import { dailyBreakdown, useDailyUsageScope } from '../lib/use-daily-user-usage';
import { codexProviderPlan, codexProviderStatus, useCodexProviderStatuses } from './codex-provider-status';
import { metricText } from './metric-text';
import { tableValue, type Series } from './insight-metrics';
import { numeric } from './usage-report-data';

type Row = InsightReport['groups'][number];
type Props = {
  phone?: boolean;
  group: 'project' | 'account' | 'model';
  rows: Row[];
  columns: Series[];
  onModel: (id: string) => void;
  total: number;
};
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
  if (props.group === 'account') return <Accounts {...props} />;
  if (props.group === 'project') return <Projects {...props} />;
  return <Rows {...props} />;
}

// Directory matches are annotations, never part of personal totals or additional rows.
function Projects(props: Props) {
  const user = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user;
  const { queryKey, timezone, connected } = useDailyUsageScope(user?.id ?? '');
  const { data, isError, refetch } = useQuery({
    ...dailyBreakdown(queryKey, timezone, 'project'),
    refetchInterval: connected ? false : 30000,
  });
  const external = new Map(data?.breakdown?.rows.map((g) => [g.key ?? '', g.external_usage]));
  return (
    <>
      <Rows {...props} external={external} />
      {isError && (
        <tr>
          <TableSpanningCell columnCount={props.columns.length + (props.phone ? 1 : 2)}>
            平台外用量读取失败 <button onClick={() => void refetch()}>重试</button>
          </TableSpanningCell>
        </tr>
      )}
    </>
  );
}

function Rows({
  group, rows, columns, onModel, total, phone, accounts, external,
}: Props & {
  accounts?: ReturnType<typeof useCodexProviderStatuses>;
  external?: ReadonlyMap<string, DailyUsageGroup['external_usage']>;
}) {
  return rows.filter((row) => row.requests > 0).map((row) => {
    const { id, name } = row;
    const env = accounts?.query.data?.environments.find((e) => e.id === id);
    const plan = env && codexProviderPlan(env, accounts?.quotas.get(id)?.data?.quota);
    const extra = external?.get(id);
    return (
      <tr key={id}>
        <td>
          <div className="ri-label">
            {group === 'model' && id ? (
              <button className="ri-name" onClick={() => onModel(id)}>{name}</button>
            ) : (
              <span className="ri-name" title={name}>{name}</span>
            )}
            {plan && <small>{plan}</small>}
          </div>
          {extra && extra.requests > 0 && (
            <small>平台外用量（按目录） · {extra.requests} 次 · {numeric(extra.estimated_usd)}</small>
          )}
        </td>
        {!phone && accounts && <td><AccountBalance id={id} accounts={accounts} /></td>}
        {columns.map((k) => <td key={k}>{tableValue(row, k, phone)}</td>)}
        {!phone && <td>{total ? Number(((row.requests * 100) / total).toFixed(2)) + '%' : '—'}</td>}
      </tr>
    );
  });
}

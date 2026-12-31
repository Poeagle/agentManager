import type {ReactNode} from 'react';
import type {UseQueryResult} from '@tanstack/react-query';
import {WalletUsageButton} from './WalletUsageDetails';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {balanceError, formatWalletBalance, ProviderUrl, WalletOverview} from './CodexEngineBalance';
import {useProviderUsage} from './ProviderUsageReport';
import type {Wallet} from './claude-provider-status';

export function ClaudeReport({id,name,wallet,actions,url}: {id:string;url:string;name:string;wallet:UseQueryResult<Wallet>;actions:ReactNode}) {
  const report = useProviderUsage(['claude-insights',id], url, true, {numericOnly:true, live:true});
  const data = wallet.isError ? undefined : wallet.data;
  const status = wallet.isPending ? '读取中…' : wallet.isError ? '读取失败'
    : data?.stale ? '过期 · 上次成功值' : data?.error ? balanceError(data.error) : data?.status==='available' ? '有效' : '未确认';
  return <div className="codex-insights ci-claude-report">
    <section className="ci-section ci-api-overview">
      <WalletOverview minWidth={750} fields={[
        ['钱包余额',wallet.isPending ? '读取中…' : formatWalletBalance(data?.amount,undefined)],
        ['今日实际扣费',formatWalletBalance(data?.todayActualCost,undefined)],
        ['今日预估费用',report.estimate],
        ['Key 状态',status],
        ['读取时间',data?.checkedAt ? formatDisplayTimestamp(data.checkedAt) : '未提供'],
        ['URL',<ProviderUrl value={data?.origin}/>],
        ['Provider',<WalletUsageButton name={name} data={data}/>],
      ]}/>
    </section>
    {report.tableContent({actions})}
  </div>;
}

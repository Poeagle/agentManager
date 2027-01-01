import type {ReactNode} from 'react';
import type {UseQueryResult} from '@tanstack/react-query';
import {WalletUsageButton} from './WalletUsageDetails';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {walletFields, WalletValue, ProviderUrl, WalletOverview} from './CodexEngineBalance';
import {useProviderUsage} from './ProviderUsageReport';
import type {Wallet} from './claude-provider-status';

export function ClaudeReport({id,name,wallet,actions,url}: {id:string;url:string;name:string;wallet:UseQueryResult<Wallet>;actions:ReactNode}) {
  const report = useProviderUsage(['claude-insights',id], url, true, {numericOnly:true, live:true});
  const data = wallet.isError ? undefined : wallet.data;
  return <div className="codex-insights ci-claude-report">
    <section className="ci-section ci-api-overview">
      <WalletOverview minWidth={750} fields={[
        ['钱包余额',wallet.isPending ? '读取中…' : data?.amount==null ? '未提供' : <WalletValue metric="balance" amount={data.amount}/>],
        ['今日实际扣费',data?.todayActualCost==null ? '未提供' : <WalletValue metric="amount" amount={data.todayActualCost}/>],
        ['今日预估费用',report.estimate],
        ...walletFields(wallet),
        ['读取时间',data?.checkedAt ? formatDisplayTimestamp(data.checkedAt) : '未提供'],
        ['URL',<ProviderUrl value={data?.origin}/>],
        ['Provider',<WalletUsageButton name={name} data={data}/>],
      ]}/>
    </section>
    {report.tableContent({actions})}
  </div>;
}

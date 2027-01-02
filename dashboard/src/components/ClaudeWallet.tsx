import type {ReactNode} from 'react';
import type {UseQueryResult} from '@tanstack/react-query';
import {WalletUsageButton} from './WalletUsageDetails';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {walletFields, WalletValue, ProviderUrl, WalletOverview} from './CodexEngineBalance';
import {AnalysisButton} from './RequestInsights';
import {CollectionStatus} from './ProviderDiagnostics';
import {useCollectionStatus} from './use-collection-status';
import type {Wallet} from './claude-provider-status';

export function ClaudeWallet({id,name,wallet,actions}: {id:string;name:string;wallet:UseQueryResult<Wallet>;actions:ReactNode}) {
  const usage = useCollectionStatus('claude',id);
  const data = wallet.isError ? undefined : wallet.data;
  return <div className="codex-insights ci-claude-wallet">
    <section className="ci-section ci-api-overview">
      <WalletOverview minWidth={750} fields={[
        ['钱包余额',wallet.isPending ? '读取中…' : data?.amount==null ? '未提供' : <WalletValue metric="balance" amount={data.amount}/>],
        ['今日实际扣费',data?.todayActualCost==null ? '未提供' : <WalletValue metric="amount" amount={data.todayActualCost}/>],
        ...walletFields(wallet,usage),
        ['读取时间',data?.checkedAt ? formatDisplayTimestamp(data.checkedAt) : '未提供'],
        ['URL',<ProviderUrl value={data?.origin}/>],
        ['Provider',<WalletUsageButton name={name} data={data}/>],
      ]}/>
    </section>
    <div className="ci-toolbar">
      <AnalysisButton scope="platform" account={id} name={name}/>
      {actions}
    </div>
    <CollectionStatus usage={usage} apiMode/>
  </div>;
}

import type {ReactNode} from 'react';
import type {AgentModelPricing,UpstreamKey} from '../lib/api';
import {TableFrame} from './table/DataTable';

const unit = new Intl.NumberFormat('en-US',{maximumSignificantDigits:10});
type Band = NonNullable<AgentModelPricing['bands']>[number];

function priceBands(price?:AgentModelPricing):Band[] {
  if (price?.bands?.length) return price.bands;
  if (price?.peak && price.off_peak) return [{label:'高峰',rates:price.peak},{label:'空闲',rates:price.off_peak}];
  return [];
}

export function WalletPrices({provider,rate,summary}:{provider:UpstreamKey;rate?:number;summary:ReactNode}) {
  const prices = new Map(provider.modelPricing?.map(({model,pricing})=>[model,pricing]));
  const currencies = new Set([...prices.values()].map(price=>price.currency));
  const mixed = currencies.size>1;
  const rows = provider.models.map(model=>{
    const price = prices.get(model);
    // A provider tariff is already final. Only scale a reference tariff, once.
    const multiplier = price?.reference_only ? rate ?? price.provider_multiplier : undefined;
    const lines = priceBands(price).flatMap(({rates,label,min_input_tokens})=>{
      const tier = label ?? (min_input_tokens!=null ? `≥ ${min_input_tokens.toLocaleString('en-US')}` : '');
      const base = {rates,tier,label:price?.reference_only?'参考价':'基础价',factor:1};
      return multiplier!=null && multiplier!==1 ? [base,{rates,tier:'',label:'折算价',factor:multiplier}] : [base];
    });
    return {model,price,lines};
  });
  const writes = rows.some(row=>row.lines.some(({rates})=>rates.cache_write_5m!=null || rates.cache_write_1h!=null));
  return <div className="wallet-prices">
    <TableFrame label="模型单价" className="wallet-price-table" pagination={false}
      columns={summary && <caption>{summary}</caption>} header={<>
      <th scope="col">模型 <small>{currencies.size===1 ? [...currencies][0]+' / ' : '每'}百万 Token</small></th>
      <th scope="col">计价</th><th scope="col" title="非缓存输入">输入</th>
      <th scope="col">缓存命中</th><th scope="col">输出</th>
      {writes && <><th scope="col">写入 5 分钟</th><th scope="col">写入 1 小时</th></>}
    </>}>
      {rows.map(({model,price,lines})=>lines.length ? lines.map(({rates,tier,label,factor},index)=>{
        const amount = (value?:number|null)=>value==null?'—':unit.format(value*factor);
        return <tr key={model+':'+index} data-scaled={factor!==1 || undefined}>
          {index===0 && <td rowSpan={lines.length}>{model}{mixed && <small> {price?.currency}</small>}</td>}
          <td>
            {tier && <small className="price-tier">{tier}<span> · </span></small>}
            <span className="price-label">{label}</span>{factor!==1 && rate==null && ` (${factor}×)`}
          </td>
          <td>{amount(rates.input)}</td><td>{amount(rates.cached)}</td><td>{amount(rates.output)}</td>
          {writes && <><td>{amount(rates.cache_write_5m)}</td><td>{amount(rates.cache_write_1h)}</td></>}
        </tr>;
      }) : <tr key={model}><td>{model}</td><td colSpan={writes?6:4}>暂无报价</td></tr>)}
    </TableFrame>
  </div>;
}

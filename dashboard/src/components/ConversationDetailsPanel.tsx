import {costReadings,metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import type { ConversationControlsData } from '../lib/api';
import { coverageReason, intervalCoverageText, recordedCachePercent, uncachedInputTokens, type SessionMetadata } from '../lib/session-metadata';
import { estimatedCostColor, conversationCostHeading, formatConversationCost } from './estimated-token-cost';
import { TableFrame } from './table/DataTable';
import './ConversationDetailsPanel.css';

interface ConversationDetailRow {
  label: string;
  value: React.ReactNode;
  title?: string;
}

export const formatSessionNumber = (value: number | null | undefined) =>
  value == null ? '—' : value.toLocaleString('zh-CN');
const percent = (value: number | null) => value == null ? '—' : `${value.toFixed(1)}%`;

function cache(input: number | null | undefined, hit: number | null | undefined) {
  return input != null && hit != null && input > 0 && hit >= 0 && hit <= input ? 100 * hit / input : null;
}

function ConversationValuesTable({label, rows}: {label: string; rows: ConversationDetailRow[]}) {
  return <TableFrame label={label} header={<><th scope="col">指标</th><th scope="col">值</th></>} className="conversation-details-table conversation-values-table">
    {rows.map(row => <tr key={row.label}>
      <th scope="row">{row.label}</th>
      <td title={row.title}>{row.value ?? '—'}</td>
    </tr>)}
  </TableFrame>;
}

export function ConversationDetailsPanel({usage, model, state, statusTitle, metadata, billingMode}: {
  usage: ConversationControlsData['usage'];
  model?: string | null;
  state?: string | null;
  statusTitle?: string | null;
  metadata?: SessionMetadata | null;
  billingMode?: 'api' | 'account' | 'grok' | 'gemini' | null;
}) {
  const recent = metadata ? metadata.latest?.tokens : usage?.last;
  const total = metadata ? metadata.totals?.tokens : usage?.total;
  const countersConsistent = !metadata?.reasons.includes('counter_mismatch');
  const recentCache = !countersConsistent ? null : metadata
    ? recordedCachePercent(recent)
    : cache(recent?.input_tokens, recent?.cached_input_tokens);
  const totalCache = !countersConsistent ? null : metadata
    ? recordedCachePercent(total)
    : cache(total?.input_tokens, total?.cached_input_tokens);
  const context = usage?.window && usage.last.total_tokens != null ? 100 * usage.last.total_tokens / usage.window : null;
  const counts = formatSessionNumber;
  const token = (n:number|null|undefined, metric:'tokens'|'output'='tokens') =>
    <span>{metricText(counts(n), metricColor(metric,n))}</span>;
  const metrics = [
    {label: '总量 Token', recent: token(recent?.total_tokens), total: token(total?.total_tokens)},
    {label: '未缓存输入', recent: token(uncachedInputTokens(recent)), total: token(countersConsistent ? uncachedInputTokens(total) : null)},
    {label: '缓存命中输入', recent: token(recent?.cached_input_tokens), total: token(total?.cached_input_tokens)},
    {label: '输出 Token', recent: token(recent?.output_tokens, 'output'), total: token(total?.output_tokens, 'output')},
    {label: '推理输出', recent: token(recent?.reasoning_output_tokens, 'output'), total: token(total?.reasoning_output_tokens, 'output'), title: '包含在输出 Token 中'},
    {label: '缓存命中率', recent: metricText(percent(recentCache), metricColor('cacheRate', recentCache)), total: metricText(percent(totalCache), metricColor('cacheRate', totalCache))},
    {label: '上下文占用', recent: metricText(percent(context), metricColor('quota', context)), total: '—',
      title: context === null ? undefined : `${counts(usage?.last.total_tokens)} / ${counts(usage?.window)} Token`},
  ];
  const cost = metadata?.totals?.cost;
  const receiptCost = !metadata && costReadings(usage?.costs);
  const counters: ConversationDetailRow[] = [
    {label: '会话状态', value: state, title: statusTitle ?? undefined},
    {label: '当前模型', value: model},
    {label: conversationCostHeading(cost, billingMode), value: receiptCost || (cost?.amount == null ? '未提供' : metricText(formatConversationCost(cost), estimatedCostColor(cost.amount,cost.unit))),
      title: cost ? `费率 ${cost.rate_date ?? '未知'}${cost.complete ? '' : ' · 费率或用量覆盖不完整'}` : undefined},
    {label: '模型请求（Round）', value: counts(metadata?.totals?.requests)},
    {label: '用户输入 / 已完成问答', value: metadata ? `${counts(metadata.user_inputs)} / ${counts(metadata.completed_turns)}` : '—'},
    {label: '工具调用（Call）', value: counts(metadata?.totals?.tool_calls)},
    {label: '记录覆盖', value: metadata ? intervalCoverageText(metadata.status,metadata.reasons) : null,
      title: metadata?.reasons.map(reason => coverageReason[reason]).join('、') || undefined},
  ];
  return <div className="conversation-details-overview">
    <section className="conversation-metadata-section">
      <h4>Token 用量</h4>
      <TableFrame label="Token 用量" className="conversation-details-table conversation-token-table"
        header={<><th scope="col">指标</th><th scope="col">最近请求</th><th scope="col">会话累计</th></>}>
        {metrics.map(row => <tr key={row.label} title={row.title}>
          <th scope="row">{row.label}</th><td>{row.recent}</td><td>{row.total}</td>
        </tr>)}
      </TableFrame>
    </section>
    <section className="conversation-metadata-section">
      <h4>会话统计</h4>
      <ConversationValuesTable label="会话统计" rows={counters} />
    </section>
  </div>;
}

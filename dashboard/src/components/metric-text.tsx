import {Fragment} from 'react';
import type {ConversationCostEstimate} from '../lib/api';
import {estimatedCostColor, formatConversationCost} from './estimated-token-cost';

// Only pass a formatted reading, never an account name, date or free-form label.
// Keep units, comparison signs and annotations in the surrounding text color.
export function metricText(reading: string | number | null | undefined, color?: string) {
  if (!color || reading == null) return reading;
  const text = String(reading);
  const match = /[0-9]+(?:[.,\u00a0\u202f][0-9]+)*/.exec(text);
  if (!match) return reading;
  const number = <bdi data-metric-value="" style={{color}}>{match[0]}</bdi>;
  if (match[0] === text) return number;
  return <>{text.slice(0, match.index)}{number}{text.slice(match.index + match[0].length)}</>;
}

export function costReadings(costs: ConversationCostEstimate[] | undefined, complete = true, compact = false) {
  const entries = compact ? costs : costs?.filter(cost => cost.amount != null);
  if (!entries?.length) return null;
  return entries.map((cost, index) => {
    const reading = formatConversationCost({...cost, complete: complete && cost.complete});
    const unit = cost.unit === 'credits' ? 'USD 等值' : cost.unit;
    // Other currencies already have their unit prefixed by the formatter.
    const suffix = !compact && ['credits', 'USD', 'CNY'].includes(cost.unit) ? ' ' + unit : '';
    return <Fragment key={index}>
      {index > 0 && (compact ? ' / ' : ' · ')}
      {metricText(reading, estimatedCostColor(cost.amount, cost.unit))}{suffix}
    </Fragment>;
  });
}

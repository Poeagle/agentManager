import {metricColor} from './usage-color';

/** Remaining capacity. Consumed quota uses the opposite direction. */
export function quotaColor(percent:number|null|undefined) {
  return metricColor('remaining',percent);
}

import {metricColor} from './usage-color';

/** The color encodes the displayed value, including remaining percentages. */
export function quotaColor(percent:number|null|undefined) {
  return metricColor('quota',percent);
}

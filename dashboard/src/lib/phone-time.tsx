import type { ConversationMessage } from './api';
import { automaticConversationContext } from './conversation-context';
import { completionTime } from './conversation-timing';
import { estimatedServerNow, eventTimeMs, formatDisplayTimestamp } from './display-clock';

export function phoneTimeLabel(value: string, previous?: string | null, now = estimatedServerNow()) {
  const time = eventTimeMs(value);
  if (!Number.isFinite(time)) return '';
  const stamp = formatDisplayTimestamp(time);
  if (previous && Math.abs(time - eventTimeMs(previous)) < 5 * 60_000 &&
      stamp.slice(0, 10) === formatDisplayTimestamp(previous).slice(0, 10)) return '';
  const today = formatDisplayTimestamp(now);
  const start = stamp.slice(0, 10) === today.slice(0, 10) ? 11 : stamp.slice(0, 4) === today.slice(0, 4) ? 5 : 0;
  return stamp.slice(start, 16);
}

// One cursor per render, shared across archived and live rows. Ignore hidden
// context records so they cannot leave orphan time labels in the transcript.
export function phoneTimeSeparators() {
  let previous: string | undefined;
  return (message?: ConversationMessage) => {
    if (!message || message.presentation === 'compaction_summary' ||
        (message.role === 'user' && !message.input_source && automaticConversationContext(message.text))) return null;
    const value = message.phase === 'final' ? completionTime(message) : message.timestamp;
    if (!value || !Number.isFinite(Date.parse(value))) return null;
    const label = phoneTimeLabel(value, previous);
    previous = value;
    return label ? <time className="phone-message-time" dateTime={value}
      title={formatDisplayTimestamp(value)}>{label}</time> : null;
  };
}

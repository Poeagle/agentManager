import {ArrowUp, Loader2} from 'lucide-react';

export function ConversationSendButton({disabled, pending, label = '发送消息', title}: {
  disabled: boolean; pending?: boolean; label?: string; title?: string;
}) {
  return <button type="submit" aria-label={label} title={title} disabled={disabled}>
    {pending ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={18} />}
  </button>;
}

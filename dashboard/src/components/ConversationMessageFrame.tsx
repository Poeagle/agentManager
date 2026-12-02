import type {ReactNode} from 'react';

export function ConversationMessageFrame({id, role, phase, streaming, final, heading, bodyClass, children}: {
  id: string; role: 'user' | 'assistant'; phase?: string; streaming?: boolean;
  final?: boolean; heading?: ReactNode; bodyClass?: string; children: ReactNode;
}) {
  return <article className={`session-chat-message ${role}${final ? ' session-chat-message-final' : ''}`}
    data-phase={phase} data-streaming={streaming} data-chat-message-id={id}>
    {heading && <div className={`session-chat-agent${final ? ' session-chat-final-heading' : ''}`}>{heading}</div>}
    <div className={bodyClass || 'session-chat-body'}>{children}</div>
  </article>;
}

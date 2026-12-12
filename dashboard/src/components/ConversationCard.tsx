import type {ReactNode} from 'react';
import {ChevronRight} from 'lucide-react';

export type ConversationCardHeading = {icon:ReactNode;label?:string;title:ReactNode;tooltip?:string;meta?:ReactNode};

export function ConversationCardSummary({icon,label,title,tooltip,meta}:ConversationCardHeading) {
  return <>
    <span className="conversation-card-icon" aria-hidden="true">{icon}</span>
    {label && <span className="conversation-card-label"><span>{label}</span><span aria-hidden="true"> ·</span></span>}
    <strong className="conversation-card-title" title={tooltip ?? (typeof title === 'string' ? title : undefined)}>{title}</strong>
    {meta && <span className="conversation-card-meta">{meta}</span>}
    <ChevronRight size={14} className="conversation-card-chevron" aria-hidden="true" />
  </>;
}

export function ConversationCard({summary,children,className='',open,status}:{
  summary:ConversationCardHeading;children:ReactNode;className?:string;open?:boolean;status?:string;
}) {
  return <details className={`conversation-card ${className}`} open={open} data-status={status}>
    <summary className="conversation-card-trigger"><ConversationCardSummary {...summary}/></summary>
    {children}
  </details>;
}

import {CardPreviewContext} from '../lib/phone-preview-tap';
import {useState,type ReactNode} from 'react';
import {ConversationCardSummary,type ConversationCardHeading} from './ConversationCard';
import {useConversationPreviewActive} from './ConversationImagePreview';
import {Dialog} from './Dialog';

/** Compact conversation entry with a centered, scrollable detail view. */
type Props={title:string;triggerLabel?:string;summary:ConversationCardHeading;children?:ReactNode;actions?:ReactNode;active?:boolean;dialogWidth?:number;
  onDismiss?:()=>void;onClose?:()=>void;renderDialog?:(onClose:()=>void)=>ReactNode};
export function ConversationDialogCard(props:Props) {
  const active = useConversationPreviewActive() && props.active !== false;
  return <DialogCardState key={active?'active':'inactive'} {...props} active={active}/>;
}
function DialogCardState({title,triggerLabel,summary,children,actions,active=true,dialogWidth=1120,renderDialog,onClose,onDismiss}:Props) {
  const [open,setOpen]=useState(false);
  const close=()=>{setOpen(false);onClose?.();};
  return <>
    <button type="button" className="conversation-card-trigger" data-dismissible={onDismiss ? '' : undefined}
      ref={onDismiss && (button => {
        if (!button) return;
        button.addEventListener('dismiss-card', onDismiss);
        return () => button.removeEventListener('dismiss-card', onDismiss);
      })}
      aria-keyshortcuts={onDismiss && 'Delete'} onKeyDown={event => {
        if (event.key === 'Delete') onDismiss?.();
      }}
      aria-label={triggerLabel} aria-haspopup="dialog" aria-expanded={open&&active} onClick={()=>setOpen(true)}>
      <ConversationCardSummary {...summary}/>
    </button>
    {open&&active&&<CardPreviewContext.Provider value={true}>
      {renderDialog ? renderDialog(close) : <Dialog
        title={title}
        size="image"
        width={dialogWidth}
        maxHeight="calc(100dvh - 2 * clamp(24px, 6dvh, 64px))"
        onClose={close}
        actions={actions}
        className="conversation-detail-dialog"
      >{children}</Dialog>}
    </CardPreviewContext.Provider>}
  </>;
}

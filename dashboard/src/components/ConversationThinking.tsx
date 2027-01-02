import { Brain, ChevronRight } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useConversationPreviewActive } from "./ConversationImagePreview";
import { ConversationDetailDialog } from "./ConversationDialogCard";

export function ConversationThinking({
  agentName,
  text,
  streaming,
  previewText = text,
}: {
  agentName: string;
  text: string;
  streaming: boolean;
  previewText?: string;
}) {
  const active = useConversationPreviewActive();
  const [open, setOpen] = useState(false);
  const preview = useRef<HTMLSpanElement>(null);
  const body = text.trim().replace(/\r\n?/g, "\n").replace(/\n(?:[^\S\n]*\n)+/g, "\n");
  const previewBody = previewText.trim().replace(/\r\n?/g, "\n");
  const line = streaming ? previewBody.slice(previewBody.lastIndexOf("\n") + 1) : previewBody.split("\n", 1)[0];
  const summary = line.replaceAll("**", "").trim();
  const label = streaming ? `${agentName} 正在思考` : `${agentName} 的思考过程`;
  useLayoutEffect(() => {
    const node = preview.current;
    if (node) node.scrollLeft = streaming ? node.scrollWidth : 0;
  }, [streaming, summary]);
  if (open && (!active || !body)) setOpen(false);
  if (!body) return null;

  return (
    <>
      <button
        type="button"
        className="session-chat-thinking-block"
        data-streaming={streaming}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Brain size={14} aria-hidden="true" />
        <span>思考</span>
        <span className="session-chat-thinking-preview" ref={preview} aria-hidden="true">
          {summary}
          {streaming && <span className="session-chat-thinking-caret" />}
        </span>
        <ChevronRight className="session-chat-thinking-chevron" size={13} aria-hidden="true" />
      </button>
      {open && (
        <ConversationDetailDialog title={label} onClose={() => setOpen(false)}>
          <div className="session-chat-thinking-body">{body}</div>
        </ConversationDetailDialog>
      )}
    </>
  );
}

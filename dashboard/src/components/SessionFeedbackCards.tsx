import type { PhoneCardDismissals } from '../lib/phone-card-dismissals';
import { useQuery } from '@tanstack/react-query';
import { MessageSquareText } from 'lucide-react';
import { feedbackEndpoint, type FeedbackRecord } from '../lib/session-card-records';
import { fetchJSON } from '../lib/api';
import { ConversationDialogCard } from './ConversationDialogCard';
import { Dialog } from './Dialog';
import { MarkdownFilePreview } from './MarkdownFileView';

function FeedbackPreview({ content }: { content: string }) {
  // Only move the generated header. Keep quotations and lists in the body intact.
  const text = content.replace(/^# [^\r\n]*\r?\n/, '');
  const header = text.match(/^> 项目 ID .*(?:\r?\n> .*)*/)?.[0];
  if (!header) return <MarkdownFilePreview content={text} />;
  const metadata = header.replace(/^> /gm, '- ').replaceAll(' · ', '\n- ');
  return <>
    <MarkdownFilePreview content={text.slice(header.length).replace(/^[\r\n]+/, '')} />
    <footer aria-label="反馈来源">
      <MarkdownFilePreview content={metadata} />
    </footer>
  </>;
}

function FeedbackDetail({ tabId, nativeId, record, onClose }: {
  tabId: string;
  nativeId: string;
  record: FeedbackRecord;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['session-feedback-detail', tabId, nativeId, record.id, record.revision],
    queryFn: ({ signal }) => fetchJSON<{ content: string }>(feedbackEndpoint(tabId, nativeId, record.id), { signal }),
    retry: false,
  });
  return <Dialog title={record.title} hideTitle className="session-feedback-detail" size="image" width={840} onClose={onClose}>
    {detail.isPending ? <p role="status">正在读取反馈…</p>
      : detail.isError ? <div className="flex items-center gap-2" role="alert">
        <span>{detail.error.message}</span>
        <button type="button" className="underline" onClick={() => void detail.refetch()}>重试</button>
      </div>
      : <FeedbackPreview content={detail.data.content} />}
  </Dialog>;
}

export function SessionFeedbackCards({ dismissals, tabId, nativeId, records }: { dismissals?: PhoneCardDismissals; tabId: string; nativeId: string; records: FeedbackRecord[] }) {
  const key = (record: FeedbackRecord) => JSON.stringify([tabId, 'feedback', nativeId, record.id, record.revision]);
  const visible = dismissals ? records.filter(record => !dismissals.hidden.has(key(record))) : records;
  if (!visible.length) return null;
  return <section aria-label="改进反馈" className="session-chat-feedback-cards">
    {visible.map(record => <ConversationDialogCard key={key(record)}
      onDismiss={dismissals && (() => dismissals.dismiss(key(record)))} title={record.title}
      summary={{icon:<MessageSquareText size={14}/>,
        label:record.category === 'skill' ? 'Skill 反馈' : record.category === 'workflow' ? '流程反馈' : '反馈',title:record.title}}
      renderDialog={onClose => <FeedbackDetail tabId={tabId} nativeId={nativeId} record={record} onClose={onClose} />} />)}
  </section>;
}

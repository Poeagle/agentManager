import { useQuery } from '@tanstack/react-query';
import { MessageSquareText } from 'lucide-react';
import { ApiError, fetchJSON } from '../lib/api';
import { ConversationDialogCard } from './ConversationDialogCard';
import { Dialog } from './Dialog';
import { MarkdownFilePreview } from './MarkdownFileView';

type FeedbackRecord = {
  id: string;
  title: string;
  category?: 'workflow' | 'skill';
  created_at: string;
  revision: string;
};

const endpoint = (tabId: string, nativeId: string | null | undefined, recordId?: string) => {
  const query = new URLSearchParams();
  if (nativeId) query.set('native_id', nativeId);
  if (recordId) query.set('record_id', recordId);
  return '/sessions/' + encodeURIComponent(tabId) + '/feedback?' + query;
};

export function useSessionFeedback(tabId: string, nativeId: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['session-feedback', tabId, nativeId],
    queryFn: ({ signal }) => fetchJSON<{ records: FeedbackRecord[] }>(endpoint(tabId, nativeId), { signal }),
    enabled,
    retry: (count, error) => count < 2 && (error instanceof TypeError || error instanceof ApiError && error.status >= 500),
  });
}

function feedbackPreview(content: string) {
  // Only reformat the generated metadata block. Quotes in the feedback body stay intact.
  return content.replace(/^# [^\r\n]*\r?\n/, '').replace(/^> 项目 ID .*(?:\r?\n> .*)*/, metadata =>
    metadata.replace(/^> /gm, '- ').replaceAll(' · ', '\n- '));
}

function FeedbackDetail({ tabId, nativeId, record, onClose }: {
  tabId: string;
  nativeId: string;
  record: FeedbackRecord;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['session-feedback-detail', tabId, nativeId, record.id, record.revision],
    queryFn: ({ signal }) => fetchJSON<{ content: string }>(endpoint(tabId, nativeId, record.id), { signal }),
    retry: false,
  });
  return <Dialog title={record.title} hideTitle className="session-feedback-detail" size="image" width={840} onClose={onClose}>
    {detail.isPending ? <p role="status">正在读取反馈…</p>
      : detail.isError ? <div className="flex items-center gap-2" role="alert">
        <span>{detail.error.message}</span>
        <button type="button" className="underline" onClick={() => void detail.refetch()}>重试</button>
      </div>
      : <MarkdownFilePreview content={feedbackPreview(detail.data.content)} />}
  </Dialog>;
}

export function SessionFeedbackCards({ tabId, nativeId, records }: { tabId: string; nativeId: string; records: FeedbackRecord[] }) {
  return <section aria-label="改进反馈" className="session-chat-feedback-cards">
    {records.map(record => <ConversationDialogCard key={record.id} title={record.title}
      summary={{icon:<MessageSquareText size={14}/>,
        label:record.category === 'skill' ? 'Skill 反馈' : record.category === 'workflow' ? '流程反馈' : '反馈',title:record.title}}
      renderDialog={onClose => <FeedbackDetail tabId={tabId} nativeId={nativeId} record={record} onClose={onClose} />} />)}
  </section>;
}

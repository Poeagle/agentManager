import { useQuery } from '@tanstack/react-query';
import { ChevronRight, MessageSquareText } from 'lucide-react';
import { ApiError, fetchJSON } from '../lib/api';
import { ConversationDialogCard } from './ConversationDialogCard';
import { KnowledgeFileDialog } from './KnowledgeFileDialog';
import { MarkdownFileView } from './MarkdownFileView';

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
  return <KnowledgeFileDialog title={record.title} onClose={onClose}>
    {detail.isPending ? <p role="status">正在读取反馈…</p>
      : detail.isError ? <div className="flex items-center gap-2" role="alert">
        <span>{detail.error.message}</span>
        <button type="button" className="underline" onClick={() => void detail.refetch()}>重试</button>
      </div>
      : <MarkdownFileView content={detail.data.content} />}
  </KnowledgeFileDialog>;
}

export function SessionFeedbackCards({ tabId, nativeId, records }: { tabId: string; nativeId: string; records: FeedbackRecord[] }) {
  return <section aria-label="改进反馈" className="session-chat-feedback-cards">
    {records.map(record => <ConversationDialogCard key={record.id} title={record.title}
      summary={<><MessageSquareText size={14} aria-hidden="true" />
        <span>{record.category === 'skill' ? 'Skill 反馈' : record.category === 'workflow' ? '流程反馈' : '反馈'}</span>
        <strong title={record.title}>{record.title}</strong><ChevronRight size={14} aria-hidden="true" /></>}
      renderDialog={onClose => <FeedbackDetail tabId={tabId} nativeId={nativeId} record={record} onClose={onClose} />} />)}
  </section>;
}

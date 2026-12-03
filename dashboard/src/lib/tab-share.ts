import { fetchJSON, type ConversationMessage } from './api';
import type { ConversationAttachment } from './conversation-attachments';

export type TabSharePermission = 'read' | 'ask';
export const tabShareLabels: Record<TabSharePermission, string> = { read: '只读', ask: '可提问' };

interface TabShareLink {
  id: string;
  permission: TabSharePermission;
  created_at: number;
  expires_at: number;
}
type SharedAttachment = Omit<ConversationAttachment, 'path'> & { id: string };
type SharedMessage = Pick<ConversationMessage, 'id' | 'role' | 'text' | 'timestamp' | 'phase'> & {
  attachments?: SharedAttachment[];
  batch?: Array<{ text: string; attachments: SharedAttachment[] }>;
};
interface SharedTab {
  tab_name: string;
  project_name: string;
  agent: string;
  theme?: string;
  status: string;
  permission: TabSharePermission;
  expires_at: number;
  can_ask: boolean;
  binding: string;
  messages: SharedMessage[];
  next_before: string | null;
}
const managementPath = (id: string) => `/sessions/${encodeURIComponent(id)}/share-links`;
const accessHeaders = (token: string) => ({ Authorization: `Bearer ${token}` });

export function sharedConversationMessage({attachments, batch, ...message}: SharedMessage): ConversationMessage {
  // The common attachment renderer resolves these opaque IDs via the share loader.
  const items = (files: SharedAttachment[] = []) => files.map(({ id, ...file }) => ({ ...file, path: id }));
  return { ...message, attachments: items(attachments),
    ...(batch ? { batch: batch.map(part => ({ text: part.text, attachments: items(part.attachments) })) } : {}) };
}

export const tabShareApi = {
  list: (id: string) => fetchJSON<{ links: TabShareLink[]; can_create: boolean; can_revoke: boolean; can_ask: boolean }>(managementPath(id)),
  create: (id: string, permission: TabSharePermission, expiresAt: number) =>
    fetchJSON<{ link: TabShareLink & {share_path: string} }>(managementPath(id), {
      method: 'POST', body: JSON.stringify({ permission, expires_at: expiresAt }),
    }),
  revoke: (id: string, linkId: string) =>
    fetchJSON<{ ok: boolean }>(`${managementPath(id)}/${encodeURIComponent(linkId)}`, { method: 'DELETE' }),
  read: (token: string, page?: { before: string; binding: string }, signal?: AbortSignal) =>
    fetchJSON<SharedTab>(`/tab-share${page ? '?' + new URLSearchParams(page) : ''}`, {
      credentials: 'omit', headers: accessHeaders(token), signal, referrerPolicy: 'no-referrer',
    }),
  attachment: async (token: string, id: string, signal: AbortSignal) => {
    const response = await fetch('/api/tab-share/attachment', {
      credentials: 'omit', headers: { ...accessHeaders(token), 'X-Tab-Share-Attachment': id }, signal,
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new Error('附件不可用，请确认共享链接仍然有效。');
    return response;
  },
  ask: async (token: string, input: string, binding: string, guardToken?: string) => {
    const response = await fetch('/api/tab-share/input', {
      method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer',
      headers: { ...accessHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, binding, guard_token: guardToken }),
    });
    const body = await response.json().catch(() => null);
    return { ...body, ok: response.ok, status: response.status } as {
      ok: boolean; status: number; error?: string; submission?: string; guard_token?: string;
    };
  },
};

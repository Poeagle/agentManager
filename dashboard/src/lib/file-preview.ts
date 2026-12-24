import {ApiError, fetchJSON, type api} from './api';

export interface PathInfo {path:string;type:'file'|'directory'|'other';version?:string}

export function getConversationPathInfo(path:string,projectId:string|null,signal:AbortSignal) {
  const query=new URLSearchParams({path});
  if(projectId)query.set('project_id',projectId);
  return fetchJSON<PathInfo>(`/files/stat?${query}`,{signal,cache:'no-store'});
}

export type FileReadResult = Awaited<ReturnType<typeof api.files.read>>;

// Only one metadata request or read at a time. A new revision replaces this
// observer when the updated tab commits, so stale reads cannot overtake it.
export function observePreviewFile(
  path: string, projectId: string | undefined, version: string, line: number | undefined,
  files: typeof api.files, onRead: (file: FileReadResult) => void, onError: (message: string | null) => void,
) {
  let timer: number | undefined;
  let current: AbortController | undefined;
  async function check() {
    const controller = new AbortController();
    current = controller;
    const {signal} = controller;
    let delay = 1200;
    try {
      const info = await getConversationPathInfo(path, projectId ?? null, signal);
      if (signal.aborted) return;
      if (info.type !== 'file') throw new Error('此路径已不是普通文件');
      if (info.version && info.version !== version) {
        const file = await files.read(path, undefined, {line, signal});
        if (signal.aborted) return;
        onRead(file);
      }
      onError(null);
    } catch (error) {
      if (signal.aborted) return;
      onError(error instanceof ApiError && error.status === 403 ? '没有权限访问此文件'
        : error instanceof Error ? error.message : '更新预览失败');
      delay = 4000;
    } finally {
      if (!signal.aborted) timer = window.setTimeout(check, delay);
    }
  }
  function stop() {
    window.clearTimeout(timer);
    current?.abort();
  }
  function resume() {
    stop();
    if (!document.hidden) void check();
  }
  document.addEventListener('visibilitychange', resume);
  resume();
  return () => {
    document.removeEventListener('visibilitychange', resume);
    stop();
  };
}

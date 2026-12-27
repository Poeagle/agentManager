import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FolderOpen, Loader2 } from 'lucide-react';
import { api, ApiError, type Project } from '../lib/api';
import { Dialog } from './Dialog';
import { FolderBrowser } from './FolderBrowser';
import './ProjectOpenDialog.css';

function projectError(error: Error) {
  if (error instanceof ApiError) {
    if (error.status === 409) return '该目录已添加为项目，请选择其他目录。';
    if (error.status === 400) return '请选择服务器上已存在的目录。';
    if (error.status === 403) return '没有添加项目权限，请联系管理员。';
  }
  return '无法确认项目是否已添加，请检查网络并刷新项目列表。';
}

export function PhoneProjectDialog({ onClose, onCreated }: {
  onClose: () => void;
  onCreated: (project: Project) => void;
}) {
  const [path, setPath] = useState('');
  const [customName, setCustomName] = useState<string>();
  const [browserPath, setBrowserPath] = useState<string | null>(null);
  const name = customName ?? path.trim().replace(/\/+$/, '').split('/').pop() ?? '';
  const create = useMutation({
    mutationFn: api.projects.create,
    retry: false,
    onSuccess: ({ project }) => onCreated(project),
  });
  const ready = name.trim() && name.trim().length <= 128 && path.trim() && browserPath === null && !create.isPending;
  function changePath(value: string) {
    if (!customName?.trim()) setCustomName(undefined);
    setPath(value);
    setBrowserPath(null);
    create.reset();
  }
  return <Dialog title="添加项目" hideTitle onClose={onClose} busy={create.isPending}
    className="phone-create-dialog" maxHeight="100%"
    actions={<>
      <h3 className="phone-create-title">添加项目</h3>
      <button type="button" className="phone-create-confirm" disabled={!ready}
        onMouseDown={event => event.preventDefault()}
        onClick={() => create.mutate({ name: name.trim(), path: path.trim() })}>
        {create.isPending ? <Loader2 size={16} aria-label="正在创建" className="animate-spin" /> : '创建'}
      </button>
    </>}>
    <div className="project-open-form phone-project-form" data-phone-create>
      <div className="project-open-mode">
        <label htmlFor="phone-project-name">名称</label>
        <input type="text" id="phone-project-name" aria-label="项目名称" placeholder="默认使用目录名"
          autoComplete="off" maxLength={128} value={name} disabled={create.isPending}
          onChange={event => { setCustomName(event.target.value); create.reset(); }} />
      </div>
      <div className="project-open-mode">
        <label htmlFor="phone-project-path">路径</label>
        <div className="flex min-w-0 items-center">
          <input type="text" id="phone-project-path" aria-label="项目路径" placeholder="输入服务器目录"
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            value={path} disabled={create.isPending} onChange={event => changePath(event.target.value)} />
          <button type="button" className="project-open-preflight shrink-0" aria-label="浏览目录"
            aria-expanded={browserPath !== null} disabled={create.isPending}
            onClick={() => { create.reset(); setBrowserPath(browserPath === null ? path.trim() : null); }}>
            <FolderOpen size={18} aria-hidden />浏览
          </button>
        </div>
      </div>
      {browserPath !== null && <div className="phone-project-browser">
        <FolderBrowser navigation={{ path: browserPath, onChange: setBrowserPath }} onSelect={changePath} />
      </div>}
      {name.trim().length > 128 && <p role="alert" className="project-open-error">项目名称不能超过 128 个字符。</p>}
      {create.isError && <p role="alert" className="project-open-error">{projectError(create.error)}</p>}
    </div>
  </Dialog>;
}

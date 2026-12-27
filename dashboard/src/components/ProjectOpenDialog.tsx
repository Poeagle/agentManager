import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Loader2, FolderOpen } from 'lucide-react';
import './ProjectOpenDialog.css';
import type { Project } from '../lib/api';
import { projectOpenModes, type ProjectOpenMode } from './project-open-modes';
import { TableActionButton } from './table/TableActions';
import { Dialog } from './Dialog';

export function ProjectOpenDialog({ project, onClose, onOpen, sessionOnly=false, busy = false, error, title = '打开项目',renderOptions,isChoiceReady,harnessUrl,onModeChange }: {
  project: Project; onClose: () => void;
  onOpen: (mode: ProjectOpenMode, cli?: string) => void;
  sessionOnly?:boolean; busy?: boolean; error?: string; title?: string; harnessUrl?: string;
  onModeChange?: (id:string) => void;
  renderOptions?: (mode: ProjectOpenMode, cli?: string) => ReactNode;
  isChoiceReady?: (mode: ProjectOpenMode, cli?: string) => boolean;
}) {
  const modeId = useId();
  const modeControl = useRef<HTMLSelectElement>(null);
  const options = projectOpenModes(project, harnessUrl).filter(item=>!sessionOnly || item.mode==='session');
  const [selected, setSelected] = useState<string>(options[0]?.id ?? '');
  const choice = options.find((option) => option.id === selected) ?? options[0];
  const ready = !!choice && !busy && (isChoiceReady?.(choice.mode,choice.cli) ?? true);
  function openChoice() {
    if (choice && ready) onOpen(choice.mode, choice.cli);
  }
  return <Dialog title={`${title} · ${project.name}`} onClose={onClose} busy={busy} initialFocus={modeControl}
    hideTitle={sessionOnly}
    actions={sessionOnly && <>
      <h3 className="phone-create-title">{title}<small>{project.name}</small></h3>
      <button type="button" className="phone-create-confirm" disabled={!ready}
        aria-label={busy ? '正在创建' : '新建 agent'}
        onMouseDown={event => event.preventDefault()} onClick={openChoice}>
        {busy ? <Loader2 size={16} className="animate-spin" /> : '创建'}
      </button>
    </>}
    className={sessionOnly?'phone-create-dialog':undefined} maxHeight={sessionOnly?'100%':undefined}>
    <form className="project-open-form" data-phone-create={sessionOnly || undefined} onSubmit={(event) => { event.preventDefault(); if (!sessionOnly) openChoice(); }}>
      {!sessionOnly && <p className="project-open-path" title={project.path}><FolderOpen size={14} aria-hidden="true"/><span>{project.path}</span></p>}
      <div className="project-open-mode">
        <label htmlFor={modeId}>{sessionOnly?'类型':'选择打开方式'}</label>
        <div className="project-open-select-wrap">
          <select
            ref={modeControl}
            id={modeId}
            value={choice?.id ?? ''}
            disabled={busy || !choice}
            onChange={event => {
              const next = event.currentTarget.value;
              if (next === choice?.id) return;
              onModeChange?.(next);
              setSelected(next);
            }}
          >
            {!choice && <option value="">暂无可用方式</option>}
            {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </div>
      </div>
      {!choice && <p className="project-open-message">该项目尚未授权任何会话打开方式。</p>}
      {choice&&renderOptions?.(choice.mode,choice.cli)}
      {error && <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--error)' }}>{error}</p>}
      {!sessionOnly && <footer className="project-open-footer"><TableActionButton disabled={busy} onClick={onClose}>取消</TableActionButton>
        <TableActionButton type="submit" disabled={!ready} style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{busy ? '正在创建…' : choice?.mode === 'deepseek-harness' ? '打开 agent' : '新建 agent'}</TableActionButton></footer>}
    </form>
  </Dialog>;
}

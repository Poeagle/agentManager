import { useState, useRef, type RefObject } from 'react';
import { CodeXml, FileText } from 'lucide-react';
import { ScheduleDialog } from './ScheduleDialog';
import './ProgramResults.css';

const tokens = [
  ['上一步状态', 'previous.status'],
  ['结构化结果', 'previous.result'],
  ['摘要', 'previous.summary'],
  ['原始输出', 'previous.output'],
  ['任务 ID', 'task_id'],
  ['运行 ID', 'run_id'],
];

type TextProps = {
  label: string;
  value: string;
  change?: (value: string) => void;
  code?: boolean;
  placeholder?: string;
  maxLength?: number;
  stage?: 'first' | 'dependent';
  buttonRef?: RefObject<HTMLButtonElement | null>;
};

export function ScheduleText({ label, value, change, code, stage, maxLength, placeholder, buttonRef }: TextProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const action = (change ? '编辑' : '查看') + (stage ? ' ' : '') + label;
  const Icon = code ? CodeXml : FileText;
  function apply() {
    if (draft === null || !change) return;
    change(draft);
    setDraft(null);
  }
  function insert(token: string) {
    const el = input.current!;
    const pos = el.selectionStart;
    const next = el.value.slice(0, pos) + token + el.value.slice(el.selectionEnd);
    if (maxLength && next.length > maxLength) return;
    setDraft(next);
    el.focus();
    requestAnimationFrame(() => el.setSelectionRange(pos + token.length, pos + token.length));
  }
  return (
    <section className="schedule-text">
      <button
        type="button"
        ref={buttonRef}
        data-code-editor={code || undefined}
        aria-haspopup="dialog"
        onClick={() => setDraft(value)}
      >
        <Icon size={15} />
        {action}
      </button>
      <span className="truncate">{value.trim() ? (code ? value.split('\n').length + ' 行' : value) : '未填写'}</span>
      {draft !== null && (
        <ScheduleDialog
          title={action}
          initialFocus={input}
          className="schedule-text-dialog"
          onClose={() => setDraft(null)}
          onKeyDown={(event) => {
            if (change && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              event.stopPropagation();
              apply();
            }
          }}
          actions={
            change && (
              <>
                <button type="button" className="text-xs" onClick={() => setDraft(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs text-white"
                  onClick={apply}
                >
                  应用
                </button>
              </>
            )
          }
        >
          {stage && (
            <div className="workflow-tokens">
              插入
              {tokens
                .filter(([, key]) => stage !== 'first' || !key.startsWith('previous.'))
                .map(([name, key]) => (
                  <button type="button" key={key} title={'{{' + key + '}}'} onClick={() => insert('{{' + key + '}}')}>
                    {name}
                  </button>
                ))}
            </div>
          )}
          <textarea
            ref={input}
            aria-label={code ? '程序代码' : label}
            className={code ? 'font-mono' : ''}
            spellCheck={false}
            readOnly={!change}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={placeholder}
            maxLength={maxLength}
          />
          <footer>
            {stage === 'dependent' && (
              <span>
                {draft.includes('previous.')
                  ? '只传入选中的字段，可用 {{previous.result.字段名}} 取值。'
                  : '未指定上一步字段时，自动附上上一步完整输出。'}
              </span>
            )}
            <span>{change ? '应用到草稿，保存任务后生效' : '只读'}</span>
          </footer>
        </ScheduleDialog>
      )}
    </section>
  );
}

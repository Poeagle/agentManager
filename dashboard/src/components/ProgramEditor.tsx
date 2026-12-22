import { WorkflowGraph } from './WorkflowGraph';
import { stageDependencies } from '../../../server/src/shared/schedule';
import { ScriptPreview } from './ScriptPreview';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ScheduledProgram, type WorkflowStage } from '../lib/api';
import './ProgramResults.css';

export function ProgramEditor({
  config,
  change,
  projectId,
  root,
  projects,
  fixed,
  projectStatus,
  active,
  select,
}: {
  active: number;
  select: (index: number) => void;
  config: ScheduledProgram;
  change: (program: ScheduledProgram) => void;
  projectId: string;
  root?: string;
  projects?: readonly { id: string; name: string }[];
  fixed?: boolean;
  projectStatus?: string;
}) {
  const set = (value: Partial<ScheduledProgram>) => change({ ...config, ...value });
  return (
    <section className="program-editor" aria-label="程序配置">
      <p>
        {projects ? '结果留在目标渠道会话。' : '结果留在目标 agent。'}
        程序可读写执行项目，仅运行可信代码。上次未结束时跳过本次。
      </p>
      {projects && (
        <label>
          执行项目
          <select
            required
            value={projectId}
            disabled={fixed}
            onChange={(e) =>
              set({
                execution_project_id: e.target.value,
                script: config.source != null || config.steps ? undefined : '',
                cwd: undefined,
                interpreter: undefined,
              })
            }
          >
            <option value="">{projectStatus ?? (projects.length ? '请选择执行项目' : '没有可用终端权限的项目')}</option>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {config.runtime === 'workflow' ? (
        <WorkflowEditor
          active={active}
          select={select}
          steps={config.steps ?? []}
          change={(steps) => set({ steps })}
          root={root}
          projectId={projectId}
        />
      ) : (
        <ScriptEditor config={config} change={change} projectId={projectId} root={root} />
      )}
      <div>
        <label>
          站内通知
          <select
            value={config.notify ?? 'never'}
            onChange={(e) => set({ notify: e.target.value as ScheduledProgram['notify'] })}
          >
            <option value="never">关闭</option>
            <option value="alerts">异常及恢复</option>
            <option value="always">每次通知</option>
          </select>
        </label>
        {config.notify && config.notify !== 'never' && (
          <label>
            渠道同步
            <select
              value={config.channel_notify ? 'yes' : 'no'}
              onChange={(e) => set({ channel_notify: e.target.value === 'yes' })}
            >
              <option value="no">关闭</option>
              <option value="yes">发送摘要给已订阅完成通知的渠道</option>
            </select>
          </label>
        )}
        {config.runtime !== 'workflow' && (
          <label>
            交给 AI 分析
            <select
              value={config.analyze ?? 'never'}
              onChange={(e) => set({ analyze: e.target.value as ScheduledProgram['analyze'] })}
            >
              <option value="never">不自动调用</option>
              <option value="alerts">异常或失败</option>
              <option value="signal">程序请求时</option>
              <option value="always">每次执行后</option>
            </select>
          </label>
        )}
      </div>
      <p>
        每次执行生成一张卡片。
        {config.runtime === 'workflow'
          ? 'AI 阶段在绑定的 agent 中执行。'
          : !config.analyze || config.analyze === 'never'
            ? '仅在后续对话提示运行 ID，不自动调用 AI。'
            : '满足分析规则时会调用模型。'}
      </p>
    </section>
  );
}

function ScriptEditor({
  config,
  change,
  projectId,
  root,
}: {
  config: ScheduledProgram;
  change: (p: ScheduledProgram) => void;
  projectId: string;
  root?: string;
}) {
  const [sourceDraft, setSourceDraft] = useState('');
  const [scriptDraft, setScriptDraft] = useState('');
  const [folder, setFolder] = useState<string | null>(null);
  const listing = useQuery({
    queryKey: ['program-scripts', projectId, folder],
    queryFn: ({ signal }) => api.files.list(root + '/' + folder, false, projectId, signal),
    enabled: !!root && folder !== null,
  });
  const set = (value: Partial<ScheduledProgram>) => change({ ...config, ...value });
  const inline = config.source !== undefined;
  return (
    <section className="program-editor">
      <div>
        <label>
          程序类型
          <select
            value={config.runtime}
            onChange={(e) => set({ runtime: e.target.value as ScheduledProgram['runtime'] })}
          >
            <option value="python">Python</option>
            <option value="node">Node.js</option>
            <option value="shell">Bash</option>
          </select>
        </label>
        <label>
          程序来源
          <select
            value={inline ? 'source' : 'script'}
            onChange={(e) => {
              if (inline) setSourceDraft(config.source ?? '');
              else setScriptDraft(config.script ?? '');
              setFolder(null);
              set(
                e.target.value === 'source'
                  ? { script: undefined, source: sourceDraft }
                  : { source: undefined, script: scriptDraft },
              );
            }}
          >
            <option value="script">项目脚本</option>
            <option value="source">在线编写</option>
          </select>
        </label>
        {!inline && (
          <>
            <label className="grow">
              脚本文件
              <input
                required
                placeholder="scripts/monitor.py"
                value={config.script ?? ''}
                onChange={(e) => set({ script: e.target.value })}
              />
            </label>
            {root && (
              <button type="button" onClick={() => setFolder(folder === null ? '' : null)}>
                {folder === null ? '选择文件' : '收起文件'}
              </button>
            )}
          </>
        )}
      </div>
      {!inline && <ScriptPreview key={config.script} program={config} projectId={projectId} root={root} />}
      {!inline && folder !== null && (
        <div className="max-h-40 overflow-auto">
          {folder && (
            <button type="button" onClick={() => setFolder(folder.split('/').slice(0, -1).join('/'))}>
              上一级
            </button>
          )}
          {listing.isLoading
            ? '读取中…'
            : listing.isError
              ? '目录读取失败'
              : listing.data?.files.length === 0
                ? '空目录'
                : listing.data?.files.map((f) => {
                    const path = (folder ? folder + '/' : '') + f.name;
                    return (
                      <button
                        type="button"
                        key={path}
                        onClick={() => {
                          if (f.type === 'directory') setFolder(path);
                          else {
                            set({ script: path });
                            setFolder(null);
                          }
                        }}
                      >
                        {f.name}
                        {f.type === 'directory' ? '/' : ''}
                      </button>
                    );
                  })}
        </div>
      )}
      {inline && (
        <label>
          程序代码
          <textarea
            required
            rows={6}
            spellCheck={false}
            value={config.source}
            onChange={(e) => set({ source: e.target.value })}
          />
        </label>
      )}
      <details>
        <summary>运行参数、工作目录与超时 · {config.timeout ?? 300} 秒</summary>
        <div>
          <label className="grow">
            工作目录
            <input
              placeholder="项目根目录"
              value={config.cwd ?? ''}
              onChange={(e) => set({ cwd: e.target.value || undefined })}
            />
          </label>
          <label className="grow">
            解释器
            <input
              placeholder="系统默认或 .venv/bin/python"
              value={config.interpreter ?? ''}
              onChange={(e) => set({ interpreter: e.target.value || undefined })}
            />
          </label>
          <label>
            超时（秒）
            <input
              type="number"
              min={1}
              max={3600}
              required
              value={config.timeout ?? 300}
              onChange={(e) => set({ timeout: Number(e.target.value) })}
            />
          </label>
        </div>
        <label>
          运行参数（每行一个）
          <textarea
            rows={2}
            value={config.args?.join('\n') ?? ''}
            onChange={(e) => set({ args: e.target.value ? e.target.value.split('\n') : [] })}
          />
        </label>
      </details>
    </section>
  );
}

const tokens = [
  ['上一步状态', 'previous.status'],
  ['结构化结果', 'previous.result'],
  ['摘要', 'previous.summary'],
  ['原始输出', 'previous.output'],
  ['任务 ID', 'task_id'],
  ['运行 ID', 'run_id'],
];

function StagePrompt({
  stage,
  first,
  update,
}: {
  stage: Extract<WorkflowStage, { runtime: 'ai' }>;
  first: boolean;
  update: (s: WorkflowStage) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  function insert(token: string) {
    const el = input.current!;
    const pos = el.selectionStart;
    update({ ...stage, prompt: stage.prompt.slice(0, pos) + token + stage.prompt.slice(el.selectionEnd) });
    el.focus();
    requestAnimationFrame(() => el.setSelectionRange(pos + token.length, pos + token.length));
  }
  return (
    <>
      <label>
        AI 提示词
        <textarea
          required
          ref={input}
          rows={4}
          maxLength={16000}
          value={stage.prompt}
          placeholder={
            first ? '描述本阶段的任务和输出格式' : '根据 {{previous.status}} 和 {{previous.result}} 生成本次运行报告'
          }
          onChange={(e) => update({ ...stage, prompt: e.target.value })}
        />
      </label>
      <div className="workflow-tokens">
        插入
        {tokens
          .filter(([, key]) => !first || !key.startsWith('previous.'))
          .map(([label, key]) => (
            <button type="button" key={key} title={'{{' + key + '}}'} onClick={() => insert('{{' + key + '}}')}>
              {label}
            </button>
          ))}
      </div>
      {!first && (
        <p>
          {stage.prompt.includes('previous.')
            ? '只传入选中的字段，可用 {{previous.result.字段名}} 取值。'
            : '未指定上一步字段时，自动附上上一步完整输出。'}
        </p>
      )}
    </>
  );
}

function WorkflowEditor({
  active,
  select,
  steps,
  change,
  root,
  projectId,
}: {
  active: number;
  select: (index: number) => void;
  steps: WorkflowStage[];
  change: (list: WorkflowStage[]) => void;
  root?: string;
  projectId: string;
}) {
  const i = Math.min(active, steps.length - 1);
  const stage = steps[i];
  const deps = stageDependencies(stage, i);
  const linked = steps.some((s) => s.depends_on !== undefined);
  const passesResult = steps.some((s, j) => stageDependencies(s, j).includes(i + 1));
  const referenced = steps.some((s) => s.depends_on?.includes(i + 1));
  function connect(parents: number[]) {
    const depends_on = parents.length === 1 && parents[0] === i ? undefined : parents;
    update({ ...stage, depends_on, when: parents.length ? stage.when : undefined });
  }
  function apply(list: WorkflowStage[], index: number) {
    select(index);
    change(list.map((s, j) => (!j ? { ...s, when: undefined } : s)));
  }
  function move(to: number) {
    const list = steps.slice();
    list.splice(to, 0, ...list.splice(i, 1));
    apply(list, to);
  }
  function update(value: WorkflowStage) {
    change(steps.map((s, j) => (j === i ? value : s)));
  }
  return (
    <section className="program-editor workflow-editor" aria-label="阶段编排">
      <WorkflowGraph label="选择阶段" steps={steps} selected={i} select={select} />
      <div>
        <button
          type="button"
          onClick={() => apply([...steps, { runtime: 'python', name: '执行程序', script: '' }], steps.length)}
        >
          ＋ 添加程序
        </button>
        <button
          type="button"
          onClick={() => apply([...steps, { runtime: 'ai', name: 'AI 处理', prompt: '' }], steps.length)}
        >
          ＋ 添加 AI
        </button>
        <button
          type="button"
          disabled={!i || linked}
          title={linked ? '有自定义依赖时请直接修改上游节点' : undefined}
          onClick={() => move(i - 1)}
        >
          前移
        </button>
        <button
          type="button"
          disabled={i === steps.length - 1 || linked}
          title={linked ? '有自定义依赖时请直接修改上游节点' : undefined}
          onClick={() => move(i + 1)}
        >
          后移
        </button>
        <button
          type="button"
          disabled={steps.length <= 1 || referenced}
          title={referenced ? '请先解除下游依赖' : undefined}
          onClick={() =>
            apply(
              steps
                .filter((_, j) => j !== i)
                .map((s) => ({ ...s, depends_on: s.depends_on?.map((n) => (n > i + 1 ? n - 1 : n)) })),
              Math.max(0, i - 1),
            )
          }
        >
          删除阶段
        </button>
      </div>
      <div>
        <label className="grow">
          阶段名称
          <input
            required
            maxLength={100}
            value={stage.name}
            onChange={(e) => update({ ...stage, name: e.target.value })}
          />
        </label>
        <label>
          执行者
          <select
            value={stage.runtime === 'ai' ? 'ai' : 'program'}
            onChange={(e) =>
              update({
                name: stage.name,
                depends_on: stage.depends_on,
                when: stage.when,
                ...(e.target.value === 'ai' ? { runtime: 'ai', prompt: '' } : { runtime: 'python', script: '' }),
              })
            }
          >
            <option value="program">程序</option>
            <option value="ai">AI</option>
          </select>
        </label>
        {deps.length > 0 && (
          <label>
            执行条件
            <select
              aria-label="阶段执行条件"
              value={stage.when ?? 'success'}
              onChange={(e) => update({ ...stage, when: e.target.value as WorkflowStage['when'] })}
            >
              <option value="success">依赖全部成功</option>
              <option value="always">完成后执行（含失败）</option>
            </select>
          </label>
        )}
        {stage.runtime === 'ai' && (
          <label>
            超时（秒）
            <input
              aria-label="阶段超时（秒）"
              type="number"
              min={1}
              max={3600}
              required
              value={stage.timeout ?? 300}
              onChange={(e) => update({ ...stage, timeout: Number(e.target.value) })}
            />
          </label>
        )}
      </div>
      {i > 0 && (
        <div role="group" aria-label="选择上游阶段" className="workflow-dependencies">
          <span>依赖</span>
          <button type="button" aria-pressed={!deps.length} onClick={() => connect([])}>
            独立启动
          </button>
          {steps.slice(0, i).map((s, j) => (
            <button
              key={j}
              type="button"
              aria-pressed={deps.includes(j + 1)}
              onClick={() =>
                connect(deps.includes(j + 1) ? deps.filter((n) => n !== j + 1) : [...deps, j + 1].sort((a, b) => a - b))
              }
            >
              {j + 1} · {s.name || '未命名'}
            </button>
          ))}
          {deps.length > 1 && (
            <p>
              等待全部上游，输入按阶段编号取值，如{' '}
              {stage.runtime === 'ai' ? '{{previous.result.' + deps[0] + '}}' : 'input["' + deps[0] + '"]'}。
            </p>
          )}
        </div>
      )}
      {passesResult && <p>有后续阶段，请只输出 JSON，字段由任务自行定义。</p>}
      {stage.runtime === 'ai' ? (
        <StagePrompt key={i} first={!deps.length} stage={stage} update={update} />
      ) : (
        <>
          {deps.length > 0 && <p>程序从标准输入（stdin）读取上游 JSON。</p>}
          <ScriptEditor
            key={i}
            config={stage}
            change={(p) => update({ ...stage, ...p } as WorkflowStage)}
            root={root}
            projectId={projectId}
          />
        </>
      )}
    </section>
  );
}

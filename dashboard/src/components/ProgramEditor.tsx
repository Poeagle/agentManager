import { ScriptPreview } from './ScriptPreview';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ScheduledProgram } from '../lib/api';
import './ProgramResults.css';

export function ProgramEditor({
  config,
  change,
  projectId,
  root,
  projects, fixed, projectStatus,
}: {
  config: ScheduledProgram;
  change: (program: ScheduledProgram) => void;
  projectId: string;
  root?: string;
  projects?: readonly {id:string; name:string}[];
  fixed?: boolean;
  projectStatus?: string;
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
    <section className="program-editor" aria-label="程序配置">
      <p>{projects ? '结果留在目标渠道会话。' : '结果留在目标 agent。'}程序可读写执行项目，仅运行可信代码。上次未结束时跳过本次。</p>
      <div>
        {projects && <label>执行项目
          <select required value={projectId} disabled={fixed} onChange={e => set({
            execution_project_id:e.target.value, script:inline ? undefined : '', cwd:undefined, interpreter:undefined,
          })}>
            <option value="">{projectStatus ?? (projects.length ? '请选择执行项目' : '没有可用终端权限的项目')}</option>
            {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>}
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
            onChange={e => {
              if (inline) setSourceDraft(config.source ?? '');
              else setScriptDraft(config.script ?? '');
              setFolder(null);
              set(e.target.value === 'source' ? {script: undefined, source: sourceDraft} : {source: undefined, script: scriptDraft});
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
      {!inline && <ScriptPreview key={config.script} program={config} projectId={projectId} root={root}/>}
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
      <div>
        <label>
          对话展示
          <select
            value={config.display ?? 'each'}
            onChange={(e) => set({ display: e.target.value as ScheduledProgram['display'] })}
          >
            <option value="each">每次展示</option>
            <option value="merge">合并展示</option>
            <option value="alerts">仅异常及恢复</option>
            <option value="digest">定期汇总</option>
            <option value="silent">静默执行</option>
          </select>
        </label>
        {config.display === 'digest' && (
          <label>
            汇总周期
            <select
              value={config.period ?? 'hour'}
              onChange={(e) => set({ period: e.target.value as ScheduledProgram['period'] })}
            >
              <option value="hour">每小时</option>
              <option value="day">每天</option>
            </select>
          </label>
        )}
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
      </div>
      <p>{config.display === 'silent' ? '仅保留执行历史。' : '运行后可在任务中查看历史。'}
        {!config.analyze || config.analyze === 'never' ? '独立运行，不调用模型。' : '满足分析规则时会调用模型。'}</p>
    </section>
  );
}

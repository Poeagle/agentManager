import { useRef, useState } from 'react';
import { Bell, BellOff } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthStatus } from '../lib/api';
import {
  platformAiApi,
  channelTabsKey,
  type AgentNotice,
  type ProjectNotificationSettings as Settings,
} from '../lib/platform-ai';
import { Dialog } from './Dialog';
import { ReadingToolButton } from './ReadingToolButton';

const key = ['platform-ai-project-notifications'];
export function useNotices(enabled = true) {
  const user = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user?.id;
  return useQuery({
    queryKey: [...key, user],
    queryFn: platformAiApi.projectNotifications,
    enabled,
    retry: false,
    staleTime: 15000,
  });
}
const modes = { inherit: '继承项目', custom: '自定义', off: '关闭' };
const policies = { smart: '智能判断', always: '每次完成', alerts: '仅异常和需要输入' };
const hint = 'text-xs leading-5 text-[var(--text-secondary)] break-words';
export function effectiveTargets(data: Settings | undefined, project: string, agent?: string, completion = false) {
  const pref = data?.agents?.find((a) => a.id === agent && a.project_id === project);
  const rules =
    pref?.mode === 'custom'
      ? [...(data?.rules ?? []), ...(data?.custom_rules ?? [])].filter((r) =>
          pref.recipient_ids.includes(r.recipient_id),
        )
      : pref?.mode === 'off'
        ? []
        : (data?.rules ?? []);
  return rules
    .filter((r) => r.project_id === project && r.enabled && (!completion || r.on_complete))
    .flatMap((r) => {
      const target = data?.recipients.find((c) => c.id === r.recipient_id);
      return target ? [target] : [];
    });
}
type Scope = { project: string; ids?: string[] };
export function NoticeBell({ project, id }: { project: string; id: string }) {
  const query = useNotices(),
    [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pref = query.data?.agents?.find((a) => a.id === id);
  const targets = effectiveTargets(query.data, project, id);
  if (query.data && !query.data.projects.some((p) => p.id === project)) return null;
  const status = query.isPending
    ? '读取中'
    : query.isError
      ? '读取失败，点击重试'
      : [modes[pref?.mode ?? 'inherit'], targets.map((t) => t.name).join('、') || '无有效渠道'].join(' · ');
  const Icon = targets.length || !query.data ? Bell : BellOff;
  return (
    <>
      <ReadingToolButton
        ref={trigger}
        aria-label={'渠道通知 · ' + status}
        aria-haspopup="dialog"
        className="relative"
        onClick={() => setOpen(true)}
      >
        <Icon size={14} aria-hidden />
        {targets.length > 0 && pref?.mode === 'custom' && (
          <i className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
        )}
      </ReadingToolButton>
      {open && (
        <NoticeSettings
          project={project}
          ids={[id]}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}

export function NoticeSettings({ project, ids, onClose }: Scope & { onClose: () => void }) {
  const query = useNotices(),
    client = useQueryClient();
  const [next, setNext] = useState<Scope>({ project, ids });
  const selected = next.ids;
  const agents = query.data?.agents?.filter((a) => a.project_id === project) ?? [];
  const agent = agents.find((a) => a.id === selected?.[0]);
  const title = selected
    ? '渠道通知 · ' + (selected.length > 1 ? selected.length + ' 个 agent' : (agent?.name ?? '当前 agent'))
    : '项目通知 · ' + (query.data?.projects.find((p) => p.id === project)?.name ?? '默认渠道');
  const save = useMutation({
    mutationFn: platformAiApi.setNotification,
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        client.invalidateQueries({ queryKey: channelTabsKey }),
      ]);
      onClose();
    },
  });
  return (
    <Dialog title={title} onClose={onClose} busy={save.isPending} width={432}>
      {query.isPending ? (
        <p role="status">读取中…</p>
      ) : query.isError ? (
        <p role="alert">
          {query.error.message} <button onClick={() => query.refetch()}>重试</button>
        </p>
      ) : (
        <Selection
          key={selected?.join() ?? project}
          project={project}
          ids={selected}
          data={query.data}
          agents={agents}
          select={(id) => setNext({ project, ids: [id] })}
          back={!ids && selected ? () => setNext({ project }) : onClose}
          save={save.mutate}
          busy={save.isPending}
          error={save.error?.message}
        />
      )}
    </Dialog>
  );
}
function Selection({
  project,
  ids,
  data,
  agents,
  select,
  back,
  save,
  busy,
  error,
}: Scope & {
  data: Settings;
  agents: AgentNotice[];
  select: (id: string) => void;
  back: () => void;
  save: (value: Parameters<typeof platformAiApi.setNotification>[0]) => void;
  busy: boolean;
  error?: string;
}) {
  const pref = ids?.length === 1 ? agents.find((a) => a.id === ids[0]) : undefined;
  const [mode, setMode] = useState<AgentNotice['mode']>(pref?.mode ?? 'inherit');
  const [policy, setPolicy] = useState<AgentNotice['policy']>(pref?.policy ?? 'smart');
  const defaults = effectiveTargets(data, project);
  const [checked, setChecked] = useState(
    () => new Set((pref?.mode === 'custom' ? effectiveTargets(data, project, pref.id) : defaults).map((t) => t.id)),
  );
  const custom = agents.filter((a) => a.mode !== 'inherit');
  const targets = data.recipients.filter(
    (t) =>
      checked.has(t.id) ||
      (!t.id.startsWith('binding:') &&
        !data.rules.some(
          (r) =>
            r.project_id === project && r.recipient_id.startsWith('binding:') && t.id === 'chat:' + r.conversation_id,
        )),
  );
  const pick = !ids || mode === 'custom';
  return (
    <fieldset className="min-w-0 space-y-3 text-sm" disabled={busy}>
      {ids && (
        <div className="flex gap-0.5 rounded-md bg-[var(--bg-secondary)] p-0.5">
          {(Object.keys(modes) as Array<AgentNotice['mode']>).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              className="flex-1 rounded py-1 text-xs hover:text-[var(--accent)] aria-pressed:bg-[var(--bg-primary)] aria-pressed:text-[var(--accent)] aria-pressed:shadow-sm"
              onClick={() => setMode(m)}
            >
              {modes[m]}
            </button>
          ))}
        </div>
      )}
      {pick ? (
        <div>
          <div className="mb-1 flex items-center justify-between text-xs">
            <strong>{ids ? '只通知所选会话' : '默认接收会话'}</strong>
            <span className={hint}>已选 {checked.size}</span>
          </div>
          <div className="max-h-52 overflow-y-auto rounded-md border border-[var(--border)] p-1">
            {targets.map((t) => (
              <label
                key={t.id}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-[var(--bg-secondary)]"
              >
                <input
                  type="checkbox"
                  className="accent-[var(--accent)]"
                  checked={checked.has(t.id)}
                  onChange={(e) => {
                    const set = new Set(checked);
                    if (e.target.checked) set.add(t.id);
                    else set.delete(t.id);
                    setChecked(set);
                  }}
                />
                <span className="min-w-0 break-words">{t.name}</span>
              </label>
            ))}
            {!targets.length && <p className={'p-2 ' + hint}>请先在 SuperAgent 中绑定渠道会话。</p>}
          </div>
        </div>
      ) : (
        <p className={hint}>
          {mode === 'off'
            ? '普通对话和定时任务均停止向渠道发送通知。'
            : defaults.map((t) => t.name).join('、') || '项目尚未配置默认接收会话。'}
        </p>
      )}
      {ids && mode !== 'off' && (
        <label className="flex flex-wrap items-center justify-between gap-2 text-xs">
          普通对话
          <select
            className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1"
            value={policy}
            onChange={(e) => setPolicy(e.target.value as AgentNotice['policy'])}
          >
            {Object.entries(policies).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {!ids && (
        <details className={hint}>
          <summary className="cursor-pointer">
            {agents.length - custom.length} 个继承项目 · {custom.length} 个独立设置
          </summary>
          <div className="max-h-40 overflow-auto">
            {agents.map((a) => (
              <button
                type="button"
                key={a.id}
                className="flex w-full justify-between gap-2 py-1 text-left hover:text-[var(--accent)]"
                onClick={() => select(a.id)}
              >
                <span className="truncate">{a.name}</span>
                <span className="shrink-0">{modes[a.mode]}</span>
              </button>
            ))}
          </div>
        </details>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--error)]">
          {error}
        </p>
      )}
      <footer className="flex items-center justify-end gap-3 text-xs">
        <button type="button" onClick={back}>
          取消
        </button>
        <button
          type="button"
          disabled={!!ids && mode === 'custom' && !checked.size}
          className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-white disabled:opacity-50"
          onClick={() =>
            save({
              project_id: project,
              recipient_ids: pick ? [...checked] : [],
              ...(ids ? { scope: 'agents', session_ids: ids, mode, policy } : { scope: 'project' }),
            })
          }
        >
          {busy ? '保存中…' : '保存设置'}
        </button>
      </footer>
    </fieldset>
  );
}

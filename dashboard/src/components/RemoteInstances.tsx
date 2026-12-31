import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchJSON } from '../lib/api';

const status = { online: '在线', offline: '断开，等待重连', pairing: '等待配对', disabled: '授权失效' };
type Inventory = {
  agents: { id: string; name: string; project: string }[];
  links: {
    link_id: string;
    remote_tab_id?: string;
    remote_name?: string;
    remote_engine?: string;
    label: string;
    tab_id: string;
    status: keyof typeof status;
    direction: string;
  }[];
};

export function RemoteInstances({ userId }: { userId: string }) {
  const [mode, setMode] = useState<'invite' | 'join'>('invite');
  const [ticket, setTicket] = useState<{ code: string; link_id: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const url = '/remote-instances';
  const {
    data,
    error: loadError,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['remote-instances', userId],
    queryFn: () => fetchJSON<Inventory>(url),
    retry: false,
    refetchInterval: (q) => (q.state.data?.links.some((link) => link.status === 'pairing') ? 4000 : false),
  });
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      await refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请刷新核对连接状态');
    } finally {
      setBusy(false);
    }
  }
  const agent = (id: string) => data?.agents.find((a) => a.id === id);
  return (
    <section className="settings-panel-section space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold grow">远程实例</h3>
        <button className="settings-panel-button" disabled={busy || isFetching} onClick={() => void refetch()}>
          刷新状态
        </button>
      </div>
      <p>
        连接只允许两端选定的 agent 收发加密消息。先在接收连接的设备上生成配对码，再到能访问它的设备上加入。请通过
        HTTPS 或受信任的 VPN 打开设置。
      </p>
      {data?.links.some((link) => link.status === 'online') && (
        <p>在已配对的本机 agent 中说「列出在线的远程 agent」，或直接指定对端名称和任务。</p>
      )}
      {(loadError || error) && (
        <p role="alert" className="text-red-600">
          {error || loadError?.message}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {data?.links.map((link) => (
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] pb-2" key={link.link_id}>
          <span className="grow break-all">
            <b>{link.label}</b>
            {link.remote_tab_id && (
              <>
                {' '}
                · 对端 {link.remote_name}（{link.remote_engine} · {link.remote_tab_id}）
              </>
            )}{' '}
            · 本机 {agent(link.tab_id)?.name ?? link.tab_id} ·{' '}
            {link.direction === 'outbound' ? '主动连接' : '接收连接'}
          </span>
          <span className={link.status === 'online' ? 'text-emerald-600' : ''}>{status[link.status]}</span>
          <button
            disabled={busy}
            className="settings-panel-button"
            onClick={() => {
              if (window.confirm('撤销与「' + link.label + '」的配对并删除本机收发记录？已提交的任务不会停止。'))
                void run(async () => {
                  await fetchJSON(url + '/' + link.link_id, { method: 'DELETE' });
                  if (ticket?.link_id === link.link_id) setTicket(undefined);
                });
            }}
          >
            撤销配对
          </button>
        </div>
      ))}
      {ticket && data?.links.some((l) => l.link_id === ticket.link_id && l.status === 'pairing') && (
        <div className="space-y-2">
          <label className="settings-panel-field">
            一次性配对码（10 分钟有效）
            <input
              className="settings-panel-control"
              id="remote-invite"
              readOnly
              type="password"
              value={ticket.code}
              onFocus={(e) => e.target.select()}
            />
          </label>
          <button
            className="settings-panel-button"
            onClick={() =>
              void run(async () => {
                try {
                  await navigator.clipboard.writeText(ticket.code);
                } catch {
                  const field = document.getElementById('remote-invite') as HTMLInputElement | null;
                  if (field) {
                    field.type = 'text';
                    field.select();
                    field.onblur = () => {
                      field.type = 'password';
                    };
                  }
                  setNotice('浏览器未允许自动复制。配对码已选中，请按 ⌘C 或 Ctrl+C 复制，移开焦点后会重新隐藏。');
                  return;
                }
                setNotice('已复制，请在另一台设备的「加入配对」中粘贴。');
              })
            }
          >
            复制配对码
          </button>
          <p>
            对方填写本机可达的服务地址，例如 {window.location.origin}
            。请通过可信渠道传递配对码，离开页面后无法找回。
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {(['invite', 'join'] as const).map((m) => (
          <button
            type="button"
            key={m}
            disabled={busy}
            aria-pressed={mode === m}
            className={'settings-panel-button ' + (mode === m ? 'settings-panel-button--primary' : '')}
            onClick={() => setMode(m)}
          >
            {m === 'invite' ? '发起配对' : '加入配对'}
          </button>
        ))}
      </div>
      {data && !data.agents.length && <p>请先打开自己创建且未分享的项目 agent 或网页 superAgent。</p>}
      <form
        key={mode}
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const values = new FormData(form);
          void run(async () => {
            const result = await fetchJSON<{ code?: string; link_id: string }>(url, {
              method: 'POST',
              body: JSON.stringify({
                label: values.get('label'),
                tab_id: values.get('tab'),
                trust: values.has('trust'),
                join: mode === 'join' ? { address: values.get('address'), code: values.get('code') } : undefined,
              }),
            });
            setTicket(result.code ? { code: result.code, link_id: result.link_id } : undefined);
            form.reset();
            if (!result.code) setNotice('已保存，正在连接。请在上方核对在线状态。');
          });
        }}
      >
        <fieldset className="space-y-3 min-w-0" disabled={busy || !data?.agents.length}>
          <label className="settings-panel-field">
            本机 agent
            <select className="settings-panel-control" name="tab" required defaultValue="">
              <option value="" disabled>
                选择本机接收和发送任务的 agent
              </option>
              {data?.agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.project} · {a.name} · {a.id}
                </option>
              ))}
            </select>
          </label>
          <label className="settings-panel-field">
            对端名称
            <input
              className="settings-panel-control"
              required
              name="label"
              maxLength={64}
              placeholder="例如 Mac 财务助手"
            />
          </label>
          {mode === 'join' && (
            <>
              <label className="settings-panel-field">
                对端服务地址
                <input
                  className="settings-panel-control"
                  name="address"
                  type="url"
                  required
                  placeholder="https://octoally.example.com"
                />
              </label>
              <p>
                支持 HTTPS 或 WSS。使用可信 VPN 时也可填写内网 IPv4 地址和端口，例如 http://192.168.0.104:42011。
              </p>
              <label className="settings-panel-field">
                对端配对码
                <input
                  className="settings-panel-control"
                  name="code"
                  type="password"
                  autoComplete="off"
                  required
                />
              </label>
            </>
          )}
          <label className="flex gap-2 items-start">
            <input className="mt-1" name="trust" type="checkbox" required />
            我信任该设备，允许对端查看所选 agent 的名称、引擎和
            ID，提交任务并接收回传。任务可能以我的权限执行命令。
          </label>
          <button type="submit" className="settings-panel-button settings-panel-button--primary">
            {busy ? '处理中…' : mode === 'invite' ? '生成配对码' : '连接实例'}
          </button>
        </fieldset>
      </form>
    </section>
  );
}

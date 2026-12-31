import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Check, Copy, Eye, EyeOff, Link2, LockKeyhole, RefreshCw, Unlink } from 'lucide-react';
import { addressHelp, inviteIssue, inviteLength, wireAddress } from '../../../server/src/shared/remote-pairing';
import { fetchJSON } from '../lib/api';
import './RemoteInstances.css';

const status = { online: '在线', offline: '等待重连', pairing: '等待配对', disabled: '授权失效' };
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

function CodeField({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
  const id = useId();
  const [hidden, setHidden] = useState(false);
  const [copyState, setCopyState] = useState<'copied' | 'manual'>();
  const issue = onChange && value ? inviteIssue(value) : '';
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState('copied');
    } catch {
      // Clipboard APIs can be unavailable on a private HTTP origin.
      const field = document.getElementById(id) as HTMLTextAreaElement | HTMLInputElement | null;
      if (!field) return;
      field.focus();
      field.select();
      if (!hidden && document.execCommand?.('copy')) setCopyState('copied');
      else setCopyState('manual');
    }
  }
  const props = {
    id,
    value,
    autoComplete: 'off',
    spellCheck: false,
    autoCapitalize: 'none',
    autoCorrect: 'off',
    readOnly: !onChange,
    required: !!onChange,
    placeholder: '粘贴对端生成的完整配对码',
    'aria-invalid': !!issue,
    'aria-describedby': issue ? id + '-error' : undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange?.(e.target.value.replace(/\s/g, '')),
  };
  return (
    <div className="pair-code">
      <div className="pair-line">
        <label htmlFor={id}>{onChange ? '对端配对码' : '一次性配对码'}</label>
        <span className="pair-count" data-complete={!issue && !!value}>
          {!issue && value && <Check size={14} />} {value.length} / {inviteLength}
        </span>
        <button
          type="button"
          className="pair-link"
          aria-label={hidden ? '显示配对码' : '隐藏配对码'}
          onClick={() => {
            setHidden(!hidden);
            setCopyState(undefined);
          }}
        >
          {hidden ? <Eye size={15} /> : <EyeOff size={15} />}
          {hidden ? '显示' : '隐藏'}
        </button>
        {!onChange && (
          <button type="button" className="pair-link" onClick={() => void copy()}>
            <Copy size={14} />
            {copyState === 'copied' ? '已复制' : '复制配对码'}
          </button>
        )}
      </div>
      {hidden ? (
        <input type="password" className="settings-panel-control" {...props} />
      ) : (
        <textarea
          className="settings-panel-control"
          rows={2}
          {...props}
          onFocus={(e) => {
            if (!onChange) e.target.select();
          }}
        />
      )}
      {issue && (
        <p role="alert" id={id + '-error'}>
          {issue}
        </p>
      )}
      {copyState === 'manual' && (
        <p role="status">{hidden ? '请先显示配对码，再选中复制。' : '已选中配对码，请按 ⌘C 或 Ctrl+C 复制。'}</p>
      )}
    </div>
  );
}

const url = '/remote-instances';
export function RemoteInstances({ userId }: { userId: string }) {
  const [mode, setMode] = useState<'invite' | 'join'>('invite');
  const [ticket, setTicket] = useState<{ code: string; link_id: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [address, setAddress] = useState('');
  const join = mode === 'join';
  const {
    data,
    error: loadError,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['remote-instances', userId],
    queryFn: () => fetchJSON<Inventory>(url),
    retry: false,
    refetchInterval: (q) => (q.state.data?.links.some((l) => l.status === 'pairing') ? 4000 : false),
  });
  const agents = data?.agents ?? [];
  const links = data?.links ?? [];
  const pending = ticket && links.some((l) => l.link_id === ticket.link_id && l.status === 'pairing');
  let addressIssue = '';
  if (join && address) {
    try {
      const target = new URL(wireAddress(address));
      if (target.host === window.location.host)
        addressIssue = '这是当前页面的地址，请改填生成配对码的另一台设备地址。';
    } catch {
      addressIssue = addressHelp;
    }
  }
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await work();
      await refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请刷新核对连接状态');
    } finally {
      setBusy(false);
    }
  }
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || addressIssue || (join && inviteIssue(code))) return;
    const form = e.currentTarget;
    const values = new FormData(form);
    void run(async () => {
      const result = await fetchJSON<{ code?: string; link_id: string }>(url, {
        method: 'POST',
        body: JSON.stringify({
          label: values.get('label'),
          tab_id: values.get('tab'),
          trust: values.has('trust'),
          join: join ? { address, code } : undefined,
        }),
      });
      if (result.code) setTicket({ code: result.code, link_id: result.link_id });
      form.reset();
      setAddress('');
      setCode('');
    });
  }
  return (
    <section className="settings-panel-section remote-panel">
      <div className="settings-panel-section-heading">
        <div>
          <h4>远程实例</h4>
          <p>
            <LockKeyhole size={13} />
            仅配对的两个 agent 可以互发加密消息
          </p>
        </div>
        <button
          type="button"
          className="pair-link"
          disabled={busy || isFetching}
          onClick={() => {
            setError('');
            void refetch();
          }}
        >
          <RefreshCw size={14} />
          刷新状态
        </button>
      </div>
      {loadError && <p role="alert">{loadError.message}</p>}
      {!data && isFetching && <p role="status">正在读取本机 agent…</p>}
      {links.map((link) => (
        <div className="pair-entry" key={link.link_id}>
          <div className="pair-line">
            <strong>{link.label}</strong>
            <span className="pair-status" data-state={link.status}>
              {link.status === 'pairing' && link.direction === 'outbound' ? '正在连接' : status[link.status]}
            </span>
            <button
              type="button"
              disabled={busy}
              className="pair-link pair-revoke"
              onClick={() => {
                if (window.confirm('撤销与「' + link.label + '」的配对并删除本机收发记录？已提交的任务不会停止。'))
                  void run(async () => {
                    await fetchJSON(url + '/' + link.link_id, { method: 'DELETE' });
                    if (ticket?.link_id === link.link_id) setTicket(undefined);
                  });
              }}
            >
              <Unlink size={14} />
              撤销配对
            </button>
          </div>
          <p>
            本机 {agents.find((a) => a.id === link.tab_id)?.name ?? link.tab_id}
            {link.remote_tab_id && (
              <>
                {' '}
                · 对端 {link.remote_name}（{link.remote_engine} · {link.remote_tab_id}）
              </>
            )}
          </p>
          {link.status === 'pairing' && link.direction === 'outbound' && (
            <p>正在尝试连接对端。若一直未上线，请核对地址、VPN 和配对码有效期。</p>
          )}
          {ticket?.link_id === link.link_id && link.status === 'pairing' && (
            <>
              <CodeField value={ticket.code} />
              <p>请在另一台设备点「加入配对」，粘贴上方配对码。10 分钟内有效，离开页面后无法找回。</p>
              <p>
                服务地址可填 <bdi>{window.location.origin}</bdi>，请确认对端能访问此地址。
              </p>
            </>
          )}
        </div>
      ))}
      {links.some((l) => l.status === 'online') && (
        <p className="pair-guide">可以向本机 agent 询问「有哪些远程 agent 在线？」</p>
      )}
      <div className="pair-switch" role="group" aria-label="配对方式">
        {(['invite', 'join'] as const).map((m) => (
          <button
            type="button"
            key={m}
            disabled={busy}
            aria-pressed={mode === m}
            onClick={() => {
              if (mode !== m) {
                setMode(m);
                setError('');
                setCode('');
              }
            }}
          >
            {m === 'invite' ? '发起配对' : '加入配对'}
          </button>
        ))}
      </div>
      {data && !agents.length ? (
        <p className="pair-guide">请先打开自己创建且未分享的项目 agent 或网页 superAgent。</p>
      ) : (
        <form onSubmit={submit} autoComplete="off" onChange={() => setError('')}>
          <fieldset disabled={busy || !agents.length}>
            <div className="pair-row">
              <label className="settings-panel-field">
                本机 agent
                <select name="tab" required defaultValue="">
                  <option value="" disabled>
                    选择接收和发送任务的 agent
                  </option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.project} · {a.name} · {a.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="settings-panel-field">
                对端名称
                <input required name="label" maxLength={64} placeholder="例如 Mac 财务助手" />
              </label>
            </div>
            {join ? (
              <div className="pair-join">
                <label className="settings-panel-field">
                  对端服务地址
                  <input
                    type="url"
                    value={address}
                    required
                    onChange={(e) => setAddress(e.target.value.trim())}
                    aria-invalid={!!addressIssue}
                    aria-describedby="pair-address-help"
                    placeholder="https://octoally.example.com"
                  />
                </label>
                <p id="pair-address-help" role={addressIssue ? 'alert' : undefined}>
                  {addressIssue || '填写生成配对码的服务地址。可信 VPN 内可用内网 IP 和端口。'}
                </p>
                <CodeField value={code} onChange={setCode} />
              </div>
            ) : (
              <p className="pair-guide">在本机生成一次性配对码，再到另一台设备选择「加入配对」。</p>
            )}
            <div className="pair-footer">
              <label className="pair-trust">
                <input type="checkbox" name="trust" required key={mode} />
                <span>
                  我信任该设备，允许对端查看所选 agent 的名称、引擎和
                  ID，提交任务并接收结果。任务可使用我的权限执行命令。
                </span>
              </label>
              <button
                className="settings-panel-button settings-panel-button--primary"
                type="submit"
                disabled={join ? !!addressIssue || !!inviteIssue(code) : !!pending}
              >
                {join ? <ArrowRight size={16} /> : <Link2 size={16} />}
                {busy ? '处理中…' : join ? '连接实例' : '生成配对码'}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

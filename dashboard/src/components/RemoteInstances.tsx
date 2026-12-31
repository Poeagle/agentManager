import { useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Link2,
  Plus,
  RefreshCw,
  Unlink,
} from 'lucide-react';
import { addressHelp, inviteIssue, inviteLength, wireAddress } from '../../../server/src/shared/remote-pairing';
import { fetchJSON } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { copyConversationText } from '../lib/conversation-clipboard';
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
    expires?: number | null;
  }[];
};

function CopyButton({ value, combined = false }: { value: string; combined?: boolean }) {
  const [state, setState] = useState<'done' | 'manual'>();
  async function copy() {
    try {
      await copyConversationText(value);
      setState('done');
    } catch {
      setState('manual');
    }
  }
  return (
    <>
      <button
        type="button"
        className={combined ? 'settings-panel-button settings-panel-button--primary' : 'pair-link'}
        onClick={copy}
      >
        {state === 'done' ? <Check size={15} /> : <Copy size={15} />}
        {state === 'done' ? '已复制' : combined ? '复制地址和配对码' : '复制配对码'}
      </button>
      {state === 'manual' && (
        <p role="status">无法自动复制，请选中{combined ? '地址和配对码分别' : '配对码'}手动复制。</p>
      )}
    </>
  );
}

function CodeField({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
  const id = useId();
  const [hidden, setHidden] = useState(false);
  const issue = onChange && value ? inviteIssue(value) : '';
  const props = {
    id,
    value,
    autoComplete: 'off',
    spellCheck: false,
    autoCapitalize: 'none',
    autoCorrect: 'off',
    readOnly: !onChange,
    required: !!onChange,
    placeholder: '粘贴配对信息，或单独粘贴配对码',
    'aria-invalid': !!issue,
    'aria-describedby': issue ? id + '-error' : undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange?.(e.target.value),
  };
  return (
    <div className="pair-code">
      <div className="pair-line">
        <label htmlFor={id}>{onChange ? '配对码' : '一次性配对码'}</label>
        <span className="pair-count" data-complete={!issue && !!value}>
          {!issue && value && <Check size={14} />} {value.length} / {inviteLength}
        </span>
        <button
          type="button"
          className="pair-link"
          aria-label={hidden ? '显示配对码' : '隐藏配对码'}
          onClick={() => setHidden(!hidden)}
        >
          {hidden ? <Eye size={15} /> : <EyeOff size={15} />}
          {hidden ? '显示' : '隐藏'}
        </button>
        {!onChange && <CopyButton value={value} />}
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
    </div>
  );
}

function Invitation({ code, expires }: { code: string; expires?: number | null }) {
  const origin = window.location.origin;
  const loopback = /^(localhost$|127\.|\[::1\]$)/.test(window.location.hostname);
  return (
    <div className="pair-invitation">
      <strong>在另一台设备打开「设置 → 远程实例」，选择「已有配对码」</strong>
      <p>
        已有连接时先点「添加配对」。把地址和配对码一起粘贴到「配对码」栏。
        {expires ? '北京时间 ' + formatDisplayTimestamp(expires).slice(11) + ' 失效' : '10 分钟内有效'}
        ，离开此页后无法找回。
      </p>
      <div className="pair-line">
        <span>本机服务地址</span>
        <bdi>{origin}</bdi>
        <CopyButton value={origin + '\n' + code} combined />
      </div>
      {loopback && <p>这是本机回环地址。粘贴后，请把地址改为另一台设备能访问的本机服务地址。</p>}
      <CodeField value={code} />
    </div>
  );
}

type Agent = Inventory['agents'][number];
type Link = Inventory['links'][number];
const url = '/remote-instances';

type PairRequest = { label: string; tab_id: string; trust: boolean; join?: { address: string; code: string } };

function PairForm({
  agents,
  busy,
  onSubmit,
  clearError,
}: {
  agents: Agent[];
  busy: boolean;
  onSubmit: (body: PairRequest) => void;
  clearError: () => void;
}) {
  const [join, setJoin] = useState(false);
  const [code, setCode] = useState('');
  const [address, setAddress] = useState('');
  const [tab, setTab] = useState(agents.length === 1 ? agents[0].id : '');
  const [label, setLabel] = useState('');
  const [trust, setTrust] = useState(false);
  const addressHelpId = useId();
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
  const combinedInvite = /^((?:https?|wss?):\/\/\S+)\s+([\s\S]+)$/i;
  function readCode(text: string) {
    const pair = text.trim().match(combinedInvite);
    if (pair && address !== pair[1]) {
      setAddress(pair[1]);
      setTrust(false);
    }
    setCode((pair?.[2] ?? text).replace(/\s/g, ''));
  }
  const ready =
    !busy &&
    trust &&
    label.trim() &&
    agents.some((a) => a.id === tab) &&
    (!join || (address && !addressIssue && !inviteIssue(code)));
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (ready) onSubmit({ tab_id: tab, label: label.trim(), trust, join: join ? { address, code } : undefined });
  }
  return (
    <form onSubmit={submit} autoComplete="off" onChange={clearError}>
      <fieldset disabled={busy}>
        <div className="pair-switch" role="group" aria-label="配对方式">
          {[false, true].map((side) => (
            <button
              type="button"
              key={String(side)}
              aria-pressed={join === side}
              onClick={() => {
                if (join === side) return;
                setJoin(side);
                setTrust(false);
                setCode('');
                setAddress('');
                clearError();
              }}
            >
              {side ? '已有配对码' : '还没有配对码'}
            </button>
          ))}
        </div>
        <p className="pair-guide">
          {join
            ? '粘贴另一台设备复制的配对信息，服务地址会自动填入。'
            : '在本机生成配对码，再到能访问本机的另一台设备选择「已有配对码」。'}
        </p>
        {join && (
          <div
            className="pair-join"
            onPaste={(event) => {
              const text = event.clipboardData.getData('text/plain').trim();
              if (combinedInvite.test(text)) {
                event.preventDefault();
                readCode(text);
                clearError();
              }
            }}
          >
            <CodeField value={code} onChange={readCode} />
            <label className="settings-panel-field">
              对方服务地址
              <input
                type="url"
                value={address}
                required
                maxLength={500}
                onChange={(e) => {
                  setAddress(e.target.value.trim());
                  setTrust(false);
                }}
                aria-invalid={!!addressIssue}
                aria-describedby={addressHelpId}
                placeholder="https://octoally.example.com"
              />
            </label>
            <p id={addressHelpId} role={addressIssue ? 'alert' : undefined}>
              {addressIssue || '请确认本机能访问这个地址。'}
            </p>
          </div>
        )}
        <div className="pair-row">
          <label className="settings-panel-field">
            本机 agent
            <select
              required
              value={tab}
              onChange={(e) => {
                setTab(e.target.value);
                setTrust(false);
              }}
            >
              <option value="" disabled>
                选择收发任务的 agent
              </option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} · {a.project}
                  {agents.some(
                    (other) => other.id !== a.id && other.project === a.project && other.name === a.name,
                  ) && ' · ' + a.id}
                </option>
              ))}
            </select>
          </label>
          <label className="settings-panel-field">
            对方设备备注
            <input
              required
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              maxLength={64}
              placeholder="例如办公 Mac"
            />
          </label>
        </div>
        <div className="pair-footer">
          <label className="pair-trust">
            <input type="checkbox" required checked={trust} onChange={(e) => setTrust(e.target.checked)} />
            <span>
              我信任对方，允许其查看此 agent 的名称、引擎和 ID，提交任务并接收结果。
              <strong>对方可用我的权限执行命令。</strong>
            </span>
          </label>
          <button className="settings-panel-button settings-panel-button--primary" type="submit" disabled={!ready}>
            {join ? <ArrowRight size={16} /> : <Link2 size={16} />}
            {busy ? '处理中…' : join ? '连接设备' : '生成配对码'}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function Connection({
  link,
  agent,
  code,
  busy,
  revoke,
}: {
  link: Link;
  agent?: Agent;
  code?: string;
  busy: boolean;
  revoke: () => void;
}) {
  const pending = link.status === 'pairing';
  const connecting = pending && link.direction === 'outbound';
  return (
    <div className="pair-entry">
      <details>
        <summary>
          <span className="pair-end">
            <small>本机 agent</small>
            <strong>{agent?.name ?? link.tab_id}</strong>
          </span>
          <ArrowLeftRight size={17} aria-hidden />
          <span className="pair-end">
            <small>远端{link.remote_name ? ' agent · ' + link.label : '设备'}</small>
            <strong>{link.remote_name || link.label}</strong>
          </span>
          <span className="pair-status" data-state={link.status} role="status">
            {connecting ? '正在连接' : status[link.status]}
          </span>
          <span className="pair-detail">
            详情 <ChevronDown size={14} />
          </span>
        </summary>
        <div className="pair-info">
          <div>
            <p>
              本机 {agent && agent.project + ' · '}
              {link.tab_id}
            </p>
            {link.remote_tab_id && (
              <p>
                远端 {link.remote_engine} · {link.remote_tab_id}
              </p>
            )}
          </div>
          <button type="button" disabled={busy} className="pair-link pair-revoke" onClick={revoke}>
            <Unlink size={14} />
            撤销配对
          </button>
        </div>
      </details>
      {connecting && <p>正在连接对方。若一直未上线，请核对地址、VPN 和配对码有效期。</p>}
      {pending &&
        !connecting &&
        (code ? (
          <Invitation code={code} expires={link.expires} />
        ) : (
          <p>等待另一台设备输入配对码。若未保留配对码，请在详情中撤销后重新配对。</p>
        ))}
    </div>
  );
}

export function RemoteInstances({ userId }: { userId: string }) {
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<{ code?: string; link_id: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const client = useQueryClient();
  const queryKey = ['remote-instances', userId];
  const {
    data,
    error: loadError,
    refetch,
    isFetching,
  } = useQuery({
    queryKey,
    queryFn: () => fetchJSON<Inventory>(url),
    retry: false,
    refetchInterval: (q) => (q.state.data?.links.some((l) => l.status === 'pairing') ? 4000 : false),
  });
  const agents = data?.agents ?? [];
  const links = data?.links ?? [];
  const latest = links.find((link) => link.link_id === created?.link_id);
  const ordered = latest ? [latest, ...links.filter((link) => link !== latest)] : links;
  const setup = adding || !links.length;
  const pending = created?.code && latest?.status === 'pairing';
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
  function create(body: PairRequest) {
    void run(async () => {
      const result = await fetchJSON<{ code?: string; link_id: string }>(url, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      // A saved pairing can outlive a failed refresh. Keep its one-time code out of the query cache.
      const link: Link = {
        link_id: result.link_id,
        tab_id: body.tab_id,
        label: body.label,
        direction: body.join ? 'outbound' : 'inbound',
        status: 'pairing',
      };
      client.setQueryData<Inventory>(
        queryKey,
        (current) =>
          current && {
            ...current,
            links: [link, ...current.links.filter((l) => l.link_id !== link.link_id)],
          },
      );
      setCreated(result);
      setAdding(false);
    });
  }
  function revoke(link: Link) {
    if (!window.confirm('撤销与「' + link.label + '」的配对并删除本机收发记录？已提交的任务不会停止。')) return;
    void run(async () => {
      await fetchJSON(url + '/' + link.link_id, { method: 'DELETE' });
      if (created?.link_id === link.link_id) setCreated(undefined);
    });
  }
  return (
    <section className="settings-panel-section remote-panel">
      <div className="settings-panel-section-heading">
        <div>
          <h4>{setup && data ? '添加配对' : '远程连接'}</h4>
          {!setup && <p>仅配对的两个 agent 可以互发加密消息。</p>}
        </div>
        <div className="pair-actions">
          <button
            type="button"
            className="pair-link"
            title="刷新状态"
            aria-label="刷新状态"
            disabled={busy || isFetching}
            onClick={() => {
              setError('');
              void refetch();
            }}
          >
            <RefreshCw size={15} />
          </button>
          {!!links.length && !pending && (
            <button
              type="button"
              className={'settings-panel-button' + (adding ? '' : ' settings-panel-button--primary')}
              disabled={busy}
              onClick={() => {
                setAdding(!adding);
                setError('');
              }}
            >
              {!adding && <Plus size={15} />}
              {adding ? '取消' : '添加配对'}
            </button>
          )}
        </div>
      </div>
      {loadError && <p role="alert">{loadError.message}</p>}
      {!data && isFetching && <p role="status">正在读取本机 agent…</p>}
      {data &&
        (setup ? (
          agents.length ? (
            <PairForm agents={agents} busy={busy} clearError={() => setError('')} onSubmit={create} />
          ) : (
            <p className="pair-guide">请先打开自己创建且未分享的项目 agent 或网页 superAgent，然后刷新。</p>
          )
        ) : (
          <>
            {ordered.map((link) => (
              <Connection
                key={link.link_id}
                link={link}
                agent={agents.find((a) => a.id === link.tab_id)}
                code={link === latest ? created?.code : undefined}
                busy={busy}
                revoke={() => revoke(link)}
              />
            ))}
            {links.some((l) => l.status === 'online') && (
              <p className="pair-guide">可以问本机 agent「有哪些远程 agent 在线？」</p>
            )}
          </>
        ))}
      {created && !latest && !busy && !loadError && !adding && (
        <p role="status">配对已过期或已撤销，请重新配对。</p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

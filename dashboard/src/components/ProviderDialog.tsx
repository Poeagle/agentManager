import {useId, useState, type KeyboardEvent, type ReactNode} from 'react';
import type {UseQueryResult} from '@tanstack/react-query';
import type {AgentDescriptor} from '../lib/agents';
import {Dialog} from './Dialog';
import './CodexAccountInsights.css';

export function ProviderDialog<T extends {id:string; name:string}>({agent, providers, query, onClose, summary, statusFor, renderPage}: {
  agent: AgentDescriptor;
  providers: T[];
  query: Pick<UseQueryResult, 'isPending' | 'isFetching' | 'isError' | 'isSuccess' | 'refetch'>;
  onClose: () => void;
  summary?: (selected:T|undefined) => ReactNode;
  statusFor: (provider:T) => {value?:string; color?:string; title:string};
  renderPage: (provider:T) => ReactNode;
}) {
  const tabId = useId();
  const [selectedId, setSelectedId] = useState<string>();
  const selected = providers.find(provider => provider.id === selectedId) ?? providers[0];

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const current = providers.findIndex(provider => provider === selected);
    const count = providers.length;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowRight' ? (current + 1) % count
      : event.key === 'ArrowLeft' ? (current + count - 1) % count : -1;
    if (next < 0) return;
    event.preventDefault();
    setSelectedId(providers[next].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  const tabs = selected && <div className="ci-tabs ci-provider-tabs" role="tablist" aria-label="Provider" onKeyDown={navigate}>
    {providers.map(provider => {
      const active = provider.id === selected.id;
      const key = encodeURIComponent(provider.id);
      const status = statusFor(provider);
      return <button type="button" role="tab" key={provider.id} id={tabId + '-tab-' + key}
        aria-controls={tabId + '-panel-' + key} aria-selected={active} tabIndex={active ? 0 : -1}
        aria-label={status.value ? provider.name + ' (' + status.value + ')' : undefined}
        title={status.title} onClick={() => setSelectedId(provider.id)}>
        <span className="ci-provider-tab-name">{provider.name}</span>
        {status.value && <span className="ci-provider-tab-value" style={{color: status.color}}>({status.value})</span>}
      </button>;
    })}
  </div>;

  return <Dialog title={agent.label} appearance="manager" size="image" width={1450} maxWidth="calc(100vw - 32px)"
    className="ci-provider-dialog" onClose={onClose} actions={tabs}>
    {summary?.(selected)}
    {query.isPending && <p role="status">正在读取 Provider…</p>}
    {!selected && query.isSuccess && <p>暂无可用 Provider。</p>}
    {query.isError && <p role="status" className="mb-2 flex items-center gap-2 text-xs">
      Provider 列表读取失败。
      <button type="button" className="ci-button" disabled={query.isFetching}
        onClick={() => void query.refetch()}>重试</button>
    </p>}
    {providers.map(provider => {
      const active = provider.id === selected?.id;
      const key = encodeURIComponent(provider.id);
      return <section key={provider.id} role="tabpanel" hidden={!active} tabIndex={0}
        id={tabId + '-panel-' + key} aria-labelledby={tabId + '-tab-' + key}>
        {active && renderPage(provider)}
      </section>;
    })}
  </Dialog>;
}

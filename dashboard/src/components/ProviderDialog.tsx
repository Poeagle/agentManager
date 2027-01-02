import {metricText} from './metric-text';
import {TableFrame} from './table/DataTable';
import {upstreamName} from '../lib/upstream-name';
import {Fragment,useId, useState, type KeyboardEvent, type ReactNode} from 'react';
import type {UseQueryResult} from '@tanstack/react-query';
import {Dialog} from './Dialog';
import './CodexAccountInsights.css';

function navigateProviderTabs(event: KeyboardEvent<HTMLDivElement>) {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const current = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true');
  const count = tabs.length;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
    : event.key === 'ArrowRight' ? (current + 1) % count
    : event.key === 'ArrowLeft' ? (current + count - 1) % count : -1;
  if (!tabs[next]) return;
  event.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}

export function ProviderTabs({label,children,className=''}: {label:string;children:ReactNode;className?:string}) {
  return <div className={'ci-tabs '+className} role="tablist" aria-label={label} onKeyDown={navigateProviderTabs}>
    {children}
  </div>;
}

export type ProviderPage = {
  id: string;
  name: string;
  upstreamName?: string;
  keyName?: string;
  origin?:string;
  account?:string;
  overview?: {group: string; tabLabel?: string; cells: Record<string, ReactNode>};
  status?: {value?: string; color?: string; title: string};
  summary?: ReactNode;
  content: ReactNode;
};

function AccountOverview({members, selected, onSelect}: {
  members: ProviderPage[];
  selected: ProviderPage;
  onSelect: (id: string) => void;
}) {
  const group = selected.overview?.group;
  const columns = group
    ? [...new Set(members.flatMap(page => Object.keys(page.overview?.cells ?? {})))]
    : ['余额'];
  return <TableFrame label={group ? group + ' 账号总览' : '上游账号总览'} pagination={false}
    className="ci-account-overview" tableClassName="ci-table ci-account-table"
    header={<><th scope="col">{group ? '账号名称' : '账号 / Key'}</th>
      {columns.map(column => <th scope="col" key={column}>{column}</th>)}</>}>
    {members.map(page => {
      const duplicate = page.account && members.some(other => other !== page && other.account === page.account);
      const name = page.account ? page.account + (duplicate ? ' · ' + page.name : '') : page.name;
      const active = page === selected;
      return <tr key={page.id} data-selected={active} onClick={() => onSelect(page.id)}>
        <td><button type="button" title={name} aria-pressed={active}>{name}</button></td>
        {columns.map(column => <td key={column}>{page.overview
          ? page.overview.cells[column] ?? '—'
          : <span title={page.status?.title}>{metricText(page.status?.value ?? '—', page.status?.color)}</span>}</td>)}
      </tr>;
    })}
  </TableFrame>;
}

export function ProviderDialog({providers, errors, onClose,analysis}: {
  analysis?:ReactNode;
  providers: ProviderPage[];
  errors?: Pick<UseQueryResult, 'isFetching' | 'refetch'>[];
  onClose: () => void;
}) {
  const tabId = useId();
  const [selectedId, setSelectedId] = useState<string>();
  const selected = providers.find(provider => provider.id === selectedId) ?? providers[0];
  const groups = new Map<string,ProviderPage[]>();
  for (const page of providers) {
    const host=page.origin && URL.canParse(page.origin)?new URL(page.origin).host:undefined;
    const key=host?'host:'+host:page.overview?'accounts:'+page.overview.group:'page:'+page.id;
    const members=groups.get(key)??[];
    members.push(page);
    groups.set(key,members);
  }
  const tabsData=Array.from(groups,([key,members])=>{
    const first=members[0];
    const host=key.startsWith('host:')?key.slice(5):undefined;
    const name=first.upstreamName??(host?upstreamName(first.origin!,host):first.overview?.tabLabel ?? first.overview?.group ?? first.name);
    const status=members.length===1 && !first.overview?first.status:undefined;
    return {id:first.id,members,name,status:{...status,title:host?[host,status?.title].filter(Boolean).join(' · '):status?.title??name}};
  });
  const activeTab=tabsData.find(tab=>tab.members.includes(selected));
  const tabs = selected && <ProviderTabs className="ci-provider-tabs" label="Provider">
    {tabsData.map(provider => {
      const active = provider === activeTab;
      const key = encodeURIComponent(provider.id);
      const status = provider.status ?? {title:provider.name};
      return <button type="button" role="tab" key={provider.id} id={tabId + '-tab-' + key}
        aria-controls={tabId + '-panel-' + key} aria-selected={active} tabIndex={active ? 0 : -1}
        aria-label={status.value ? provider.name + ' (' + status.value + ')' : undefined}
        title={status.title} onClick={() => { if (!active) setSelectedId(provider.id); }}>
        <span className="ci-provider-tab-name">{provider.name}</span>
        {status.value && <span className="ci-provider-tab-value">({metricText(status.value, status.color)})</span>}
      </button>;
    })}
  </ProviderTabs>;

  return <Dialog title="Usage" hideTitle appearance="manager" size="report" width={1450}
    className="ci-provider-dialog" onClose={onClose} actions={<>{analysis}{tabs}</>}>
    {activeTab && (selected.overview || activeTab.members.length > 1) &&
      <AccountOverview key={activeTab.id} members={activeTab.members} selected={selected} onSelect={setSelectedId}/>}
    {selected?.summary}
    {!!errors?.length && <p role="status" className="mb-2 flex items-center gap-2 text-xs">
      Provider 列表读取失败。
      <button type="button" className="ci-button" disabled={errors.some(query => query.isFetching)}
        onClick={() => errors.forEach(query => void query.refetch())}>重试</button>
    </p>}
    {tabsData.map(provider => {
      const active = provider === activeTab;
      const key = encodeURIComponent(provider.id);
      return <section key={provider.id} role="tabpanel" hidden={!active} tabIndex={0}
        id={tabId + '-panel-' + key} aria-labelledby={tabId + '-tab-' + key}>
        {active && <Fragment key={selected.id}>{selected.content}</Fragment>}
      </section>;
    })}
  </Dialog>;
}

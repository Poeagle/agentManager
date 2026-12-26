import {platformAiApi} from '../lib/platform-ai';
import { PageError } from './ErrorBoundary';
import { useTableModel } from './table/use-table-model';
import { DataTable, TableStateRow, TableExpandButton, TableDetailRow } from './table/DataTable';
import { PlainCodeBlock } from './MarkdownContent';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, Check, Copy, Loader2, Play, X } from 'lucide-react';
import { api, type AgentApiContract, type AgentApiEndpoint } from '../lib/api';

export function AgentGuideButton() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs transition-colors hover:bg-white/10"
        style={{ color: 'var(--text-secondary)' }}
        title="Agent Integration Guide"
      >
        <Bot className="w-4 h-4" />
        <span className="hidden sm:inline">Agent API</span>
      </button>
      {open && <AgentGuideModal onClose={() => setOpen(false)} />}
    </>
  );
}

interface AgentGuideModalProps {
  showCatalog?: boolean;
  onClose: () => void;
  embedded?: boolean;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  task?: string;
  additionalInstructions?: string;
}

interface GuideContext {
  projectId?: string;
  projectName: string;
  projectPath: string;
  task?: string;
  additionalInstructions?: string;
}

export function AgentGuideModal({
  onClose,
  embedded = false,
  showCatalog = false,
  projectId,
  projectName,
  projectPath,
  task,
  additionalInstructions,
}: AgentGuideModalProps) {
  const baseUrl = window.location.origin;
  const [copiedAll, setCopiedAll] = useState(false);
  const context = projectName && projectPath
    ? { projectId, projectName, projectPath, task, additionalInstructions }
    : undefined;
  const { data: contract, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['agent-api-capabilities'],
    queryFn: api.agent.capabilities,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const endpointGroups = useMemo(() => {
    const groups = new Map<string, AgentApiEndpoint[]>();
    for (const endpoint of contract?.endpoints ?? []) {
      const group = groups.get(endpoint.category) ?? [];
      group.push(endpoint);
      groups.set(endpoint.category, group);
    }
    return [...groups.entries()];
  }, [contract]);

  async function copyFullGuide() {
    if (!contract) return;
    await navigator.clipboard.writeText(generateGuide(contract, baseUrl, context));
    setCopiedAll(true);
    window.setTimeout(() => setCopiedAll(false), 2500);
  }

  return (
    <div
      className={embedded ? 'h-full min-h-0 flex' : 'fixed inset-0 z-50 flex items-center justify-center p-4'}
      style={{ background: embedded ? 'transparent' : 'rgba(0,0,0,0.6)' }}
      onClick={(event) => { if (!embedded && event.target === event.currentTarget) onClose(); }}
    >
      <div
        className={embedded ? 'w-full min-h-0 flex flex-col' : 'relative rounded-xl border shadow-2xl w-full max-w-5xl max-h-[85vh] flex flex-col'}
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
      >
        <div
          className="flex items-center justify-between px-6 py-4 border-b shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Bot className="w-5 h-5 shrink-0" style={{ color: 'var(--accent)' }} />
            <h2 className="text-lg font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              {context ? `Run ${context.projectName} with Agent API` : 'Agent API'}
            </h2>
            {contract && (
              <span
                className="px-2 py-0.5 rounded-full text-[10px] font-mono shrink-0"
                style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
              >
                v{contract.version} · {contract.updatedAt}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={copyFullGuide}
              disabled={!contract}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40"
              style={{
                background: copiedAll ? 'var(--success)' : 'var(--bg-tertiary)',
                color: copiedAll ? 'white' : 'var(--text-secondary)',
              }}
              title="Copy the live backend contract as a plain-text agent guide"
            >
              {copiedAll ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedAll ? 'Copied!' : 'Copy All'}
            </button>
            {!embedded && <button onClick={onClose} className="p-1 rounded hover:bg-white/10" style={{ color: 'var(--text-secondary)' }}>
              <X className="w-5 h-5" />
            </button>}
          </div>
        </div>

        <div className="page-content flex-1 overflow-y-auto py-4 sm:py-6">
          {isLoading && <LoadingState />}
          {error && !contract && <PageError message="无法加载 Agent API 说明，请重试。"
            detail={error.message} retry={() => void refetch()} pending={isFetching} />}
          {contract && (
            <div className="space-y-4">
              {context && <ProjectContextBanner context={context} />}

              {showCatalog && <CapabilityCatalog />}
              <Section title="Live contract">
                <p>{contract.description}</p>
                <p className="mt-2 text-xs">{contract.scope}</p>
                <div
                  className="mt-3 px-3 py-2 rounded-lg text-xs flex items-center gap-2"
                  style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)' }}
                >
                  <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
                  <span className="min-w-0 break-words">Loaded from <code>{contract.authentication.capabilitiesEndpoint}</code></span>
                </div>
              </Section>

              <Section title="Authentication">
                <p>{contract.authentication.login}</p>
                <p className="mt-1">{contract.authentication.usage}</p>
                <PlainCodeBlock language="sh" source={loginCurl(contract, baseUrl)} />
                <p className="text-xs">{contract.authentication.security}</p>
              </Section>

              <Section title="Authorization boundaries">
                <DefinitionList values={contract.authorization} />
              </Section>

              {context && (
                <Section title="Create this project session">
                  <PlainCodeBlock language="sh" source={contextSessionCurl(baseUrl, context)} />
                </Section>
              )}

              <Section title="Quick start">
                <ol className="list-decimal pl-5 space-y-1.5">
                  {contract.quickstart.map((step) => <li key={step}>{step.replace(/^\d+\.\s*/, '')}</li>)}
                </ol>
              </Section>

              <Section title="Critical rules">
                <ul className="space-y-1.5">
                  {contract.critical.map((rule) => <Rule key={rule}>{rule}</Rule>)}
                </ul>
              </Section>

              <Section title={`Integration endpoints (${contract.endpoints.length})`}>
                <div className="space-y-3">
                  {endpointGroups.map(([category, endpoints]) => (
                    <div key={category}>
                      <h4 className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'var(--text-secondary)' }}>
                        {category}
                      </h4>
                      <EndpointTable category={category} endpoints={endpoints} />
                    </div>
                  ))}
                </div>
              </Section>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <Section title="Session states">
                  <DefinitionList values={contract.stateMachine.states} />
                  <div className="mt-3 space-y-1.5">
                    {contract.stateMachine.transitions.map((transition) => (
                      <div key={`${transition.from}-${transition.to}-${transition.trigger}`} className="text-xs">
                        <code>{transition.from}</code> → <code>{transition.to}</code>: {transition.trigger}
                      </div>
                    ))}
                  </div>
                </Section>
                <Section title="Prompt types">
                  <DefinitionList values={contract.promptTypes} />
                </Section>
              </div>

              <Section title="Operational tips">
                <ul className="space-y-1.5">
                  {contract.tips.map((tip) => <Rule key={tip}>{tip}</Rule>)}
                </ul>
              </Section>

              <Section title="Operational guidance">
                <JsonDetails title="Current backend guidance" value={contract.operationalGuidance} />
              </Section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="h-64 flex flex-col items-center justify-center gap-3" style={{ color: 'var(--text-secondary)' }}>
      <Loader2 className="w-5 h-5 animate-spin" />
      <span className="text-sm">正在加载 Agent API 说明…</span>
    </div>
  );
}

function ProjectContextBanner({ context }: { context: GuideContext }) {
  return (
    <div
      className="rounded-lg border p-4 space-y-2"
      style={{ background: 'var(--bg-primary)', borderColor: 'var(--accent)' }}
    >
      <div className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--accent)' }}>
        <Play className="w-4 h-4" />
        Ready to run
      </div>
      <div className="text-sm space-y-1" style={{ color: 'var(--text-secondary)' }}>
        <div><strong style={{ color: 'var(--text-primary)' }}>Project:</strong> {context.projectName}</div>
        {context.projectId && <div><strong style={{ color: 'var(--text-primary)' }}>ID:</strong> <code>{context.projectId}</code></div>}
        <div><strong style={{ color: 'var(--text-primary)' }}>Path:</strong> <code>{context.projectPath}</code></div>
        {context.task && <div><strong style={{ color: 'var(--text-primary)' }}>Task:</strong> {context.task}</div>}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="text-sm font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>{title}</h3>
      <div className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>{children}</div>
    </section>
  );
}

function EndpointTable({ category, endpoints }: { category: string; endpoints: AgentApiEndpoint[] }) {
  const table = useTableModel(endpoints, [
    { key: 'method', title: '方法', value: (endpoint) => endpoint.method },
    { key: 'path', title: '接口路径', value: (endpoint) => endpoint.path },
    { key: 'description', title: '说明', value: (endpoint) => endpoint.description },
  ]);
  return <DataTable label={`${category}接口`} model={table} minWidth={640} expandable>
    {table.rows.map((endpoint) => <EndpointDetails key={`${endpoint.method}-${endpoint.path}`} endpoint={endpoint} />)}
    {table.rows.length === 0 && <TableStateRow columnCount={4}>没有匹配的接口</TableStateRow>}
  </DataTable>;
}

function EndpointDetails({ endpoint }: { endpoint: AgentApiEndpoint }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetails = endpoint.request || endpoint.response || endpoint.errors || endpoint.incomingMessages || endpoint.outgoingMessages;
  return <Fragment><tr><td>{hasDetails && <TableExpandButton expanded={expanded} label={`接口 ${endpoint.method} ${endpoint.path}`} onClick={() => setExpanded(!expanded)} />}</td><td><MethodBadge method={endpoint.method} /></td><td><code className="text-xs whitespace-nowrap">{endpoint.path}</code></td><td>{endpoint.description}{endpoint.public && <span className="ml-2 text-[10px]" style={{ color: 'var(--success)' }}>Public</span>}</td></tr>
    {expanded && <TableDetailRow columnCount={4}><div className="space-y-2">{endpoint.request && <JsonDetails title="Request" value={endpoint.request} />}{endpoint.response && <JsonDetails title="Response" value={endpoint.response} />}{endpoint.errors && <JsonDetails title="Errors" value={endpoint.errors} />}{endpoint.incomingMessages && <JsonDetails title="Incoming messages" value={endpoint.incomingMessages} />}{endpoint.outgoingMessages && <JsonDetails title="Outgoing messages" value={endpoint.outgoingMessages} />}</div></TableDetailRow>}
  </Fragment>;
}

function MethodBadge({ method }: { method: AgentApiEndpoint['method'] }) {
  const color = method === 'GET' ? '#60a5fa'
    : method === 'POST' ? '#34d399'
      : method === 'DELETE' ? '#f87171'
        : method === 'WS' ? '#a78bfa'
          : '#fbbf24';
  return (
    <span className="w-16 shrink-0 text-[11px] font-mono font-bold" style={{ color }}>{method}</span>
  );
}

function JsonDetails({ title, value }: { title: string; value: unknown }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide mb-1" style={{ color: 'var(--text-secondary)' }}>{title}</div>
      <PlainCodeBlock language="json" source={JSON.stringify(value, null, 2)} />
    </div>
  );
}

function DefinitionList({ values }: { values: Record<string, string> }) {
  return (
    <dl className="space-y-2">
      {Object.entries(values).map(([name, description]) => (
        <div key={name}>
          <dt><code style={{ color: 'var(--text-primary)' }}>{name}</code></dt>
          <dd className="text-xs mt-0.5">{description}</dd>
        </div>
      ))}
    </dl>
  );
}

function Rule({ children }: { children: React.ReactNode }) {
  return (
    <li className="text-sm flex gap-2">
      <span style={{ color: 'var(--accent)' }}>•</span>
      <span>{children}</span>
    </li>
  );
}

function absoluteUrl(baseUrl: string, path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${baseUrl}${normalized}`;
}

function loginCurl(contract: AgentApiContract, baseUrl: string): string {
  return `umask 077
curl --fail --silent --show-error \\
  -c ./agentmanager.cookies \\
  -H 'Content-Type: application/json' \\
  -d '{"username":"YOUR_USERNAME","password":"YOUR_PASSWORD"}' \\
  ${absoluteUrl(baseUrl, contract.authentication.loginEndpoint)}`;
}

function contextSessionCurl(baseUrl: string, context: GuideContext): string {
  const effectiveTask = context.task?.trim() || 'Start up and ask me what I want you to do and NOTHING ELSE';
  const prompt = context.additionalInstructions
    ? `${effectiveTask}\n\n---\nAdditional Instructions:\n${context.additionalInstructions}`
    : effectiveTask;
  const body = {
    ...(context.projectId ? { project_id: context.projectId } : {}),
    project_path: context.projectPath,
    task: prompt,
    mode: 'session',
    cli_type: 'claude',
  };
  return `curl --fail --silent --show-error \\
  -b ./agentmanager.cookies \\
  -H 'Content-Type: application/json' \\
  -d '${JSON.stringify(body)}' \\
  ${baseUrl}/api/sessions`;
}

// eslint-disable-next-line react-refresh/only-export-components -- Preserve the public guide formatter used by contract consumers.
export function generateGuide(contract: AgentApiContract, baseUrl: string, context?: GuideContext): string {
  const lines = [
    '# Agents · Agent API',
    '',
    `Contract version: ${contract.version}`,
    `Updated: ${contract.updatedAt}`,
    `Base URL: ${baseUrl}`,
    '',
    '## Scope',
    contract.description,
    contract.scope,
  ];

  if (context) {
    lines.push(
      '',
      '## Project context',
      `Project: ${context.projectName}`,
      `Project ID: ${context.projectId || 'Look up with GET /api/projects'}`,
      `Path: ${context.projectPath}`,
      `Task: ${context.task?.trim() || 'Start up and ask me what I want you to do and NOTHING ELSE'}`,
      '',
      '## Create this project session',
      contextSessionCurl(baseUrl, context),
    );
  }

  lines.push(
    '',
    '## Authentication',
    contract.authentication.login,
    contract.authentication.usage,
    contract.authentication.security,
    `Authentication errors: ${JSON.stringify(contract.authentication.errors)}`,
    '',
    loginCurl(contract, baseUrl),
    '',
    '## Quick start',
    ...contract.quickstart,
    '',
    '## Authorization',
    ...Object.entries(contract.authorization).map(([name, value]) => `- ${name}: ${value}`),
    '',
    '## Critical rules',
    ...contract.critical.map((rule) => `- ${rule}`),
    '',
    `## Integration endpoints (${contract.endpoints.length})`,
  );

  let category = '';
  for (const endpoint of contract.endpoints) {
    if (endpoint.category !== category) {
      category = endpoint.category;
      lines.push('', `### ${category}`);
    }
    lines.push(`${endpoint.method.padEnd(6)} ${endpoint.path} — ${endpoint.description}`);
    if (endpoint.request) lines.push(`Request: ${JSON.stringify(endpoint.request)}`);
    if (endpoint.response) lines.push(`Response: ${JSON.stringify(endpoint.response)}`);
    if (endpoint.errors) lines.push(`Errors: ${JSON.stringify(endpoint.errors)}`);
    if (endpoint.incomingMessages) lines.push(`WebSocket input: ${JSON.stringify(endpoint.incomingMessages)}`);
    if (endpoint.outgoingMessages) lines.push(`WebSocket output: ${JSON.stringify(endpoint.outgoingMessages)}`);
  }

  lines.push(
    '',
    '## Session states',
    ...Object.entries(contract.stateMachine.states).map(([name, value]) => `- ${name}: ${value}`),
    ...contract.stateMachine.transitions.map((transition) => `- ${transition.from} -> ${transition.to}: ${transition.trigger}`),
    '',
    '## Prompt types',
    ...Object.entries(contract.promptTypes).map(([name, value]) => `- ${name}: ${value}`),
    '',
    '## Operational tips',
    ...contract.tips.map((tip) => `- ${tip}`),
    '',
    '## Operational guidance',
    JSON.stringify(contract.operationalGuidance, null, 2),
  );

  return lines.join('\n');
}

function CapabilityCatalog() {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const query = useQuery({queryKey:['agent-api-catalog'],queryFn:platformAiApi.catalog,enabled:open,staleTime:60000});
  const matches = query.data?.endpoints.filter(item =>
    (item.endpoint_id + ' ' + item.description).toLowerCase().includes(filter.trim().toLowerCase()));
  return <details className="rounded-md border p-3 text-sm" style={{borderColor:'var(--border)'}} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">平台能力目录</summary>
    {open && <>
      <input type="search" aria-label="搜索平台能力" placeholder="搜索接口路径或用途" value={filter} onChange={event=>setFilter(event.target.value)}
        className="my-3 w-full rounded-md border px-3 py-2" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}} />
      {query.isLoading && <p role="status">加载中…</p>}
      {query.error && <p role="alert">{query.error.message}</p>}
      {matches?.length===0 && <p>没有匹配的接口</p>}
      {matches?.map(item=><div key={item.endpoint_id} className="py-1.5">
        <code className="break-all text-xs">{item.endpoint_id}</code>
        <p className="text-xs" style={{color:'var(--text-secondary)'}}>{item.description}</p>
      </div>)}
    </>}
  </details>;
}

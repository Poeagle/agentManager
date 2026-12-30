import { AgentProviderStatuses } from './AgentProviderStatuses';
import type { AgentDescriptor } from '../lib/agents';
import {PhoneUsers} from './PhoneUsers';
import {ServerLink} from './ServerLink';
import {usePhoneSettingsBack,useTouchPhone} from '../lib/phone-workspace';
import {ChevronLeft, RefreshCw, Sun, Type, UserRound} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Activity, BookOpen, KeyRound, Settings, Users, X, Loader2, SlidersHorizontal, LayoutGrid, Braces, ChevronRight } from 'lucide-react';
import type { AuthUser } from '../lib/api';
import { featureAllowed, hasPermission, usePermissions } from '../lib/permissions';
import { ChangePassword } from './AccountModal';
import { PermissionCenter } from './PermissionCenter';
import { ApiKeys } from './ApiKeys';
import { Dialog } from './Dialog';
import './PlatformCenter.css';
import './ManagerUI.css';

const SettingsPanel = lazy(() => import('./SettingsModal').then((module) => ({ default: module.SettingsModal })));
const CollaborationSkill = lazy(() => import('./CollaborationSkillPanel').then(module => ({ default: module.CollaborationSkillPanel })));
const AgentGuide = lazy(() => import('./AgentGuide').then((module) => ({ default: module.AgentGuideModal })));
const Monitor = lazy(() => import('./AdminMonitorPage').then((module) => ({ default: module.AdminMonitorPage })));
const AgentManagement = lazy(() => import('./AgentManagementPanel').then(module => ({ default: module.AgentManagementPanel })));

const sections = [
  { id: 'account', label: '我的账户', group: '个人', icon: KeyRound, permission: null },
  { id: 'users', label: '权限管理', group: '权限中心', icon: Users, permission: 'users' },
  { id: 'monitor', label: '用户监控', group: '平台', icon: Activity, permission: 'monitor' },
  { id: 'agents', label: 'Agent 配置', group: '平台', icon: SlidersHorizontal, permission: 'settings' },
  { id: 'settings', label: '平台设置', group: '平台', icon: Settings, permission: 'settings' },
  { id: 'agent', label: 'Agent API', group: '集成', icon: Braces, permission: 'agent_api' },
  { id: 'collaboration-skill', label: 'agent-docs', group: '集成', icon: BookOpen, permission: 'agent_api' },
] as const;
export type PlatformSection = typeof sections[number]['id'];

export function PlatformCenter({ ownedProjectIds, agents, phoneAppearance, fromPhoneHome, currentUser, initialSection = 'account', onClose, onOpenSession, onLogout }: {
  ownedProjectIds?: ReadonlySet<string>; agents?: AgentDescriptor[]; phoneAppearance?: { theme: ReactNode; fontSize: ReactNode }; fromPhoneHome?: boolean; currentUser: AuthUser; initialSection?: PlatformSection; onClose: () => void;
  onOpenSession: (projectId: string, sessionId: string) => void; onLogout: () => void;
}) {
  const query = usePermissions();
  const handset = useTouchPhone();
  const [detail,setDetail] = useState(initialSection !== 'account');
  const directory = handset && !detail;
  const phoneMenu = handset && fromPhoneHome;
  const homeDirectory = directory && phoneMenu;
  const [selected, setSelected] = useState<PlatformSection | 'appearance' | 'fontSize' | 'providers'>(initialSection);
  const phoneAccount=phoneMenu && detail && selected==='account';
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordSaved, setPasswordSaved] = useState(false);
  const dialogRef = useRef<HTMLElement>(null);
  const back = useCallback(() => setDetail(false), []);
  usePhoneSettingsBack(handset && detail && !!query.data && !query.error, dialogRef, back);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const features:Partial<Record<PlatformSection,string>> = {agents:'agent_config', 'collaboration-skill':'agent_docs'};
  const allowed = sections.filter(section=>{
    if (section.permission===null) return true;
    if (section.id==='users') return ['users','roles','project_access','agent_api'].some(key=>hasPermission(query.data,key));
    const feature = features[section.id];
    return hasPermission(query.data,section.permission) && (!feature || featureAllowed(query.data,feature));
  });
  const canConfigure = allowed.some(section => section.id === 'agents');
  const canReadAgents = hasPermission(query.data, 'agent_api');
  const showProviders = phoneMenu && (canConfigure || canReadAgents);
  const configReadOnly = !hasPermission(query.data, 'settings', 'write') || !featureAllowed(query.data,'agent_config','write');
  const current = showProviders && selected === 'providers' ? {id:'providers', label:'Provider'} :
    phoneMenu && selected === 'appearance' ? {id:'appearance', label:'外观'} :
    phoneMenu && selected === 'fontSize' ? {id:'fontSize', label:'字体与字号'} :
    allowed.find((section) => section.id === selected) ?? allowed[0];
  const displayName = currentUser.display_name?.trim();
  function accountToolbar(createButton?: ReactNode, multiple=false) {
    return <div className="account-overview">
      <div className="account-identity">
        <span>{displayName || currentUser.username}
          {displayName && displayName !== currentUser.username && <span className="ml-1 text-xs" style={{color:'var(--text-secondary)'}}>@{currentUser.username}</span>}
        </span>
        {query.data?.roles.map(role=><span key={role.id} className="px-1.5 text-xs" style={{lineHeight:'22px'}}>{role.name}</span>)}
      </div>
      {passwordSaved && <span role="status" style={{color:'var(--success)'}}>密码已修改</span>}
      <div className="account-actions">
        <button type="button" onClick={()=>{setPasswordSaved(false);setPasswordOpen(true);}} className="rounded border" style={{borderColor:'var(--border)'}}>修改密码</button>
        <button type="button" onClick={onLogout} className="rounded border" style={{borderColor:'var(--border)'}}>{multiple ? '退出全部登录' : '退出登录'}</button>
        {createButton}
      </div>
    </div>;
  }
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      // Nested confirmation dialogs handle their own keyboard interactions.
      if (dialogRef.current?.querySelector('.fixed.inset-0') ||
          (event.target instanceof Element && event.target.closest('[data-dialog-frame]'))) return;
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
      // The phone directory shares navigation with the bottom tabs.
      if (homeDirectory || event.key !== 'Tab') return;
      const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]') ?? [])].filter((control) => control.offsetParent !== null && !control.closest('fieldset:disabled'));
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); if (previousFocus?.isConnected) previousFocus.focus(); };
  }, [onClose, homeDirectory]);
  return (
    <div data-handset={handset} data-home={fromPhoneHome} className="manager-ui-host manager-overlay fixed inset-0 z-40 flex items-center justify-center p-3" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} role="dialog" aria-modal={!homeDirectory} aria-label="平台管理" className="manager-ui manager-platform flex h-[calc(100dvh-24px)] w-full max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded border" style={{ background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}>
        {!homeDirectory && (
          <header className="manager-platform-header flex shrink-0 items-center border-b" style={{ borderColor: 'var(--border)' }}>
            {handset && detail && <button aria-label="返回管理分类" onClick={back}><ChevronLeft size={22}/></button>}
            {!handset && <LayoutGrid size={18} color="var(--text-primary)"/>}<h2 id="platform-center-title" className="font-semibold">{handset ? (directory ? '我的' : current.label) : '平台管理'}</h2>
            {!handset && <><ChevronRight size={14} color="var(--text-muted)"/><span>{current.label}</span></>}
            <button ref={closeButtonRef} aria-label="关闭平台管理" onClick={onClose} className="ml-auto rounded-md"><X size={17}/></button>
          </header>
        )}
        {query.isPending ? <div className="flex flex-1 items-center justify-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" />正在加载权限…</div> : query.error ? <div role="alert" className="p-6 text-sm">权限加载失败：{query.error.message}<button onClick={() => { void query.refetch(); }} className="ml-3 underline">重试</button></div> : (
          <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
            <nav inert={handset && detail} aria-hidden={handset && detail} aria-label="平台管理分类" className="manager-navigation flex shrink-0 overflow-x-auto border-b sm:flex-col sm:overflow-y-auto sm:border-r sm:border-b-0" style={{ borderColor: 'var(--border)', background: 'var(--bg-primary)' }}>
              {phoneMenu ? <div className="phone-settings-list">
                <button type="button" onClick={() => { setSelected('account'); setDetail(true); }}>
                  <UserRound size={19} />我的账户<ChevronRight className="ml-auto" size={16} />
                </button>
                {showProviders && <button type="button" onClick={() => { setSelected('providers'); setDetail(true); }}>
                  <SlidersHorizontal size={19} />Provider<ChevronRight className="ml-auto" size={16} />
                </button>}
                <button type="button" onClick={() => { setSelected('appearance'); setDetail(true); }}>
                  <Sun size={19} />外观<ChevronRight className="ml-auto" size={16} />
                </button>
                <button type="button" onClick={() => { setSelected('fontSize'); setDetail(true); }}>
                  <Type size={19} />字体与字号<ChevronRight className="ml-auto" size={16} />
                </button>
                <button type="button" onClick={() => window.location.reload()}>
                  <RefreshCw size={19} />刷新应用
                </button>
              </div> : <>
              {['个人', '权限中心', '平台', '集成'].map((group) => {
                const items = allowed.filter((section) => section.group === group);
                return items.length > 0 && <div key={group} className="shrink-0"><div className="mb-2 px-2 text-ui-11" style={{ color: 'var(--text-muted)' }}>{group}</div><div className="flex gap-1 sm:flex-col">{items.map((item) => <button key={item.id} onClick={() => {setSelected(item.id);setDetail(true);}} aria-current={!directory && item.id === current.id ? 'page' : undefined} className="flex items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-sm text-left"><item.icon className="h-4 w-4 shrink-0" />{item.label}{handset && <ChevronRight className="ml-auto" size={16}/>}</button>)}</div></div>;
              })}
              {handset && <ServerLink />}
              </>}
            </nav>
            <div hidden={directory} className="manager-detail min-h-0 min-w-0 flex-1 flex flex-col">
              <div key={current.id} data-section={current.id} className="platform-center-scroll manager-content min-h-0 flex-1 overflow-y-auto">
                <Suspense fallback={<div className="p-6 text-sm">正在加载…</div>}>
                  {current.id === 'appearance' && phoneAppearance?.theme}
                  {current.id === 'fontSize' && phoneAppearance?.fontSize}
                  {current.id === 'account' && <div className="page-content">
                    {phoneAccount ? <PhoneUsers current={currentUser} toolbar={multiple=>accountToolbar(undefined,multiple)}/>
                      : !phoneMenu && query.data && featureAllowed(query.data,'api_keys')
                      ? <ApiKeys permissions={query.data} renderToolbar={accountToolbar} />
                      : accountToolbar()}
                    {passwordOpen&&<Dialog title="修改密码" appearance="manager" onClose={()=>setPasswordOpen(false)}><ChangePassword inDialog onSuccess={()=>{setPasswordOpen(false);setPasswordSaved(true);}}/></Dialog>}
                  </div>}
                  {current.id === 'users' && query.data && <PermissionCenter currentUser={currentUser} permissions={query.data} />}
                  {current.id === 'settings' && <SettingsPanel userId={currentUser.id} auxiliary={hasPermission(query.data,'settings','write') && featureAllowed(query.data,'platform_ai','write') && featureAllowed(query.data,'ai_sources','write')} administrator={currentUser.role==='admin'} embedded onClose={onClose} readOnly={!hasPermission(query.data, 'settings', 'write')} />}
                  {current.id === 'providers' && detail && <>
                    <div className="phone-provider-status" role="group" aria-label="Provider 用量">
                      <AgentProviderStatuses phone agents={agents} isAdmin={currentUser.role==='admin'}
                        canReadAgents={canReadAgents} canReadSettings={canConfigure}/>
                    </div>
                    {canConfigure && <AgentManagement administrator={currentUser.role==='admin'} phone readOnly={configReadOnly} />}
                  </>}
                  {current.id === 'agents' && <AgentManagement administrator={currentUser.role==='admin'} readOnly={configReadOnly} />}
                  {current.id === 'agent' && <AgentGuide showCatalog={featureAllowed(query.data, "platform_ai", "read")} embedded onClose={onClose} />}
                  {current.id === 'collaboration-skill' && <CollaborationSkill />}
                  {current.id === 'monitor' && <Monitor ownedProjectIds={ownedProjectIds} onBack={onClose} onOpenSession={onOpenSession} canWrite={hasPermission(query.data, 'monitor', 'write')} canDelete={hasPermission(query.data, 'monitor', 'delete')} canOpenSessions={currentUser.role === 'admin'} />}
                </Suspense>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

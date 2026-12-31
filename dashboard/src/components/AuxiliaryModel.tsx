import {isNativeClient} from '../lib/ai-source';
import {StatusToggle} from './StatusToggle';
import {AiSourceFields} from './AiSourceFields';
import './PlatformAiConfiguration.css';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2} from 'lucide-react';
import { platformAiApi, type ModelProbeResult, type PlatformAiConfig } from '../lib/platform-ai';

const fieldStyle = { background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' };
const muted = { color: 'var(--text-secondary)' };
const fieldClass = 'w-full rounded-md border px-3 py-2 text-sm outline-none focus:ring-1';
const buttonClass = 'rounded-md border px-3 py-2 text-sm disabled:opacity-40';
export function AuxiliaryModel() {
  const query = useQuery({queryKey: ['platform-ai-config'], queryFn: platformAiApi.config});
  if (query.error) return <p role="alert" className="p-5 text-red-400">{query.error.message}</p>;
  if (!query.data) return <p className="p-5 text-sm">正在加载配置…</p>;
  return <AiConfigForm initial={query.data.config} />;
}

function AiConfigForm({initial}: {initial: PlatformAiConfig}) {
  const client = useQueryClient();
  const [config, setConfig] = useState(initial);
  const [savedConfig,setSavedConfig]=useState(initial);
  const native=isNativeClient(config.source);
  const local=!!config.source&&config.source.kind!=='api';
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'models' | 'test' | 'save' | null>(null);
  const [models, setModels] = useState<string[] | null>(null);
  const [probe, setProbe] = useState<ModelProbeResult | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  function updateConnection(patch: Partial<PlatformAiConfig>) {
    setConfig({...config, ...patch}); setProbe(null); setNotice(''); setError('');
    if ('endpoint' in patch) setModels(null);
  }
  async function check(action: 'models' | 'test') {
    if (busy) return;
    setBusy(action); setError(''); setNotice(''); setProbe(null);
    if (action === 'models') setModels(null);
    const draft = {source:config.source,endpoint: config.endpoint.trim(), model: config.model.trim(), timeout_ms: config.timeout_ms, ...(key ? {api_key: key} : {})};
    try {
      if (action === 'models') setModels((await platformAiApi.discoverModels(draft)).models);
      else setProbe(await platformAiApi.testConnection(draft));
    } catch (failure) {
      setError((failure instanceof Error ? failure.message : '请求失败') + (action === 'models' ? '。可手动填写模型名称，再测试连通性。' : ''));
    } finally {setBusy(null);}
  }
  async function save() {
    if (busy) return;
    setBusy('save'); setNotice(''); setError(''); setProbe(null);
    try {
      const values: Partial<PlatformAiConfig> = {...config};
      delete values.api_key_configured;
      const result = await platformAiApi.saveConfig({...values, ...(key ? {api_key: key} : {})});
      setConfig(result.config);setSavedConfig(result.config); setKey(''); setNotice('配置已保存');
      client.setQueryData(['platform-ai-config'], result);
    } catch (failure) {setError(failure instanceof Error ? failure.message : '保存失败');}
    finally {setBusy(null);}
  }
  const dirty=!!key||JSON.stringify(config)!==JSON.stringify(savedConfig);
  return <form aria-label="辅助模型配置" className="platform-ai-config" onSubmit={event=>{event.preventDefault();void save();}}>
    <header className="ai-config-heading"><div><h3>模型与连接</h3><p>用于会话自动命名和按需辅助记忆整理。关闭后，superAgent 和渠道仍可工作。</p></div><label className="ai-config-enable">辅助模型<StatusToggle aria-label="启用辅助模型" checked={config.enabled} disabled={!!busy} onChange={event=>{setConfig({...config,enabled:event.target.checked});setNotice('');}}/></label></header>
    <fieldset disabled={!!busy} className="ai-config-body"><section className="ai-config-card">
    <AiSourceFields value={config.source} model={config.model} onModelChange={model=>updateConnection({model})} onChange={(source,defaultModel)=>{setModels(null);updateConnection({source,...(source.kind!==(config.source?.kind||'api')?{model:defaultModel||''}:{})});}}/>
    {!local&&<><label className="block text-sm">模型 API 地址<input className={fieldClass + ' mt-2'} style={fieldStyle} value={config.endpoint} onChange={event => updateConnection({endpoint: event.target.value})} placeholder="https://provider.example/v1" /></label>
    <label className="block text-sm">API Key<input type="password" autoComplete="new-password" className={fieldClass + ' mt-2'} style={fieldStyle} value={key} onChange={event => {setKey(event.target.value); setModels(null); setProbe(null); setNotice(''); setError('');}} placeholder={config.api_key_configured ? '已配置，留空保留' : '输入 API Key'} /></label>
    <div className="space-y-3">
      <button type="button" disabled={!config.endpoint.trim() || (!key && !config.api_key_configured)} className={buttonClass} style={fieldStyle} onClick={() => void check('models')}>{busy === 'models' ? '正在获取模型…' : '获取模型列表'}</button>
      <p className="text-xs leading-6" style={muted}>填写地址和 Key 后即可获取模型列表。选择模型后可测试文本响应，无需先保存或启用。</p>
      {models !== null && (models.length ? <label className="block text-sm">选择探测到的模型<select className={fieldClass + ' mt-2'} style={fieldStyle} value={models.includes(config.model) ? config.model : ''} onChange={event => {if (event.target.value) updateConnection({model: event.target.value});}}><option value="">已发现 {models.length} 个模型，请选择</option>{models.map(model => <option key={model} value={model}>{model}</option>)}</select></label> : <p className="text-xs" style={muted}>接口返回的模型列表为空，可手动填写模型名称。</p>)}
    </div>
    </>}
    {!native&&<label className="block text-sm">模型名称<input className={fieldClass + ' mt-2'} style={fieldStyle} value={config.model} onChange={event => updateConnection({model: event.target.value})} placeholder={local?'留空使用客户端默认模型':'从上方列表选择，也可手动输入'} /></label>}
    </section>
    {probe && <section aria-label="模型连通性测试结果" className="ai-config-card ai-config-test" style={{borderColor: 'var(--border)'}}><p role="status" style={{color: probe.ok ? 'var(--success)' : 'var(--text-primary)'}}>{probe.ok ? '测试通过，可用于辅助模型' : '测试未全部通过'} · {probe.model} · {(probe.elapsed_ms / 1000).toFixed(1)} 秒</p>{([['connection','接口连接'],['response','模型响应']] as const).map(([id,label]) => <div key={id}><span>{label}：{({passed: '通过', failed: '失败', skipped: '未测试'})[probe.checks[id].status]}</span><p className="mt-1 text-xs leading-6" style={muted}>{probe.checks[id].message}</p></div>)}</section>}
    <label className="block text-sm">单次模型超时（毫秒）<input type="number" min={1000} max={120000} required className={fieldClass + ' mt-2'} style={fieldStyle} value={Number.isNaN(config.timeout_ms) ? '' : config.timeout_ms} onChange={event=>updateConnection({timeout_ms:event.target.valueAsNumber})} /></label>
    </fieldset>
    <footer className="ai-config-actions"><div className="ai-config-save-state">{error?<p role="alert" className="ai-config-error">{error}</p>:notice?<p role="status" className="ai-config-success">{notice}</p>:<p>{dirty?'有未保存的修改':'当前配置已保存'}</p>}<small>测试会使用所选模型额度。保存后配置生效。</small></div><div className="ai-config-action-buttons"><button type="button" className="ai-config-button" disabled={!!busy||(!local&&(!config.endpoint.trim()||!config.model.trim()||(!key&&!config.api_key_configured)))} onClick={()=>void check('test')}>{busy==='test'&&<Loader2 size={14} className="animate-spin"/>}{busy==='test'?'正在测试…':'测试连通性'}</button><button type="submit" className="ai-config-button ai-config-primary" disabled={!!busy}>{busy==='save'&&<Loader2 size={14} className="animate-spin"/>}{busy==='save'?'保存中…':'保存模型配置'}</button></div></footer>
  </form>;
}

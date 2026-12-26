import {useState} from 'react';
import {Check, ChevronDown, ExternalLink, Globe, X} from 'lucide-react';
import {confirmDiscardAllEditors} from '../lib/unsaved-files';

function platformAddress(input:string) {
  const value=input.trim();
  if(!value || value.length>1024 || /[\s\\?#@]/.test(value))return;
  try {
    const url=new URL(value.includes('://') ? value : 'https://'+value);
    if(!['https:','http:'].includes(url.protocol) || url.username || url.password)return;
    url.pathname=url.pathname.replace(/\/+$/,'')+'/';
    return url.href;
  } catch { return; }
}

function readSites(key:string) {
  try {
    const saved:unknown=JSON.parse(localStorage.getItem(key) || '[]');
    if(Array.isArray(saved))return saved.filter((v):v is string=>typeof v==='string' && platformAddress(v)===v).slice(0,20);
  } catch { /* unavailable storage */ }
  return [];
}

export function PhonePlatforms({userId}:{userId:string}) {
  const key='phone-platforms:'+userId;
  const [open,setOpen]=useState(false);
  const [sites,setSites]=useState(()=>readSites(key));
  const [error,setError]=useState('');
  function save(next:string[]) {
    try { localStorage.setItem(key,JSON.stringify(next)); }
    catch { setError('无法保存，请检查浏览器存储权限');return false; }
    setSites(next);
    setError('');
    return true;
  }
  return <section className="phone-switch">
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <Globe size={18}/>切换平台<ChevronDown size={16}/>
    </button>
    {open && <>
      <div className="phone-switch-row"><span>{location.origin}</span><Check size={16} aria-label="当前平台"/></div>
      {sites.map(site=><div className="phone-switch-row" key={site}>
        <a href={site} rel="noopener noreferrer" onClick={e=>{if(!confirmDiscardAllEditors())e.preventDefault();}}>
          <span>{site}</span><ExternalLink size={15}/>
        </a>
        <button type="button" aria-label={'移除平台 '+site} onClick={()=>save(sites.filter(item=>item!==site))}><X size={16}/></button>
      </div>)}
      <form onSubmit={e=>{
        e.preventDefault();
        const field=e.currentTarget.elements.namedItem('address') as HTMLInputElement;
        const site=platformAddress(field.value);
        if(!site)return setError('请输入 HTTP 或 HTTPS 地址，不含凭据、查询参数或片段');
        if(new URL(site).origin===location.origin || sites.includes(site))return setError('这个平台已在列表中');
        if(sites.length>=20)return setError('最多保存 20 个平台，请先移除一个地址');
        if(save([...sites,site]))field.value='';
      }}>
        <input name="address" aria-label="平台地址" inputMode="url" autoCapitalize="none" autoCorrect="off"
          maxLength={1024} required placeholder="https://地址:端口" onChange={()=>setError('')}/>
        <button type="submit">添加平台</button>
      </form>
      {error && <p role="alert">{error}</p>}
    </>}
  </section>;
}

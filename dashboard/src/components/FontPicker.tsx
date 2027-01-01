import {useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Check, ChevronDown, ChevronLeft, ChevronRight, RefreshCw} from 'lucide-react';
import {Dialog} from './Dialog';
import {appFontStack, HUMANIST_FONT} from '../lib/app-font';
import {fontCatalog, fontKey, fontStyles, type LocalFace} from '../lib/font-catalog';

const pageSize = 24;

export function FontPicker({family, onPick, onCustom}: {
  family: string;
  onPick: (family: string) => void;
  onCustom: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [fonts, setFonts] = useState(() => fontCatalog([]));
  const hasLocal = fonts.some(font => font.installed);
  const reading = useRef(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [style, setStyle] = useState('');
  const [source, setSource] = useState('');
  // Before the first interaction, follow the selection even if local fonts arrive later.
  const [requestedPage, setPage] = useState<number | null>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const current = fonts.find(font => font.family === family);
  const needle = fontKey(query);
  const filtered = useMemo(() => fonts.filter(font =>
    (source === '本机' ? font.installed : !source || font.source === source) && (!style || font.style === style) &&
    font.search.includes(needle)), [fonts, needle, source, style]);
  const page = requestedPage ?? Math.max(0, Math.floor(filtered.findIndex(font => font.family === family) / pageSize));
  const start = page * pageSize;
  useLayoutEffect(() => {
    if (open && requestedPage === null) selected.current?.scrollIntoView?.({block: 'center'});
  }, [open, requestedPage, filtered]);
  const queryFonts = (window as Window & {queryLocalFonts?: () => Promise<LocalFace[]>}).queryLocalFonts;
  const unavailable = window.isSecureContext === false ? '读取本机字体需要 HTTPS 或 localhost。'
    : !queryFonts ? '此浏览器不支持读取本机字体。' : '';

  async function loadFonts(explicit: boolean) {
    if (!queryFonts || reading.current) return;
    reading.current = true;
    setLoading(true);
    setMessage('');
    try {
      const catalog = fontCatalog(await queryFonts.call(window));
      const found = catalog.some(font => font.installed);
      setFonts(catalog);
      setMessage(found ? '' : '浏览器未返回可用字体，请检查网站权限。');
      if (explicit) { setSource(found ? '本机' : ''); setPage(0); }
    } catch (error) {
      setFonts(fontCatalog([]));
      setSource('');
      setPage(0);
      setMessage(error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name)
        ? '未获本机字体权限，请在浏览器的网站设置中允许访问。' : '读取失败，请重试。');
    } finally {
      reading.current = false;
      setLoading(false);
    }
  }

  async function expand() {
    setOpen(true);
    setPage(null);
    setSource('');
    setQuery('');
    setStyle('');
    if (unavailable || hasLocal || !navigator.permissions) return;
    try {
      const permission = await navigator.permissions.query({name: 'local-fonts' as PermissionName});
      if (permission.state === 'granted') await loadFonts(false);
    } catch { /* Some browsers only support an explicit read. */ }
  }

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return <div className="font-picker">
    <div className="font-picker-heading">
      <span>平台字体</span>
      <button type="button" onClick={() => { close(); onCustom(); }}>自定义字体</button>
    </div>
    <button type="button" className="settings-panel-control font-picker-trigger" aria-label="平台字体"
      aria-haspopup="dialog" aria-expanded={open} aria-description={current?.label ?? family} ref={trigger} onClick={expand}>
      <span>{current?.label ?? (family || '自定义字体')}</span><ChevronDown size={15} aria-hidden/>
    </button>
    {open && <Dialog title="选择平台字体" size="lg" appearance="manager" className="font-picker-dialog" onClose={close}>
      <div className="font-picker-menu">
        <div className="font-picker-search">
          <input type="search" aria-label="搜索字体" placeholder="搜索中文名、英文名或别名"
            value={query} onChange={event => {setQuery(event.target.value); setPage(0);}}/>
          {!unavailable && <button type="button" disabled={loading} onClick={() => loadFonts(true)}>
            <RefreshCw size={13} aria-hidden/>{loading ? '读取中…' : hasLocal ? '刷新本机字体' : '读取本机字体'}
          </button>}
        </div>
        <div className="font-picker-filters">
          <select aria-label="字体来源" value={source} onChange={event => {setSource(event.target.value); setPage(0);}}>
            <option value="">全部来源</option>
            <option>内置</option>
            {hasLocal && <option>本机</option>}
            <option>待确认</option>
          </select>
          <select aria-label="字体分类" value={style} onChange={event => {setStyle(event.target.value); setPage(0);}}>
            <option value="">全部分类</option>
            {fontStyles.map(value => <option key={value}>{value}</option>)}
          </select>
          <span role="status">{filtered.length} 个字体家族</span>
          {filtered.length > pageSize && <div className="font-picker-pages">
            <button type="button" aria-label="上一页字体" disabled={!page} onClick={() => setPage(page - 1)}><ChevronLeft size={16}/></button>
            {page + 1} / {Math.ceil(filtered.length / pageSize)}
            <button type="button" aria-label="下一页字体" disabled={start + pageSize >= filtered.length} onClick={() => setPage(page + 1)}><ChevronRight size={16}/></button>
          </div>}
        </div>
        {(unavailable || message) && <p role="status">{unavailable || message}仍可手动输入字体名。</p>}
        <div className="font-picker-list" key={JSON.stringify([page,source,style,needle])}>
          {filtered.slice(start, start + pageSize).map(font => (
            <button type="button" key={font.family} ref={family === font.family ? selected : undefined} aria-pressed={family === font.family}
              onClick={() => {onPick(font.family); close();}}>
              <span>{font.label}<small>{font.source}{font.family && !font.label.includes(font.family) && ' · ' + font.family}</small></span>
              <span style={{
                fontFamily: font.family === HUMANIST_FONT ? 'var(--humanist-heading-font)'
                  : font.family ? appFontStack(font.family) : 'var(--default-prose-font)',
                fontWeight: 'var(--app-font-weight)',
              }}>
                阅读与排版 · Agents 123
              </span>
              {family === font.family && <Check size={15} aria-hidden/>}
            </button>
          ))}
          {!filtered.length && <p>没有匹配的字体，请更换关键词或筛选条件。</p>}
        </div>
        <p>字体清单只在本页使用。分类按名称推断，待确认的字体可能显示为替代字体。</p>
      </div>
    </Dialog>}
  </div>;
}

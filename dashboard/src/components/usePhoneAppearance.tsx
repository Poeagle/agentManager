import { useLayoutEffect, useState } from 'react';
import { APP_FONT_OPTIONS, HUMANIST_FONT } from '../lib/app-font';
import { FontStatus, HumanistHeading } from './FontPreview';
import { applyTheme } from '../lib/themes';

const options = [
  ['light', '浅色'],
  ['midnight', '深色'],
  ['system', '跟随系统'],
] as const;
const fontSizes = [14, 16, 18, 20, 22];
const defaultSize = 16;
const defaultFamily = 'Microsoft YaHei';
const families = APP_FONT_OPTIONS.map(option => option.family);

function usePhoneChoice<T extends string | number>(key: string, values: readonly T[], tabDefault?: T) {
  const [choice, setChoice] = useState(() => {
    try {
      const current = tabDefault === undefined ? null : sessionStorage.getItem(key);
      const saved = current ?? localStorage.getItem(key);
      return values.find(value => String(value) === saved) ?? tabDefault;
    } catch {
      return undefined;
    }
  });
  useLayoutEffect(() => {
    if (tabDefault === undefined) return;
    try { sessionStorage.setItem(key, String(choice ?? tabDefault)); } catch { /* private mode */ }
  }, [choice, key, tabDefault]);
  function select(value: T) {
    setChoice(value);
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // Keep the selection for this session when storage is restricted.
    }
  }
  return [choice, select] as const;
}

export function usePhoneAppearance(handset: boolean, user: string, desktopTheme?: string) {
  const [choice, setChoice] = usePhoneChoice('agents:phone-appearance:' + user, options.map(([value]) => value));
  const [size, setSize] = usePhoneChoice('agents:phone-font-size:' + user, fontSizes, defaultSize);
  const [font, setFont] = usePhoneChoice('agents:phone-font-family:' + user, families, defaultFamily);
  const family = font ?? defaultFamily;
  const fontSize = size ?? defaultSize;
  useLayoutEffect(() => {
    if (!handset) return;
    const style = document.documentElement.style;
    style.setProperty('--phone-font-size', fontSize + 'px');
    if (!family) style.setProperty('--default-prose-font', 'var(--app-font-family)');
    return () => {
      style.removeProperty('--phone-font-size');
      style.removeProperty('--default-prose-font');
    };
  }, [handset, fontSize, family]);

  const mode = choice ?? (desktopTheme === 'light' ? 'light' : 'midnight');
  useLayoutEffect(() => {
    if (!handset) {
      applyTheme(desktopTheme);
      return;
    }
    if (mode !== 'system') {
      applyTheme(mode);
      return;
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => applyTheme(media.matches ? 'midnight' : 'light');
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [handset, mode, desktopTheme]);
  if (!handset) return undefined;
  return {
    family,
    theme: (
      <section className="phone-appearance" role="group" aria-label="手机外观">
        {options.map(([value, label]) => (
          <button type="button" key={value} aria-pressed={mode === value} onClick={() => setChoice(value)}>
            {label}
          </button>
        ))}
      </section>
    ),
    fontSize: (
      <section className="phone-font-settings">
        <div className="phone-font-label">
          <label htmlFor="phone-font-family">字体</label>
          <button type="button" disabled={fontSize === defaultSize && family === defaultFamily}
            onClick={() => { setFont(defaultFamily); setSize(defaultSize); }}>恢复默认</button>
        </div>
        <div className="phone-font-family">
          <select id="phone-font-family" value={family} onChange={event => setFont(event.target.value)}>
            {APP_FONT_OPTIONS.map(option => (
              <option key={option.family} value={option.family}>
                {option.family ? option.label : '系统默认'}
              </option>
            ))}
          </select>
          <FontStatus key={family} family={family} />
        </div>
        <div className="phone-font-label">正文字号（px）</div>
        <div className="phone-appearance" role="group" aria-label="正文字号">
          {fontSizes.map(value => (
            <button type="button" key={value} aria-pressed={fontSize === value} onClick={() => setSize(value)}>
              {value}
            </button>
          ))}
        </div>
        <p className="phone-font-note">仅在本机当前账号生效，不影响电脑端。</p>
        <div className="phone-font-preview" role="group" aria-label="字体预览">
          <p>今天有哪些安排？</p>
          {family === HUMANIST_FONT && <HumanistHeading/>}
          <p>上午整理 Agent 项目资料，<strong className="reading-emphasis">下午 3 点开会</strong>。会后我会把讨论结果发给你。</p>
        </div>
      </section>
    ),
  };
}

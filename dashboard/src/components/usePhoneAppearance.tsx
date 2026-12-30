import { useLayoutEffect, useState } from 'react';
import { applyTheme } from '../lib/themes';

const options = [
  ['light', '浅色'],
  ['midnight', '深色'],
  ['system', '跟随系统'],
] as const;
const fontSizes = [14, 16, 18, 20, 22];
const defaultSize = 16;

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
  const fontSize = size ?? defaultSize;
  useLayoutEffect(() => {
    if (!handset) return;
    const style = document.documentElement.style;
    style.setProperty('--phone-font-size', fontSize + 'px');
    return () => { style.removeProperty('--phone-font-size'); };
  }, [handset, fontSize]);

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
          <span>正文字号（px）</span>
          <button type="button" disabled={fontSize === defaultSize} onClick={() => setSize(defaultSize)}>恢复默认</button>
        </div>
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
          <p>上午整理项目资料，下午 3 点开会。会后我会把讨论结果发给你。</p>
        </div>
      </section>
    ),
  };
}

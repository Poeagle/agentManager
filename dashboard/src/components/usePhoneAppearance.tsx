import { useLayoutEffect, useState } from 'react';
import { applyTheme } from '../lib/themes';

const options = [
  ['light', '浅色'],
  ['midnight', '深色'],
  ['system', '跟随系统'],
] as const;
type Mode = (typeof options)[number][0];

export function usePhoneAppearance(handset: boolean, user: string, desktopTheme?: string) {
  const key = 'agents:phone-appearance:' + user;
  const [choice, setChoice] = useState<Mode | undefined>(() => {
    try {
      const saved = localStorage.getItem(key);
      return options.find(([value]) => value === saved)?.[0];
    } catch {
      return undefined;
    }
  });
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
  return (
    handset && (
      <section className="phone-appearance" role="group" aria-label="手机外观">
        {options.map(([value, label]) => (
          <button
            type="button"
            key={value}
            aria-pressed={mode === value}
            onClick={() => {
              setChoice(value);
              try {
                localStorage.setItem(key, value);
              } catch {
                /* Private browsing can restrict storage. */
              }
            }}
          >
            {label}
          </button>
        ))}
      </section>
    )
  );
}

import { describe, expect, it } from 'vitest';
import { applyTheme, DEFAULT_THEME, THEME_IDS, THEMES } from '../src/lib/themes';

describe('theme application', () => {
  it('matches the platform swatches to the conversation backgrounds', () => {
    expect(THEMES.find(t=>t.id==='light')?.bg).toBe('#fbfaf7');
    expect(THEMES.find(t=>t.id==='midnight')?.bg).toBe('#1e1d1b');
  });
  it('applies a known theme and falls back for unknown values', () => {
    applyTheme('light');
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    applyTheme('not-a-theme');
    expect(document.documentElement).toHaveAttribute('data-theme', DEFAULT_THEME);
    expect(THEME_IDS).toContain('midnight');
  });
});

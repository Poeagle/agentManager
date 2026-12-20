// Check opaque sRGB pairs, or the light-dark roles in the bundled stylesheet.
import { readFileSync } from 'node:fs';

function luminance(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw Error('Expected #RRGGBB, got ' + hex);
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function check(label, fg, bg, min) {
  const a = luminance(fg);
  const b = luminance(bg);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const pass = ratio >= min;
  console.log(label, fg, bg, ratio.toFixed(3), 'min', min, pass ? 'PASS' : 'FAIL');
  if (!pass) process.exitCode = 1;
}

function checkTheme() {
  const css = readFileSync(new URL('../assets/apple.css', import.meta.url), 'utf8');
  const roles = new Map();
  for (const [, key, light, dark] of css.matchAll(/--ui-([a-z-]+):\s*light-dark\((#[\da-f]+),\s*(#[\da-f]+)\)/gi)) {
    roles.set(key, [light, dark]);
  }
  for (const [index, name] of ['light', 'dark'].entries()) {
    const color = role => roles.get(role)?.[index];
    const pair = (fg, bg, min) => check([name, fg, bg].join('/'), color(fg), color(bg), min);
    for (const bg of ['bg', 'surface']) {
      for (const fg of ['text', 'muted', 'accent', 'danger']) pair(fg, bg, 4.5);
      for (const fg of ['series', 'compare']) pair(fg, bg, 3);
    }
    pair('on-accent', 'accent', 4.5);
    pair('text', 'fill', 4.5);
    pair('accent', 'fill', 3);
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 0) checkTheme();
  else {
    const min = Number(args[2] ?? 4.5);
    if (args.length < 2 || args.length > 3 || !(min >= 1 && min <= 21)) {
      throw Error('Usage: node scripts/contrast.mjs [foreground background [minimum 1..21]]');
    }
    check('custom', args[0], args[1], min);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}

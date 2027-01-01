// Reflow only whitespace outside JSON strings. Parsing and re-serializing would
// round large numbers and discard duplicate keys, original escapes and order.
export function formatCallPayload(source: string) {
  try {
    JSON.parse(source);
  } catch {
    return source; // Historical snapshots can end in the middle of a token.
  }
  let depth = 0;
  let output = '';
  let line = false;
  let opened = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (/\s/.test(c)) continue;
    const closing = c === '}' || c === ']';
    if (closing) depth--;
    if ((line || closing) && !(closing && opened)) {
      output += '\n' + '  '.repeat(Math.min(depth, 32));
    }
    opened = c === '{' || c === '[';
    line = false;
    if (c === '"') {
      const start = i;
      while (++i < source.length && source[i] !== '"') {
        if (source[i] === '\\') i++;
      }
      output += source.slice(start, i + 1);
    } else {
      output += c === ':' ? ': ' : c;
      if (opened) depth++;
      line = opened || c === ',';
    }
  }
  return output;
}

export type PayloadFold = {
  start: number;
  value: number;
  end: number;
  name: string;
  items: number;
  kind: '[' | '{' | '"';
};

// Record ranges while reflowing whitespace. Re-serializing parsed JSON would
// round large numbers and discard duplicate keys, original escapes and order.
export function formatCallPayload(source: string) {
  const folds: PayloadFold[] = [];
  try {
    JSON.parse(source);
  } catch {
    return { text: source, folds }; // A legacy snapshot can end mid-token.
  }
  const stack: PayloadFold[] = [];
  let text = '';
  let line = false;
  let previous = '';
  let start = 0;
  let key = '';
  const label = (parent?: PayloadFold) => {
    if (key) return key;
    if (!parent) return 'Payload';
    return parent.name.slice(-80) + ' 第 ' + parent.items + ' 项';
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (/\s/.test(c)) continue;
    const closing = c === '}' || c === ']';
    const parent = stack.at(-1);
    const empty = closing && (previous === '[' || previous === '{');
    if ((line || closing) && !empty) {
      text += '\n' + '  '.repeat(Math.min(stack.length - Number(closing), 32));
      start = text.length;
      key = '';
    }
    previous = c;
    const opened = c === '{' || c === '[';
    line = opened || c === ',';
    if (c === '"') {
      const token = i;
      while (++i < source.length && source[i] !== '"') {
        if (source[i] === '\\') i++;
      }
      const literal = source.slice(token, i + 1);
      if (parent?.kind === '{' && start === text.length) key = JSON.parse(literal);
      else if (literal.length - 2 > 160) {
        folds.push({
          start, value: text.length, end: text.length + literal.length, kind: c,
          name: label(parent), items: 0,
        });
      }
      text += literal;
    } else {
      if (opened) {
        const group: PayloadFold = {
          start, value: text.length, end: 0, kind: c,
          name: label(parent), items: 1,
        };
        if (parent) folds.push(group);
        stack.push(group);
      } else if (closing && parent) {
        stack.pop();
        parent.end = text.length + 1;
        if (empty && stack.length) folds.pop();
      } else if (c === ',' && parent) parent.items++;
      text += c === ':' ? ': ' : c;
    }
  }
  return { text, folds };
}

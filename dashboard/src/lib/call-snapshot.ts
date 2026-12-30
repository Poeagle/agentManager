// The gateway clips compact JSON at a fixed character limit. Only close containers
// and strings for preview. Drop unfinished keys, escapes and scalars instead of guessing.
function closePrefix(source: string) {
  const stack: string[] = [];
  let end = 0;
  let key = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '{' || c === '[') {
      if (stack.length >= 64) return '';
      stack.push(c === '{' ? '}' : ']');
      key = c === '{';
      end = i + 1;
    } else if (c === '}' || c === ']') {
      if (stack.pop() !== c) return '';
      end = i + 1;
    } else if (c === ',') {
      end = i;
      key = stack.at(-1) === '}';
    } else if (c === ':') {
      key = false;
    } else if (c === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === '\\') {
          const width = source[i + 1] === 'u' ? 6 : 2;
          if (i + width > source.length) break;
          i += width - 1;
        }
      }
      if (!key) {
        if (source[i] !== '"') return source.slice(0, i) + '"' + stack.reverse().join('');
        end = i + 1;
      }
    }
  }
  return source.slice(0, end) + stack.reverse().join('');
}

export function parseCallSnapshot(source: string, truncated: boolean) {
  try {
    return JSON.parse(source);
  } catch {
    if (truncated) {
      try {
        return JSON.parse(closePrefix(source));
      } catch {
        // Non-prefix damage cannot be recovered reliably.
      }
    }
    return undefined;
  }
}

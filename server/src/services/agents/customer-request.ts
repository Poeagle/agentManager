import { redactOutput } from './management-cli.js';

const hidden = '[REDACTED]';
const credential = /(?:^|[-_])(?:authorization|auth|cookie|password|passwd|api[-_]?key|secret|signature|token|sig|credential|jwt|turn-state|encrypted_content)$|^(?:accessToken|refreshToken|clientSecret)$/i;
const privateParam = /^(?:key|session|sid|code)$/i;

function clean(value: string) {
  return redactOutput(value.replace(/\bsk-[\w-]{10,}/g, hidden));
}

function address(url: string) {
  const safe = url.replace(/^(https?:\/\/)[^/?#]*@/i, '$1[REDACTED]@');
  return clean(safe.replace(/([?&])([^&=#]+)=([^&#]*)/g, (pair, sep, name, value) => {
    try {
      const decoded = decodeURIComponent(value);
      const field = decodeURIComponent(name);
      if (!credential.test(field) && !privateParam.test(field) && clean(decoded) === decoded) return pair;
    } catch { /* Unknown encoding. Omit the value. */ }
    return sep + name + '=' + hidden;
  }));
}

export function requestMetadata(method: string, url: string | null, pairs: string[]) {
  const headers: [string, string][] = [];
  for (let i = 0; i < pairs.length; i += 2) {
    const name = pairs[i];
    const value = pairs[i + 1];
    headers.push([name, credential.test(name) ? hidden : /^referer$/i.test(name) ? address(value) : clean(value)]);
  }
  return { method, url: url && address(url), headers };
}

// The gateway has already validated this JSON. Leave every non-secret token
// in place, including duplicate keys, escapes, whitespace and precise numbers.
function endString(text: string, start: number) {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === '\\') i++;
    i++;
  }
  return i + 1;
}

function endValue(text: string, start: number) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') i = endString(text, i) - 1;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (!depth) return i;
      depth--;
    } else if (!depth && /[,\s]/.test(c)) return i;
  }
  return text.length;
}

export function requestPayload(source: string) {
  let output = '', from = 0;
  for (let start = source.indexOf('"'); start >= 0;) {
    let end = endString(source, start);
    const value: string = JSON.parse(source.slice(start, end));
    const cleaned = clean(value);
    if (value !== cleaned) {
      output += source.slice(from, start) + JSON.stringify(cleaned);
      from = end;
    }
    if (credential.test(value)) {
      let next = end;
      while (/\s/.test(source[next])) next++;
      if (source[next] === ':') {
        next++;
        while (/\s/.test(source[next])) next++;
        output += source.slice(from, next) + JSON.stringify(hidden);
        from = end = endValue(source, next);
      }
    }
    start = source.indexOf('"', end);
  }
  return output + source.slice(from);
}

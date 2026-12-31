// The issuer generates a UUID and a 32-byte base64url token.
export const inviteLength = 80;
export function inviteIssue(value: string) {
  if (value.length !== inviteLength)
    return '当前为 ' + value.length + ' 个字符，需要完整的 80 个字符。请在对端点「复制配对码」。';
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.[\w-]{43}$/.test(value))
    return '配对码格式不正确。请从对端重新复制，保留中间的英文句点。';
  return '';
}

export const addressHelp = '请填写 HTTPS 或 WSS 地址。仅限内网 IPv4 可用 HTTP 或 WS，不要带路径、账号或参数。';

export function wireAddress(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error();
  const local = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(
    url.hostname,
  );
  if (!['https:', 'wss:'].includes(url.protocol) && !(local && ['ws:', 'http:'].includes(url.protocol)))
    throw Error();
  url.protocol = ['wss:', 'https:'].includes(url.protocol) ? 'wss:' : 'ws:';
  url.pathname = '/api/remote-instances/socket';
  return url.href;
}

export function fail(message: string, statusCode = 400): never {
  throw Object.assign(Error(message), { statusCode });
}
export function endpoint(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 2048 || !URL.canParse(raw)) fail('请填写有效的 API 地址');
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    fail('API 地址须为不带凭据和查询参数的 HTTP(S) 地址');
  return url.href.replace(/\/+$/, '');
}
export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(value);
}
export function modelList(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 4096 ||
    !value.every(isModelId)
  )
    fail('请选择有效模型');
  return [...new Set<string>(value)];
}
export function credential(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\r\n]/.test(value)) fail('请填写 API Key');
  return value.trim();
}

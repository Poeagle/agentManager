export function progressExcerpt(text: string, limit: number): string {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  const marker = '\n…[已省略，必要时读取详情]…\n';
  if (limit <= marker.length) return text.slice(-limit);
  const head = Math.floor((limit - marker.length) / 2);
  return text.slice(0, head) + marker + text.slice(-(limit - marker.length - head));
}

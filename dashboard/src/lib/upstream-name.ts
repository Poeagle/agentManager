// Short names are display labels only. Never use them to identify credentials.
export function upstreamName(url: string, fallback: string) {
  if (!URL.canParse(url)) return fallback;
  const { host, hostname } = new URL(url);
  if (fallback && ![host, hostname, url].includes(fallback)) return fallback;
  if (/^[\d.]+$/.test(hostname) || hostname.startsWith('[')) return host;
  return hostname.replace(/^(?:api|www)\./, '').split('.')[0] || host;
}

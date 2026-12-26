/** The app intercepts this link only in its own top-level Agents workspace. */
export function ServerLink() {
  if (!/\bAgentsMobile\/2\b/.test(navigator.userAgent)) return null;
  return (
    <a className="block text-center text-sm text-[var(--accent-ink)] py-3" href="agents-app://server">
      更改服务器
    </a>
  );
}

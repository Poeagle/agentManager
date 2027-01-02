// Account reports also cover CLI users who have no platform identity.
// Parse the recorded path, before project aliases can change its user prefix.
export function directoryUser(cwd: string) {
  if (!cwd.startsWith('/')) return null;
  const parts = cwd.split('/').filter(Boolean);
  const [root, home, workspace] = parts;
  if (root !== 'Users' && root !== 'data' && root !== 'home') return null;
  // Direct children are xlli's projects. Nested workspaces have another
  // path component for the project. The ymchen root doubles as its project.
  const nested = root === 'home' && home === 'xlli' && (parts.length >= 4 || workspace === 'ymchen');
  const name = nested ? workspace : home;
  if (!name || parts.includes('..') || parts.includes('.')) return null;
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(name) ? name : null;
}

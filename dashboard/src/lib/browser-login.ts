// Other tabs share this origin's login cookie. Do not keep their old workspace
// or socket alive when a different user becomes active.
export function reloadAfterLogin() {
  try { localStorage.setItem('browser-login-change',String(Date.now())); } catch { /* storage disabled */ }
  window.location.reload();
}

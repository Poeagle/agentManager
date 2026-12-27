import { useState } from 'react';

const limit = 500;

function readHidden(key: string | null) {
  if (key) {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(ids)) return new Set<string>(ids.slice(-limit).filter(id => typeof id === 'string'));
    } catch { /* Storage can be unavailable in a private browser. */ }
  }
  return new Set<string>();
}

export function usePhoneCardDismissals(userId: string | null) {
  const key = userId && 'agentmanager-phone-hidden-cards:' + userId;
  const [state, setState] = useState(() => ({ key, hidden: readHidden(key) }));
  if (state.key !== key) setState({ key, hidden: readHidden(key) });
  if (!key) return;
  return {
    hidden: state.hidden,
    dismiss(id: string) {
      const ids = [...new Set([...state.hidden, ...readHidden(key), id])].slice(-limit);
      try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* Keep it hidden in this view. */ }
      setState({ key, hidden: new Set(ids) });
    },
  };
}

export type PhoneCardDismissals = ReturnType<typeof usePhoneCardDismissals>;

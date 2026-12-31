import type { StoredProvider } from '../management-store.js';
import { isGrokCliProxy, grokCredentialConfigured, readGrokCredential } from './grok-subscription.js';
import {
  isGeminiCodeAssist,
  geminiCredentialConfigured,
  readGeminiCredential,
} from './gemini-subscription.js';

// Login adapters own their OAuth state and refresh. An API key must never
// inherit an unrelated subscription just because their stored IDs coincide.
const logins = new Map([
  [
    'grok_subscription',
    {
      kind: 'Grok',
      matches: isGrokCliProxy,
      configured: grokCredentialConfigured,
      promptCacheKey: true,
      identity: (id: string) => readGrokCredential(id)?.email,
    },
  ],
  [
    'gemini_subscription',
    {
      kind: 'Gemini',
      matches: isGeminiCodeAssist,
      configured: geminiCredentialConfigured,
      promptCacheKey: false,
      identity: (id: string) => {
        const c = readGeminiCredential(id);
        return c?.email && JSON.stringify([c.email, c.projectId]);
      },
    },
  ],
]);

export function loginFor(id: string, fields: StoredProvider['fields']) {
  const endpoint = String(fields.baseUrl);
  if (fields.authMode) {
    const login = logins.get(String(fields.authMode));
    return login?.matches(endpoint) ? login : undefined;
  }
  // Older configurations can predate authMode. Match both endpoint and credential.
  return [...logins.values()].find((login) => login.matches(endpoint) && login.configured(id));
}

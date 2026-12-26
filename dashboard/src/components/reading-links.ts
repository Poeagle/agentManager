import { conversationFileLocation, artifactCandidate, resolveReference } from './ConversationMarkdown';
import type { ConversationMessage } from '../lib/api';
import type { ReadingScope } from '../lib/reading-pages';

// Resolve only explicit local Markdown references, using the same authorization
// and artifact fallback as a rendered message. Never fetch remote URLs.
export function* linkedFiles(messages: ConversationMessage[], scope: ReadingScope) {
  for (const message of messages) {
    if (message.role !== 'assistant' || message.presentation || message.startup_kind) continue;
    for (const match of message.text.matchAll(/\]\(([^)\n]{1,2048})\)/g)) {
      const source = match[1];
      const location = conversationFileLocation(source, scope.root);
      if (!location) continue;
      const { path, position } = location;
      const project = scope.root && path.startsWith(scope.root + '/') ? scope.project : null;
      const alternate = artifactCandidate(source, scope.artifacts);
      const name = path.split('/').at(-1);
      if (name)
        yield {
          message,
          path,
          position,
          name,
          project,
          alternate,
          read: (signal: AbortSignal) => resolveReference(path, project, alternate, signal),
        };
    }
  }
}

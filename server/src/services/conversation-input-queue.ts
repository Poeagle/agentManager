const pendingInputs = new Map<string, Promise<unknown>>();

/** Serialize native submissions and automatic conversation replacement on a tab. */
export function withConversationInput<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const prior = pendingInputs.get(sessionId) ?? Promise.resolve();
  const submission = prior.catch(() => {}).then(operation);
  pendingInputs.set(sessionId, submission);
  return submission.finally(() => {
    if (pendingInputs.get(sessionId) === submission) pendingInputs.delete(sessionId);
  });
}

type StatusNotifier = () => void;

const notifierSet = new Set<StatusNotifier>();

/** Subscribe to every committed state change the engine announces. */
export function subscribeStatus(notifier: StatusNotifier): () => void {
  notifierSet.add(notifier);
  return () => {
    notifierSet.delete(notifier);
  };
}

/** Push after a write; an SSE client re-reads the snapshot, no polling. */
export function publishStatus(): void {
  for (const notifier of [...notifierSet]) {
    try {
      notifier();
    } catch {
      // A broken listener must never break the write that published.
    }
  }
}

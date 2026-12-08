/**
 * Tells the screens that show a saved draft (the sidebar's editing sign, the "Unfinished draft"
 * rows) that it changed. Read with `useSyncExternalStore(subscribe, revision)`.
 */
export function createDraftSignal() {
  const listeners = new Set<() => void>();
  let revision = 0;
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revision: (): number => revision,
    notify(): void {
      revision += 1;
      for (const listener of listeners) listener();
    },
  };
}

/** What the editing sign, the "Unfinished draft" row and its modal show of a draft. */
export type DraftSummary = { title: string; where: string };

import type { Database } from "./database.js";
import type { EventStore } from "./event-store.js";
import { TaskJournal } from "./task-journal.js";

export interface TxContext {
  /** Persists an event in this transaction; it is published only after the outermost COMMIT. */
  record: EventStore["record"];
  journal: TaskJournal;
}

/**
 * Runs `fn` in one transaction (joining an open one) and publishes the events it recorded after
 * the outermost COMMIT, in record order; nothing is published on rollback. Publishing is queued
 * on `Database.afterCommit`, so this no longer needs to own the transaction.
 */
export function commitWithEvents<T>(db: Database, events: EventStore, fn: (tx: TxContext) => T): T {
  const journal = new TaskJournal(db);
  return db.transaction(() =>
    fn({
      record: (type, data) => {
        const event = events.record(type, data);
        db.afterCommit(() => events.publish(event));
        return event;
      },
      journal,
    }),
  );
}

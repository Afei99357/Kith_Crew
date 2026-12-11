import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Logger } from "../logger.js";
import { isProcessAlive } from "../util/process.js";
import { removeFile } from "../util/remove-file.js";
import { applyMigrations, MIGRATIONS } from "./migrations.js";

export interface InstanceLock {
  path: string;
  release(): void;
}

export function acquireInstanceLock(dataDir: string): InstanceLock {
  const path = join(dataDir, "kith.lock");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      closeSync(fd);
      return {
        path,
        release() {
          try {
            removeFile(path);
          } catch {
            /* ignore */
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const raw = readFileSync(path, "utf8");
      let pid: number | null = null;
      try {
        pid = (JSON.parse(raw) as { pid?: number }).pid ?? null;
      } catch {
        pid = null;
      }
      if (isProcessAlive(pid)) {
        throw new Error(`Another Kith Crew instance is running (pid ${pid}) at ${path}`);
      }
      removeFile(path);
      if (attempt === 1) throw new Error(`Unable to acquire instance lock at ${path}`);
    }
  }
  throw new Error(`Unable to acquire instance lock at ${path}`);
}

/** The versions recorded in `schema_migrations`; empty when the table is missing. */
function appliedVersions(db: DatabaseSync): Set<number> {
  try {
    const rows = db.prepare("SELECT version FROM schema_migrations").all() as Array<{
      version: number;
    }>;
    return new Set(rows.map((row) => row.version));
  } catch {
    return new Set();
  }
}

function backupIfNeeded(dbPath: string, logger: Logger): void {
  if (!existsSync(dbPath)) return;
  const probe = new DatabaseSync(dbPath);
  try {
    // Any migration not yet recorded, not only those above the highest: migrations from
    // branches merged in different orders can leave a gap below it.
    const applied = appliedVersions(probe);
    if (MIGRATIONS.every((migration) => applied.has(migration.version))) return;
    try {
      probe.exec("PRAGMA wal_checkpoint(FULL)");
    } catch {
      /* ignore */
    }
  } finally {
    probe.close();
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${dbPath}.bak-${stamp}`;
  copyFileSync(dbPath, backupPath);
  logger.info("Database backup created before migration", { backupPath });
}

export class Database {
  readonly raw: DatabaseSync;
  readonly path: string;
  private closed = false;
  /** The database's logger, also for the stores and services built on it. */
  readonly log: Logger;

  constructor(path: string, logger: Logger) {
    this.path = path;
    this.log = logger.child("database");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    backupIfNeeded(path, logger);
    this.raw = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort */
    }
    this.raw.exec("PRAGMA journal_mode = WAL");
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.raw.exec("PRAGMA busy_timeout = 5000");
    this.raw.exec("PRAGMA synchronous = NORMAL");
    const result = applyMigrations(this.raw);
    if (result.applied.length > 0) {
      logger.info("Applied database migrations", {
        versions: result.applied,
        schema: result.current,
      });
    }
  }

  /** Open transaction depth shared by every store helper on this connection. */
  private depth = 0;
  /** Set when a joined (nested) transaction threw; the outermost one then rolls back. */
  private rollbackOnly = false;
  /** The first error a joined transaction threw, kept as the cause when the outer one rolls back. */
  private rollbackCause: unknown = undefined;

  /** Work to run after the outermost transaction commits, in the order it was queued. */
  private committed: Array<() => void> = [];

  /**
   * Runs `fn` after the outermost open transaction commits (dropped if it rolls back), or now
   * when no transaction is open. Used to publish notifications only for committed writes.
   */
  afterCommit(fn: () => void): void {
    if (this.depth > 0) this.committed.push(fn);
    else fn();
  }

  /** Told of each task status written on this connection (see onTaskStatus). */
  private readonly taskStatusListeners: Array<(taskId: string, status: string) => void> = [];

  /**
   * Calls `listener` with every task status the stores write on this connection (each write,
   * whether or not the status changed), once the write is committed; never for a rolled-back one.
   */
  onTaskStatus(listener: (taskId: string, status: string) => void): void {
    this.taskStatusListeners.push(listener);
  }

  /** For the stores that write a task's status: tells the listeners after the write commits. */
  taskStatusWritten(taskId: string, status: string): void {
    for (const listener of this.taskStatusListeners)
      this.afterCommit(() => {
        try {
          listener(taskId, status);
        } catch (error) {
          this.log.error("Task status listener failed", {
            taskId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
  }

  get inTransaction(): boolean {
    return this.depth > 0;
  }

  /**
   * Runs `fn` in one read snapshot (deferred BEGIN … COMMIT), or joins the open transaction, so
   * several reads (a page and its watermark) see the same committed state.
   */
  read<T>(fn: (db: DatabaseSync) => T): T {
    return this.transaction(fn, "DEFERRED");
  }

  /** Runs `fn` in BEGIN IMMEDIATE, or joins the open transaction. A nested throw rolls back all. */
  transaction<T>(fn: (db: DatabaseSync) => T, mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE"): T {
    if (this.depth > 0) {
      this.depth += 1;
      try {
        return fn(this.raw);
      } catch (error) {
        if (!this.rollbackOnly) this.rollbackCause = error;
        this.rollbackOnly = true;
        throw error;
      } finally {
        this.depth -= 1;
      }
    }
    this.raw.exec(mode === "IMMEDIATE" ? "BEGIN IMMEDIATE" : "BEGIN");
    this.depth = 1;
    this.rollbackOnly = false;
    this.rollbackCause = undefined;
    this.committed = [];
    let value: T;
    try {
      value = fn(this.raw);
      if (this.rollbackOnly)
        throw new Error("A nested transaction failed; the enclosing transaction was rolled back.", {
          cause: this.rollbackCause,
        });
      this.raw.exec("COMMIT");
    } catch (error) {
      this.committed = [];
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw error;
    } finally {
      this.depth = 0;
      this.rollbackOnly = false;
      this.rollbackCause = undefined;
    }
    // Committed: run the queued work outside any transaction. One failure must not skip the rest.
    const queued = this.committed;
    this.committed = [];
    for (const run of queued)
      try {
        run();
      } catch (error) {
        // The write is committed; a failed follow-up is logged and the rest still run.
        this.log.error("After-commit callback failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    return value;
  }

  /** False once `close()` ran (Kith is shutting down). */
  get isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* ignore */
    }
    this.raw.close();
  }
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

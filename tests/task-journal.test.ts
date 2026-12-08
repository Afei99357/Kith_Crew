import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskFact } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { commitWithEvents } from "../apps/server/src/db/commit.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { TaskJournal } from "../apps/server/src/db/task-journal.js";
import { createLogger } from "../apps/server/src/logger.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";

const logger = createLogger({ toStdout: false, level: "error" });
const fixtures: Array<{ dir: string; db: Database }> = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-journal-"));
  const db = new Database(join(dir, "test.sqlite"), logger);
  fixtures.push({ dir, db });
  const repos = new Repositories(db);
  const project = repos.createProject({
    name: "Journal",
    canonicalPath: join(dir, "repo"),
    gitCommonDir: null,
    isGitRepo: true,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const task = repos.createTask({
    projectId: project.id,
    title: "Lead task",
    prompt: "Do it",
    acceptanceCriteria: "Works",
    baseRef: "main",
    selection: FAKE_SELECTION,
    priority: 2,
  });
  new OrchestrationStore(db).initialize(task.id, {
    leadAgentId: "lead",
    allowMultipleAgents: true,
    workerAgentIds: ["codex"],
    allowInternalCommits: true,
  });
  return { db, taskId: task.id, journal: new TaskJournal(db), events: new EventStore(db) };
}

const posted: TaskFact = { kind: "message_posted", v: 1, messageId: "m1", transcriptId: "t1" };

describe("TaskJournal", () => {
  it("TaskJournal.append outside txn throws", () => {
    const { taskId, journal } = setup();
    expect(() => journal.append(taskId, 0, 0, posted)).toThrow(/transaction/);
  });

  it("same fact twice returns same id created:false", () => {
    const { db, taskId, journal } = setup();
    const first = db.transaction(() => journal.append(taskId, 0, 0, posted));
    expect(first.created).toBe(true);
    const second = db.transaction(() => journal.append(taskId, 0, 0, { ...posted }));
    expect(second).toEqual({ id: first.id, created: false });
    const rows = journal.facts(taskId, { limit: 10, order: "asc" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.fact).toEqual(posted);
    expect(journal.watermark(taskId)).toBe(first.id);
  });

  it("same source id different payload throws VALIDATION_ERROR", () => {
    const { db, taskId, journal } = setup();
    db.transaction(() => journal.append(taskId, 0, 0, posted));
    expect(() =>
      db.transaction(() => journal.append(taskId, 0, 0, { ...posted, transcriptId: "t2" })),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });

  it("typed fact >256KiB stored intact", () => {
    const { db, taskId, journal } = setup();
    const fact: TaskFact = {
      kind: "decision_accepted",
      v: 1,
      decisionId: "d1",
      action: "reply",
      reason: "x".repeat(300 * 1024),
      approval: "approved",
      revision: 1,
    };
    db.transaction(() => journal.append(taskId, 0, 0, fact));
    expect(
      journal.facts(taskId, { kinds: ["decision_accepted"], limit: 1, order: "desc" })[0]!.fact,
    ).toEqual(fact);
  });

  it("filters and pages facts", () => {
    const { db, taskId, journal } = setup();
    const ids = db.transaction(() =>
      ["a", "b", "c"].map((m) => journal.append(taskId, 0, 0, { ...posted, messageId: m }).id),
    );
    expect(journal.facts(taskId, { limit: 2, order: "desc" }).map((r) => r.id)).toEqual([
      ids[2],
      ids[1],
    ]);
    expect(
      journal.facts(taskId, { afterId: ids[0], limit: 5, order: "asc" }).map((r) => r.id),
    ).toEqual(ids.slice(1));
    expect(
      journal.facts(taskId, { beforeId: ids[1], limit: 5, order: "asc" }).map((r) => r.id),
    ).toEqual([ids[0]]);
    expect(journal.facts(taskId, { kinds: ["turn_claimed"], limit: 5, order: "asc" })).toEqual([]);
  });
});

describe("commitWithEvents", () => {
  it("commitWithEvents publishes after commit only; throw -> no event row, no publish", () => {
    const { db, taskId, events } = setup();
    const seen: Array<{ id: number; committed: boolean }> = [];
    events.subscribe((event) => {
      const row = db.raw.prepare("SELECT id FROM events WHERE id = ?").get(event.id);
      seen.push({ id: event.id, committed: !db.inTransaction && row !== undefined });
    });
    const mark = new TaskJournal(db).watermark(taskId);
    const before = (db.raw.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    expect(() =>
      commitWithEvents(db, events, (tx) => {
        tx.record("task.updated", { taskId });
        tx.journal.append(taskId, 0, 0, posted);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(seen).toEqual([]);
    expect((db.raw.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(
      before,
    );
    expect(new TaskJournal(db).watermark(taskId)).toBe(mark);

    const value = commitWithEvents(db, events, (tx) => {
      const event = tx.record("task.updated", { taskId });
      expect(seen).toEqual([]);
      return event.id;
    });
    expect(seen).toEqual([{ id: value, committed: true }]);
  });
});

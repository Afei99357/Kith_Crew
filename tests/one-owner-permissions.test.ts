import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import {
  applyMigrations,
  currentSchemaVersion,
  MIGRATIONS,
} from "../apps/server/src/db/migrations.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";
import { closeInboxFixtures, inboxFixture } from "./fixtures/inbox-db.js";
import { dump } from "./fixtures/phase2/schema41.js";

const logger = createLogger({ toStdout: false, level: "error" });
const originalMigrations = [...MIGRATIONS];
const made: string[] = [];
afterEach(() => {
  closeInboxFixtures();
  MIGRATIONS.splice(0, MIGRATIONS.length, ...originalMigrations);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const permissionRows = (raw: DatabaseSync, taskId: string) =>
  raw
    .prepare(
      "SELECT id, schema_version, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' ORDER BY id",
    )
    .all(taskId) as Array<{ id: number; schema_version: number; payload_json: string }>;

function question(repos: Repositories, taskId: string, attemptId: string, n: number) {
  return repos.createInteraction({
    taskId,
    attemptId,
    nativeSessionId: null,
    nativeRequestId: `req-${n}`,
    kind: "permission",
    operation: "command",
    resource: null,
    displaySummary: `Run ${n}`,
    details: {},
    allowedResponses: ["once", "reject"],
  }).id;
}

describe("permission changes have one owner: the typed fact", () => {
  it("a change writes exactly one journal row; its id is the change's id and the answered questions point at it", () => {
    const { db, taskId, core } = inboxFixture();
    const repos = new Repositories(db);
    db.raw.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(taskId);
    const attempt = repos.createAttempt({
      taskId,
      subtaskId: null,
      runtime: FAKE_SELECTION.runtime,
      model: FAKE_SELECTION.model,
      profileId: null,
      state: "running",
    });
    const waiting = [
      question(repos, taskId, attempt.id, 1),
      question(repos, taskId, attempt.id, 2),
    ];
    const change = core.changePermission(taskId, "full", () => ({
      allowed: waiting.length,
      record: (changeId) => {
        for (const id of waiting)
          repos.resolveInteraction(id, {
            response: "once",
            automatic: "full",
            permissionChange: changeId,
          });
      },
    }))!;
    const rows = permissionRows(db.raw, taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.schema_version).toBeGreaterThan(0);
    expect(change.id).toBe(rows[0]!.id);
    expect(JSON.parse(rows[0]!.payload_json)).toEqual({
      kind: "permission_changed",
      v: 1,
      changeId: "change-1",
      from: "ask",
      to: "full",
      allowed: 2,
    });
    for (const id of waiting)
      expect(repos.getInteraction(id)!.reply).toMatchObject({ permissionChange: change.id });
    const expected = { id: change.id, from: "ask", to: "full", at: expect.any(String), allowed: 2 };
    expect(change).toEqual(expected);
    expect(core.permissionChanges(taskId)).toEqual([expected]);
    expect(core.lastPermissionChange(taskId)).toEqual(expected);
    expect(core.boundedPermissionChanges(taskId)).toEqual([expected]);

    // A second change: its own identity, still one row per change; no questions answered.
    const second = core.changePermission(taskId, "ask")!;
    expect(permissionRows(db.raw, taskId)).toHaveLength(2);
    expect(JSON.parse(permissionRows(db.raw, taskId)[1]!.payload_json).changeId).toBe("change-2");
    expect(
      core.permissionChanges(taskId).map(({ from, to, allowed }) => [from, to, allowed]),
    ).toEqual([
      ["ask", "full", 2],
      ["full", "ask", 0],
    ]);
    expect(core.lastPermissionChange(taskId)!.id).toBe(second.id);
    // Same level: no change and no row.
    expect(core.changePermission(taskId, "ask")).toBeNull();
    expect(permissionRows(db.raw, taskId)).toHaveLength(2);
  });
});

/**
 * A database at schema 45 holding what the runtime wrote before migration 46: an untyped
 * permission row per change (its id the change's id), the typed fact keyed by that id, and
 * questions answered by a change pointing at the untyped row.
 */
function legacyAt45() {
  const dir = mkdtempSync(join(tmpdir(), "kith-v45-perm-"));
  made.push(dir);
  const path = join(dir, "test.sqlite");
  const later = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 41));
  let taskId = "";
  let other = "";
  const questions: string[] = [];
  try {
    const db = new Database(path, logger);
    const repos = new Repositories(db);
    const core = new OrchestrationStore(db);
    const project = repos.createProject({
      name: "Legacy",
      canonicalPath: join(dir, "repo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const task = (name: string) => {
      const id = repos.createTask({
        projectId: project.id,
        title: name,
        prompt: "Do it",
        acceptanceCriteria: "Works",
        baseRef: "main",
        selection: FAKE_SELECTION,
        priority: 2,
      }).id;
      core.initialize(id, { leadAgentId: "lead" });
      return id;
    };
    taskId = task("a");
    other = task("b");
    const legacy = (id: string, from: string, to: string, at: string) =>
      Number(
        db.raw
          .prepare(
            "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, 1, 1, 'permission_changed', ?, ?)",
          )
          .run(id, JSON.stringify({ from, to }), at).lastInsertRowid,
      );
    const first = legacy(taskId, "ask", "workspace", "2026-01-01T00:00:00.000Z");
    const second = legacy(taskId, "workspace", "full", "2026-01-02T00:00:00.000Z");
    legacy(other, "ask", "full", "2026-01-03T00:00:00.000Z");
    const attempt = repos.createAttempt({
      taskId,
      subtaskId: null,
      runtime: FAKE_SELECTION.runtime,
      model: FAKE_SELECTION.model,
      profileId: null,
      state: "running",
    });
    for (const [n, change] of [
      [1, first],
      [2, second],
      [3, second],
    ] as const) {
      const id = question(repos, taskId, attempt.id, n);
      repos.resolveInteraction(id, {
        response: "once",
        automatic: "full",
        permissionChange: change,
      });
      questions.push(id);
    }
    // A question answered by hand carries no change.
    repos.resolveInteraction(question(repos, taskId, attempt.id, 4), { response: "once" });
    db.close();
  } finally {
    MIGRATIONS.push(...later);
  }
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  const after45 = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 45));
  try {
    applyMigrations(raw);
  } finally {
    MIGRATIONS.push(...after45);
  }
  expect(currentSchemaVersion(raw)).toBe(45);
  return { path, raw, taskId, other, questions };
}

/** What the readers showed before migration 46 (the untyped rows joined with their questions). */
function cardsBefore(raw: DatabaseSync, taskId: string) {
  return (
    raw
      .prepare(
        `SELECT j.payload_json, j.created_at,
           (SELECT COUNT(*) FROM interactions i WHERE i.task_id = j.task_id
              AND json_extract(i.reply_json, '$.permissionChange') = j.id) AS allowed
         FROM orchestration_journal j
         WHERE j.task_id = ? AND j.kind = 'permission_changed' AND j.schema_version = 0 ORDER BY j.id`,
      )
      .all(taskId) as Array<{ payload_json: string; created_at: string; allowed: number }>
  ).map((row) => ({ ...JSON.parse(row.payload_json), at: row.created_at, allowed: row.allowed }));
}

const withoutId = <T extends { id: number }>({ id: _id, ...rest }: T) => rest;

describe("migration 46: permission changes", () => {
  it("remaps answered questions to the typed fact, removes the untyped rows, and the cards are unchanged", () => {
    const { path, raw, taskId, other, questions } = legacyAt45();
    const golden = cardsBefore(raw, taskId);
    expect(golden).toEqual([
      { from: "ask", to: "workspace", at: "2026-01-01T00:00:00.000Z", allowed: 1 },
      { from: "workspace", to: "full", at: "2026-01-02T00:00:00.000Z", allowed: 2 },
    ]);
    const goldenOther = cardsBefore(raw, other);
    expect(applyMigrations(raw).applied).toContain(46);
    const remaining = raw
      .prepare(
        "SELECT COUNT(*) AS n FROM orchestration_journal WHERE kind = 'permission_changed' AND schema_version = 0",
      )
      .get() as { n: number };
    expect(remaining.n).toBe(0);
    const typed = permissionRows(raw, taskId);
    expect(typed).toHaveLength(2);
    const references = questions.map(
      (id) =>
        (
          raw
            .prepare(
              "SELECT json_extract(reply_json, '$.permissionChange') AS change FROM interactions WHERE id = ?",
            )
            .get(id) as { change: number }
        ).change,
    );
    expect(references).toEqual([typed[0]!.id, typed[1]!.id, typed[1]!.id]);
    raw.close();

    const db = new Database(path, logger);
    try {
      const core = new OrchestrationStore(db);
      const cards = core.permissionChanges(taskId);
      expect(cards.map(withoutId)).toEqual(golden);
      expect(cards.map(({ id }) => id)).toEqual(typed.map(({ id }) => id));
      expect(core.boundedPermissionChanges(taskId).map(withoutId)).toEqual(golden);
      expect(withoutId(core.lastPermissionChange(taskId)!)).toEqual(golden.at(-1));
      expect(core.permissionChanges(other).map(withoutId)).toEqual(goldenOther);
      // A new change after the upgrade continues the task's history.
      db.raw.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(taskId);
      // (The fixture's run policy stayed at Ask.)
      core.changePermission(taskId, "workspace");
      expect(core.permissionChanges(taskId).map(({ from, to }) => [from, to])).toEqual([
        ["ask", "workspace"],
        ["workspace", "full"],
        ["ask", "workspace"],
      ]);
    } finally {
      db.close();
    }
  });

  it("an untyped row without its typed fact fails parity: rollback leaves schema 45 and the data identical", () => {
    const { raw, taskId } = legacyAt45();
    try {
      raw
        .prepare(
          "DELETE FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0 AND json_extract(payload_json, '$.to') = 'full'",
        )
        .run(taskId);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/permission parity/);
      expect(currentSchemaVersion(raw)).toBe(45);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("a typed fact whose levels differ from its untyped row fails parity", () => {
    const { raw, taskId } = legacyAt45();
    try {
      raw
        .prepare(
          "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.to', 'ask') WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0 AND json_extract(payload_json, '$.to') = 'full'",
        )
        .run(taskId);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/levels differ/);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("a question pointing at another task's change fails parity", () => {
    const { raw, other, questions } = legacyAt45();
    try {
      const foreign = raw
        .prepare(
          "SELECT id FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version = 0",
        )
        .get(other) as { id: number };
      raw
        .prepare(
          "UPDATE interactions SET reply_json = json_set(reply_json, '$.permissionChange', ?) WHERE id = ?",
        )
        .run(foreign.id, questions[0]!);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/no untyped row of its task/);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("an unreadable typed fact fails parity with the clear error: rollback, data identical", () => {
    const { raw, taskId } = legacyAt45();
    try {
      raw
        .prepare(
          // SQLite reads JSON5 (an unquoted key), so the row stays indexable; JSON.parse cannot read it.
          "UPDATE orchestration_journal SET payload_json = replace(payload_json, '\"from\"', 'from') WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0 AND json_extract(payload_json, '$.to') = 'full'",
        )
        .run(taskId);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(
        /Migration 46 permission parity check failed[\s\S]*unreadable typed fact/,
      );
      expect(currentSchemaVersion(raw)).toBe(45);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("the typed fact takes the untyped row's time when they differ", () => {
    const { raw, taskId } = legacyAt45();
    try {
      raw
        .prepare(
          "UPDATE orchestration_journal SET created_at = '2026-05-05T00:00:00.000Z' WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0 AND json_extract(payload_json, '$.to') = 'full'",
        )
        .run(taskId);
      const golden = cardsBefore(raw, taskId);
      applyMigrations(raw);
      const times = (
        raw
          .prepare(
            "SELECT created_at FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' ORDER BY id",
          )
          .all(taskId) as Array<{ created_at: string }>
      ).map(({ created_at }) => created_at);
      expect(times).toEqual(golden.map(({ at }) => at));
      expect(times).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]);
    } finally {
      raw.close();
    }
  });

  it("a second startup is a no-op", () => {
    const { raw } = legacyAt45();
    try {
      applyMigrations(raw);
      const before = dump(raw);
      expect(applyMigrations(raw).applied).toEqual([]);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });
});

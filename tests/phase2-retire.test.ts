import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { TaskFact } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrations,
  currentSchemaVersion,
  MIGRATIONS,
  migrationHooks,
} from "../apps/server/src/db/migrations.js";
import { buildSchema41, dump, type Phase2Fixtures } from "./fixtures/phase2/schema41.js";

const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * Retired persisted fields and transcript copies of journal facts. Only the migrations (which read
 * the old evidence once) and test-only fixtures may still name them.
 */
const RETIRED = [
  /state\.inbox\b/,
  /\.lastDecision\b/,
  /sessionRestarts\.supervisor\.leadTurn/,
  /payload\.leadDecisionId/,
  /payload\.answersMessageIds/,
  /payload\.planRevision/,
  /\$\.leadDecisionId/,
  /\$\.answersMessageIds/,
  /\$\.planRevision/,
  // A transcript message written with a decision link (the only key of these not also a field
  // of a projection or of the decision itself).
  /\bleadDecisionId\s*:/,
  // Optional-chain and bracket reads, and SQL reads of the copied keys.
  /payload\??\.\s*(leadDecisionId|answersMessageIds|planRevision)\b/,
  /\[\s*["'](leadDecisionId|answersMessageIds|planRevision)["']\s*\]/,
  /(json_extract|json_type|json_array_length)\s*\([^)]*['"]\$\.(leadDecisionId|answersMessageIds|planRevision)/,
  /->>?\s*['"]\$?\.?(leadDecisionId|answersMessageIds|planRevision)['"]/,
  // Task 9b: worker/helper history has one mechanism (each transition records its fact).
  /\bstateChangeFacts\b/,
  // Task 9b: permission changes have one owner (the typed fact); no untyped rows are read.
  /permission_changed'\s+AND\s+(\w+\.)?schema_version\s*=\s*0/,
  // Task 9b: plan revision history has one owner (plan_revised facts); the saved state keeps
  // only the current revision (`latestRevision`).
  /\b(state|value|current|saved|previous|before|after|workflowState)\??\.planRevisions\b/,
  /workflows\.get\([^)]*\)[!?]*\.planRevisions\b/,
  // Task 9b: decision content has one owner (the decision_accepted fact's body); the command
  // row keeps identity, approval and payload_hash.
  /orchestration_decisions\b[^\n]*\bpayload_json\b|\bpayload_json\b[^\n]*\borchestration_decisions\b/,
  /\bd\.payload_json\b/,
  /\$\.generation'/,
];

/** One sample each pattern must catch (a guard that matches nothing guards nothing). */
const SAMPLES = [
  "if (state.inbox.length)",
  "state.lastDecision = {",
  "state.sessionRestarts.supervisor.leadTurn",
  "payload.leadDecisionId === id",
  "payload.answersMessageIds.length",
  "payload.planRevision",
  "json_extract(m.payload_json, '$.leadDecisionId')",
  "'$.answersMessageIds'",
  "'$.planRevision'",
  "payload: { leadDecisionId: decision.id }",
  "message.payload?.planRevision",
  'payload["answersMessageIds"]',
  "json_array_length(m.payload_json, '$.answersMessageIds')",
  "m.payload_json ->> '$.planRevision'",
  "for (const { fact } of stateChangeFacts(before, state))",
  "WHERE j.task_id = ? AND j.kind = 'permission_changed' AND j.schema_version = 0",
  "const revisionCount = state.planRevisions.length;",
  "w.workflows.get(w.taskId)!.planRevisions",
  "SELECT payload_json FROM orchestration_decisions WHERE task_id = ?",
  "SELECT d.rowid AS rid, d.payload_json, d.approval",
  "AND json_extract(payload_json, '$.generation') = ?",
];

/** Transcript payload objects (`payload: { ... }`) that carry a copy of a decision fact. */
const COPIED = /\b(leadDecisionId|answersMessageIds|planRevision)\b/;
function payloadCopies(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/\bpayload\s*:\s*\{/g)) {
    let depth = 0;
    let end = match.index! + match[0].length - 1;
    for (; end < source.length; end++) {
      if (source[end] === "{") depth++;
      else if (source[end] === "}" && --depth === 0) break;
    }
    const body = source.slice(match.index!, end + 1);
    if (COPIED.test(body)) out.push(body.split("\n")[0]!.trim());
  }
  return out;
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

/** Test files and test-only fixtures replay old payloads on purpose; runtime code may not. */
const exempt = (path: string) =>
  path.endsWith("db/migrations.ts") ||
  /\.test\.tsx?$/.test(path) ||
  /\.fixture\.tsx?$/.test(path) ||
  path.includes("/tests/fixtures/");

describe("rg guard: retired fields stay retired", () => {
  it("each pattern catches its sample", () => {
    expect(SAMPLES).toHaveLength(RETIRED.length);
    RETIRED.forEach((pattern, index) => {
      expect(SAMPLES[index]).toMatch(pattern);
    });
    expect(payloadCopies("x({ payload: {\n a: 1,\n answersMessageIds: ids,\n } })")).toHaveLength(
      1,
    );
    expect(payloadCopies("x({ payload: { a: 1 } })")).toEqual([]);
  });

  it("no runtime code under apps/ or packages/ names a retired field", () => {
    const hits: string[] = [];
    for (const path of [...sources(join(root, "apps")), ...sources(join(root, "packages"))]) {
      if (exempt(path)) continue;
      const source = readFileSync(path, "utf8");
      for (const copy of payloadCopies(source)) hits.push(`${relative(root, path)}: ${copy}`);
      source.split("\n").forEach((line, index) => {
        for (const pattern of RETIRED)
          if (pattern.test(line)) hits.push(`${relative(root, path)}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });
});

const originalMigrations = [...MIGRATIONS];
const made: string[] = [];
afterEach(() => {
  delete migrationHooks.onRetired;
  MIGRATIONS.splice(0, MIGRATIONS.length, ...originalMigrations);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function built(): Phase2Fixtures {
  const fixtures = buildSchema41();
  made.push(fixtures.dir);
  return fixtures;
}

function migrateTo(raw: DatabaseSync, version: number) {
  const at = MIGRATIONS.findIndex((m) => m.version > version);
  const later = at < 0 ? [] : MIGRATIONS.splice(at);
  try {
    return applyMigrations(raw);
  } finally {
    MIGRATIONS.push(...later);
  }
}

function at44(): Phase2Fixtures & { raw: DatabaseSync } {
  const fixtures = built();
  const raw = new DatabaseSync(fixtures.path);
  raw.exec("PRAGMA foreign_keys = ON");
  migrateTo(raw, 44);
  expect(currentSchemaVersion(raw)).toBe(44);
  return { ...fixtures, raw };
}

const states = (raw: DatabaseSync) =>
  new Map(
    (
      raw.prepare("SELECT task_id, state_json FROM orchestration_workflows").all() as Array<{
        task_id: string;
        state_json: string;
      }>
    ).map((row) => [row.task_id, JSON.parse(row.state_json) as Record<string, unknown>]),
  );

const answeredFacts = (raw: DatabaseSync, taskId: string) =>
  (
    raw
      .prepare(
        "SELECT source_id, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'message_answered' AND schema_version > 0 ORDER BY id",
      )
      .all(taskId) as Array<{ source_id: string; payload_json: string }>
  ).map((row) => ({ source: row.source_id, fact: JSON.parse(row.payload_json) as TaskFact }));

describe("migration 45: retire state.inbox and state.lastDecision", () => {
  it("strips both fields after parity and keeps every other saved field", () => {
    const { raw, tasks } = at44();
    try {
      const before = states(raw);
      const inboxBefore = raw.prepare("SELECT * FROM task_inbox ORDER BY rowid").all();
      expect(before.get(tasks.mixed_inbox)!.inbox).toBeDefined();
      expect(before.get(tasks.partial)!.lastDecision).toBeDefined();
      expect(migrateTo(raw, 45).applied).toEqual([45]);
      const after = states(raw);
      for (const [taskId, state] of before) {
        const { inbox: _inbox, lastDecision: _last, ...rest } = state;
        expect(after.get(taskId)).toEqual(rest);
      }
      expect(raw.prepare("SELECT * FROM task_inbox ORDER BY rowid").all()).toEqual(inboxBefore);
    } finally {
      raw.close();
    }
  });

  it("moves the reply's answered-message links from its transcript payload into facts", () => {
    const { raw, tasks, ids } = at44();
    try {
      applyMigrations(raw);
      const answered = ids["mixed_inbox.answered"] ?? ids.answered;
      const reply = ids["mixed_inbox.reply"] ?? ids.reply;
      expect(answeredFacts(raw, tasks.mixed_inbox)).toEqual([
        {
          source: `${answered}:d_plan`,
          fact: {
            kind: "message_answered",
            v: 1,
            messageId: answered,
            answer: { kind: "plan", decisionId: "d_plan", revision: 1 },
            transcriptId: reply,
          },
        },
      ]);
      // A payload link to a decision with no answered messages writes nothing.
      expect(answeredFacts(raw, tasks.partial)).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("a missing inbox row fails parity: rollback leaves schema 44 and the data identical", () => {
    const { raw, tasks } = at44();
    try {
      raw
        .prepare("DELETE FROM task_inbox WHERE task_id = ? AND status = 'dropped'")
        .run(tasks.mixed_inbox);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/parity/i);
      expect(currentSchemaVersion(raw)).toBe(44);
      expect(dump(raw)).toEqual(before);
      // Still mismatched on the next startup: still refused, still untouched.
      expect(() => applyMigrations(raw)).toThrow(/parity/i);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("an untouched row whose status or answer differs from the saved copy fails parity", () => {
    const { raw, tasks } = at44();
    try {
      raw
        .prepare(
          "UPDATE task_inbox SET answer_json = json_set(answer_json, '$.decisionId', 'd_other') WHERE task_id = ? AND status = 'answered' AND json_extract(answer_json, '$.kind') = 'reply'",
        )
        .run(tasks.mixed_inbox);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/parity/i);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("a row the runtime advanced since the backfill passes parity", () => {
    const { raw, tasks } = at44();
    try {
      raw
        .prepare(
          'UPDATE task_inbox SET status = \'answered\', answer_json = \'{"kind":"reply","decisionId":"d_reply"}\', updated_journal_id = 1 WHERE task_id = ? AND status = \'queued\'',
        )
        .run(tasks.mixed_inbox);
      expect(migrateTo(raw, 45).applied).toEqual([45]);
    } finally {
      raw.close();
    }
  });

  it("a changed review binding fails parity: rollback leaves schema 44 and the data identical", () => {
    const { raw, tasks } = at44();
    try {
      raw
        .prepare(
          "UPDATE task_inbox SET review_result_id = 'res_other' WHERE task_id = ? AND review_result_id = 'res_old'",
        )
        .run(tasks.mixed_inbox);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/review binding/);
      expect(currentSchemaVersion(raw)).toBe(44);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("a lastDecision with no decision fact fails parity", () => {
    const { raw, tasks } = at44();
    try {
      raw
        .prepare(
          "DELETE FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_summary'",
        )
        .run(tasks.partial);
      const before = dump(raw);
      expect(() => applyMigrations(raw)).toThrow(/parity/i);
      expect(currentSchemaVersion(raw)).toBe(44);
      expect(dump(raw)).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("a workflow without a run row keeps its saved fields and is counted as kept", () => {
    const { raw, tasks } = at44();
    try {
      // The run row is what typed facts reference; a task without one cannot hold the evidence.
      raw.exec("PRAGMA foreign_keys = OFF");
      raw.prepare("DELETE FROM orchestration_runs WHERE task_id = ?").run(tasks.partial);
      const saved = states(raw).get(tasks.partial);
      let result: { answers: number; stripped: number; kept: number } | undefined;
      migrationHooks.onRetired = (value) => {
        result = value;
      };
      expect(migrateTo(raw, 45).applied).toEqual([45]);
      expect(states(raw).get(tasks.partial)).toEqual(saved);
      expect(saved!.lastDecision).toBeDefined();
      expect(result!.kept).toBe(1);
      expect(result!.answers).toBe(1);
      expect(result!.stripped).toBeGreaterThan(0);
    } finally {
      raw.close();
    }
  });

  it("a second startup is a no-op", () => {
    const { raw } = at44();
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

import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { MIGRATIONS, runMigrationUp } from "../apps/server/src/db/migrations.js";

it("migrates successful tasks to Done and preserves the recorded way they finished", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const migration of MIGRATIONS.filter(({ version }) => version < 40))
      runMigrationUp(db, migration);
    db.exec(`
      INSERT INTO projects (id, name, canonical_path, default_selection_json, created_at, updated_at)
        VALUES ('project', 'Project', '/tmp/project', '{}', 't', 't');
      INSERT INTO tasks (id, project_id, title, prompt, selection_json, status, created_at, updated_at)
        VALUES
          ('merge', 'project', 'Task', 'Task', '{}', 'merged', 't', 't'),
          ('keep', 'project', 'Task', 'Task', '{}', 'merged', 't', 't'),
          ('satisfied', 'project', 'Task', 'Task', '{}', 'completed_no_changes', 't', 't'),
          ('older', 'project', 'Task', 'Task', '{}', 'merged', 't', 't'),
          ('old-merge', 'project', 'Task', 'Task', '{}', 'merged', 't', 't'),
          ('old-keep', 'project', 'Task', 'Task', '{}', 'merged', 't', 't'),
          ('open', 'project', 'Task', 'Task', '{}', 'awaiting_review', 't', 't');
      INSERT INTO orchestration_runs (task_id, policy_json, phase, created_at, updated_at)
        SELECT id, '{}', CASE WHEN id = 'satisfied' THEN 'completed_no_changes' ELSE 'awaiting_review' END, 't', 't' FROM tasks;
      INSERT INTO events (timestamp, task_id, type, payload_json)
        VALUES
          ('t', 'merge', 'task.merged', '{"mergedSha":"abc","destinationBranch":"main"}'),
          ('t', 'keep', 'task.merged', '{"inPlace":true,"commitSha":null}');
      INSERT INTO audit_events (timestamp, actor, action, target, details_json)
        VALUES ('t', 'user', 'git.merge_completed', 'old-merge', '{"mergedSha":"def","destinationBranch":"main"}');
      INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at)
        VALUES ('old-keep', 1, 2, 'in_place_changes_kept', '{"committed":{"sha":"efg"}}', 't');
    `);
    for (const migration of MIGRATIONS.filter(({ version }) => version >= 40))
      runMigrationUp(db, migration);
    const expected = {
      merge: { kind: "merged", head: "abc", branch: "main" },
      keep: { kind: "kept", commit: null },
      satisfied: { kind: "already_satisfied" },
      older: null,
      "old-merge": { kind: "merged", head: "def", branch: "main" },
      "old-keep": { kind: "kept", commit: "efg" },
    };
    for (const [id, completion] of Object.entries(expected)) {
      const row = db.prepare("SELECT status, completion_json FROM tasks WHERE id = ?").get(id)!;
      expect(row.status).toBe("done");
      expect(row.completion_json ? JSON.parse(String(row.completion_json)) : null).toEqual(
        completion,
      );
      expect(
        db.prepare("SELECT phase FROM orchestration_runs WHERE task_id = ?").get(id)?.phase,
      ).toBe("done");
    }
    expect(db.prepare("SELECT status FROM tasks WHERE id = 'open'").get()?.status).toBe(
      "awaiting_review",
    );
    expect(
      db.prepare("SELECT phase FROM orchestration_runs WHERE task_id = 'open'").get()?.phase,
    ).toBe("awaiting_review");
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'task.merged'").get()?.count,
    ).toBe(2);
  } finally {
    db.close();
  }
});

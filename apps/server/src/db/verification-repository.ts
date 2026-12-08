import type { VerificationResult, VerificationRun } from "@kith/contracts";
import type { Database } from "./database.js";
import { newId } from "./repositories.js";
import { TaskJournal } from "./task-journal.js";

export interface VerificationRow {
  id: string;
  assignment_id: string | null;
  parent_task_id: string;
  subtask_id: string | null;
  command_ref: string;
  command_display: string;
  exit_code: number | null;
  result: string;
  started_at: string;
  ended_at: string;
  stdout_digest: string | null;
  stdout_excerpt: string;
  stderr_digest: string | null;
  stderr_excerpt: string;
  artifact_path: string | null;
}

export function mapVerification(row: VerificationRow): VerificationRun {
  return {
    id: row.id,
    parentTaskId: row.parent_task_id,
    subtaskId: row.subtask_id,
    assignmentId: row.assignment_id ?? null,
    commandRef: row.command_ref,
    commandDisplay: row.command_display,
    exitCode: row.exit_code,
    result: row.result as VerificationResult,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    stdoutDigest: row.stdout_digest,
    stdoutExcerpt: row.stdout_excerpt,
    stderrDigest: row.stderr_digest,
    stderrExcerpt: row.stderr_excerpt,
    artifactPath: row.artifact_path,
  };
}

/** Stores the output of verification (check) commands run for a task. */
export class VerificationRepository {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.raw;
  }

  recordVerification(input: {
    assignmentId?: string | null;
    parentTaskId: string;
    subtaskId: string | null;
    commandRef: string;
    commandDisplay: string;
    exitCode: number | null;
    result: VerificationResult;
    startedAt: string;
    endedAt: string;
    stdoutDigest: string | null;
    stdoutExcerpt: string;
    stderrDigest: string | null;
    stderrExcerpt: string;
    artifactPath: string | null;
  }): VerificationRun {
    const id = newId("ver");
    // The run and its `check_run` fact commit together (a task without a lead run has no facts).
    this.database.transaction(() => {
      this.insert(id, input);
      const run = this.db
        .prepare("SELECT generation, revision FROM orchestration_runs WHERE task_id = ?")
        .get(input.parentTaskId) as { generation: number; revision: number } | undefined;
      if (run)
        new TaskJournal(this.database).append(
          input.parentTaskId,
          run.generation,
          run.revision,
          { kind: "check_run", v: 1, runId: id, status: input.result },
          input.endedAt,
        );
    });
    return this.getVerification(id)!;
  }

  private insert(id: string, input: Parameters<VerificationRepository["recordVerification"]>[0]) {
    this.db
      .prepare(
        `INSERT INTO verification_runs (id, parent_task_id, subtask_id, command_ref, command_display,
          exit_code, result, started_at, ended_at, stdout_digest, stdout_excerpt, stderr_digest,
          stderr_excerpt, artifact_path, assignment_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.parentTaskId,
        input.subtaskId,
        input.commandRef,
        input.commandDisplay,
        input.exitCode,
        input.result,
        input.startedAt,
        input.endedAt,
        input.stdoutDigest,
        input.stdoutExcerpt,
        input.stderrDigest,
        input.stderrExcerpt,
        input.artifactPath,
        input.assignmentId ?? null,
      );
  }

  getVerification(id: string): VerificationRun | null {
    const row = this.db.prepare("SELECT * FROM verification_runs WHERE id = ?").get(id) as
      | VerificationRow
      | undefined;
    return row ? mapVerification(row) : null;
  }

  listVerification(parentTaskId: string, subtaskId?: string | null): VerificationRun[] {
    const rows = subtaskId
      ? (this.db
          .prepare(
            "SELECT * FROM verification_runs WHERE parent_task_id = ? AND subtask_id = ? ORDER BY started_at",
          )
          .all(parentTaskId, subtaskId) as unknown as VerificationRow[])
      : (this.db
          .prepare("SELECT * FROM verification_runs WHERE parent_task_id = ? ORDER BY started_at")
          .all(parentTaskId) as unknown as VerificationRow[]);
    return rows.map(mapVerification);
  }
}

import { describe, expect, it } from "vitest";
import { nextAttemptText, reworkKind } from "../apps/server/src/orchestration/rework.js";
import type { WorkerRecord } from "../apps/server/src/orchestration/workflow-store.js";

const worker = (patch: Record<string, unknown>) =>
  ({ input: { id: "w" }, ...patch }) as unknown as WorkerRecord;
const conflictedIntegration = {
  beforeSha: "b",
  sourceSha: "s",
  afterSha: null,
  state: "conflicted",
  verificationIds: [],
};

describe("rework", () => {
  it("decides where the next attempt starts", () => {
    const yes = () => true;
    const no = () => false;
    expect(reworkKind(undefined, "a")).toBe("fresh");
    expect(reworkKind(worker({ integration: conflictedIntegration }), "a", yes)).toBe(
      "resolve_conflict",
    );
    expect(reworkKind(worker({ startOver: true, sourceSha: "s" }), "a", yes)).toBe("start_over");
    expect(
      reworkKind(worker({ input: { id: "w", agentId: "a" }, worktreePath: "/w" }), "a", yes),
    ).toBe("continue");
    expect(
      reworkKind(
        worker({
          input: { id: "w", agentId: "a" },
          worktreePath: "/w",
          sourceSha: "s",
        }),
        "b",
        yes,
      ),
    ).toBe("on_kept_result");
    expect(
      reworkKind(
        worker({
          input: { id: "w", agentId: "a" },
          worktreePath: "/w",
          sourceSha: "s",
        }),
        "a",
        no,
      ),
    ).toBe("on_kept_result");
    expect(
      reworkKind(worker({ input: { id: "w", agentId: "a" }, worktreePath: "/w" }), "a", no),
    ).toBe("fresh");
  });

  it("tells the lead the truth about the next attempt", () => {
    expect(
      nextAttemptText(worker({ sourceSha: "s", report: { changedFiles: 3 } }), () => true),
    ).toContain("continues from this work (3 changed files, kept on its branch)");
    expect(
      nextAttemptText(worker({ sourceSha: "s", report: { changedFiles: null } }), () => true),
    ).toContain("changes not measured");
    // Keeping failed: the work is only in the folder; another agent would not get it.
    const unkept = nextAttemptText(
      worker({ worktreePath: "/w", sourceSha: null, report: { headSha: null, changedFiles: 2 } }),
      () => true,
    );
    expect(unkept).toContain(
      "Kith could not keep this attempt's work on its branch (2 changed files)",
    );
    expect(unkept).toContain("another agent would start from the task's code without it");
    expect(unkept).not.toContain("kept on its branch");
    expect(nextAttemptText(worker({}), () => false)).toBe(
      "This attempt left no changes: the next attempt starts from the task's code.",
    );
  });
});

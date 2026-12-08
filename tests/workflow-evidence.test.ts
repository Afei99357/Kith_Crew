import type { VerificationRun } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { coversPriorChecks } from "../apps/server/src/orchestration/workflow-integration.js";

const run = (
  id: string,
  commandRef: string,
  result: VerificationRun["result"],
): VerificationRun => ({
  id,
  parentTaskId: "task",
  subtaskId: null,
  assignmentId: "worker",
  commandRef,
  commandDisplay: `check ${commandRef}`,
  exitCode: result === "passed" ? 0 : 1,
  result,
  startedAt: "2026-11-12T00:00:00Z",
  endedAt: "2026-11-12T00:00:01Z",
  stdoutDigest: null,
  stdoutExcerpt: "",
  stderrDigest: null,
  stderrExcerpt: "",
  artifactPath: null,
});
describe("integration evidence recovery", () => {
  it("only clears a prior failure when the same commands actually pass again", () => {
    const history = [run("old", "alpha", "failed")];
    expect(coversPriorChecks(["old"], history, [run("new", "alpha", "passed")])).toBe(true);
    expect(coversPriorChecks(["old"], history, [run("other", "beta", "passed")])).toBe(false);
    expect(coversPriorChecks(["old"], history, [run("new", "alpha", "skipped")])).toBe(false);
    expect(
      coversPriorChecks(["old"], history, [
        { ...run("new", "alpha", "passed"), commandDisplay: "different command" },
      ]),
    ).toBe(false);
  });
  it("does not invent success for unavailable or incomplete evidence", () => {
    const history = [run("old", "alpha", "failed"), run("second", "beta", "passed")];
    const current = [run("new", "alpha", "passed")];
    expect(coversPriorChecks([], history, current)).toBe(false);
    expect(coversPriorChecks(["missing"], history, current)).toBe(false);
    expect(coversPriorChecks(["old", "second"], history, current)).toBe(false);
  });
});

/**
 * The one list of what waits on the user (phase 1, needs-you design): every item a screen shows,
 * with its answers, decided once by the server.
 */
import type { Interaction } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { buildNeeds, type NeedsInput } from "../apps/server/src/orchestration/needs.js";

const question = (
  id: string,
  at: string,
  attemptId: string,
  details: Record<string, unknown>,
  allowedResponses: string[],
  extra: Partial<Interaction> = {},
): Interaction =>
  ({
    id,
    taskId: "t",
    attemptId,
    nativeSessionId: null,
    nativeRequestId: id,
    kind: "permission",
    operation: "network",
    resource: null,
    displaySummary: `request ${id}`,
    details,
    allowedResponses,
    status: "pending",
    reply: null,
    createdAt: at,
    resolvedAt: null,
    ...extra,
  }) as Interaction;

const internet = (id: string, at: string, attemptId: string, host: string) =>
  question(id, at, attemptId, { sandboxQuestion: "site", host, internet: true }, [
    "task",
    "always",
    "deny",
    "always_deny",
  ]);

function input(
  over: Omit<Partial<NeedsInput>, "state"> & { state?: Record<string, unknown> } = {},
): NeedsInput {
  const { state, ...rest } = over;
  return {
    state: {
      plan: [
        { id: "A", title: "Env", status: "running", dependsOn: [], outcome: null },
        { id: "B", title: "Download", status: "running", dependsOn: [], outcome: null },
      ],
      workers: [
        { attemptId: "att-a", input: { id: "A-work", stepIds: ["A"] } },
        { attemptId: "att-b", input: { id: "B-work", stepIds: ["B"] } },
      ],
      helpers: [{ attemptId: "att-h" }],
      blocker: null,
      blockerAction: null,
      resumeWhenIdle: null,
      ...state,
    } as unknown as NeedsInput["state"],
    run: {
      taskId: "t",
      phase: "waiting_workers",
      generation: 1,
      revision: 1,
    } as unknown as NeedsInput["run"],
    taskStatus: "running",
    interactions: [],
    pendingPlan: null,
    workspaceAvailable: true,
    ...rest,
  };
}

describe("what waits on the user", () => {
  it("lists every waiting question, not only the first, with who asks", () => {
    const needs = buildNeeds(
      input({
        interactions: [
          internet("q1", "2026-11-22T20:34:03Z", "att-b", "huggingface.co"),
          internet("q2", "2026-11-22T20:34:06Z", "att-a", "files.pythonhosted.org"),
        ],
      }),
    );
    expect(needs.map((item) => [item.id, item.who, item.topic])).toEqual([
      ["q1", "Step 2's worker", "internet"],
      ["q2", "Step 1's worker", "internet"],
    ]);
    // One set of internet answers: no single-connection allow; the task-wide one last.
    expect(needs[0]!.actions.map((action) => action.label)).toEqual([
      "Always allow this site",
      "Deny",
      "Allow all sites for this task",
    ]);
    expect(needs[0]!.title).toBe("Allow this task to use the internet?");
    expect(needs[0]!.detail).toBe("The agent wants to reach huggingface.co");
  });

  it("shows a provider's question as a question with an answer box", () => {
    const [item] = buildNeeds(
      input({
        interactions: [
          question("q", "2026-11-22T20:00:00Z", "att-a", {}, ["answer", "reject"], {
            kind: "question",
            displaySummary: "Which CSV should I count?",
          }),
        ],
      }),
    );
    expect(item).toMatchObject({ kind: "question", detail: "Which CSV should I count?" });
    expect(item!.actions).toEqual([
      { id: "answer", label: "Answer", tone: "primary", needsText: true },
      { id: "reject", label: "Deny", tone: "danger" },
    ]);
  });

  it("lists a stop beside a question, oldest first", () => {
    const needs = buildNeeds(
      input({
        run: { taskId: "t", phase: "needs_attention", generation: 1, revision: 2 } as never,
        state: {
          blocker: "The sandbox blocked writing to ~/.cache/uv",
          blockerAction: {
            kind: "permission",
            stepId: "A",
            workerId: "A-work",
            access: [{ kind: "folder", value: "/home/u/.cache/uv" }],
          },
        },
        stopSince: "2026-11-22T20:33:00Z",
        interactions: [internet("q1", "2026-11-22T20:34:03Z", "att-b", "huggingface.co")],
      }),
    );
    expect(needs.map((item) => [item.kind, item.who])).toEqual([
      ["stop", "Step 1"],
      ["permission", "Step 2's worker"],
    ]);
    expect(needs[0]!.actions.map((action) => action.id)).toEqual([
      "allow_task",
      "allow_always",
      "continue_without",
    ]);
  });

  it("an answered stop waiting for running agents is not waiting on the user", () => {
    const needs = buildNeeds(
      input({
        run: { taskId: "t", phase: "needs_attention", generation: 1, revision: 2 } as never,
        state: {
          blocker: "Answered. This continues by itself when the task's running agents finish.",
          resumeWhenIdle: { action: { kind: "input", stepId: null, workerId: null } },
        },
      }),
    );
    expect(needs).toEqual([]);
  });

  it("a stop kept through a pause is still listed, and one with nothing to choose resumes", () => {
    const [item] = buildNeeds(
      input({
        run: { taskId: "t", phase: "paused", generation: 1, revision: 2 } as never,
        state: {
          blocker: "Needs a login",
          blockerAction: { kind: "credentials", stepId: null, workerId: null },
        },
      }),
    );
    expect(item).toMatchObject({ kind: "stop", who: "The lead" });
    expect(item!.actions).toEqual([{ id: "resume", label: "Resume", tone: "primary" }]);
  });

  it("changed files outside any step ask for the files with their answers", () => {
    const [item] = buildNeeds(
      input({
        run: { taskId: "t", phase: "needs_attention", generation: 1, revision: 2 } as never,
        state: {
          blocker: "Files changed",
          blockerAction: {
            kind: "workspace_changed",
            stepId: null,
            workerId: null,
            files: ["notes.txt"],
          },
        },
      }),
    );
    expect(item!.actions.filter((action) => action.needsFiles).map((a) => a.id)).toEqual([
      "untrack_files",
      "restore_files",
    ]);
  });

  it("a plan is approvable, or shows why not; a plan with no proposal is not listed", () => {
    const waiting = { taskId: "t", phase: "awaiting_approval", generation: 1, revision: 1 };
    expect(buildNeeds(input({ run: waiting as never }))).toEqual([]);
    const [ready] = buildNeeds(
      input({
        run: waiting as never,
        pendingPlan: { decisionId: "d1", at: "2026-11-22T20:00:00Z" },
      }),
    );
    expect(ready).toMatchObject({ id: "plan:d1", kind: "plan" });
    expect(ready!.actions[0]).toEqual({ id: "approve", label: "Approve plan", tone: "primary" });
    const [blocked] = buildNeeds(
      input({
        run: waiting as never,
        pendingPlan: { decisionId: "d1", at: "2026-11-22T20:00:00Z" },
        workspaceAvailable: false,
      }),
    );
    expect(blocked!.actions[0]!.unavailable).toBe("The task's workspace isn't available.");
  });

  it("review and merge conflicts are listed last", () => {
    const review = buildNeeds(
      input({
        taskStatus: "awaiting_review",
        interactions: [internet("q1", "2026-11-22T20:34:03Z", "att-h", "pypi.org")],
      }),
    );
    expect(review.map((item) => [item.kind, item.who])).toEqual([
      ["permission", "A helper"],
      ["review", "The task"],
    ]);
    const [conflict] = buildNeeds(input({ taskStatus: "merge_conflict" }));
    expect(conflict!.actions[0]!.label).toBe("Resolve conflicts");
  });

  it("a task in the project folder is reviewed and finished, not merged", () => {
    const [isolated] = buildNeeds(input({ taskStatus: "awaiting_review" }));
    expect(isolated!.detail).toBe("Review the result and merge it, or ask for changes");
    const [inFolder] = buildNeeds(
      input({
        taskStatus: "awaiting_review",
        state: { workspace: { kind: "project", path: "/p" } },
      }),
    );
    expect(inFolder!.detail).toBe(
      "Review the changes in your folder, then mark the task done or ask for changes",
    );
  });

  it("nothing is waiting while agents just work", () => {
    expect(buildNeeds(input())).toEqual([]);
  });
});

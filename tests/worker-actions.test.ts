import { readFileSync } from "node:fs";
import type { EventEnvelope } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import {
  mergeRuntimeActivity,
  shortPath,
  terminalTail,
  workerActions,
} from "../apps/web/src/workerActions.js";

// Real worker events recorded in a live run (OpenCode and Claude Code), paths scrubbed.
const events = JSON.parse(
  readFileSync(new URL("./fixtures/worker-events.json", import.meta.url), "utf8"),
) as EventEnvelope[];
const attemptOf = (agent: string) =>
  events.find((event) =>
    String((event.payload as { agentName?: string }).agentName).startsWith(agent),
  )!.attemptId;

describe("worker actions from real provider events", () => {
  it("OpenCode: pairs start and end, and shows commands, files and exit codes", () => {
    const actions = workerActions(events, attemptOf("OpenCode"));
    const run = actions.find((action) => action.kind === "run")!;
    expect(run.target).toContain("git status --short");
    expect(run).toMatchObject({ status: "ok", exitCode: 0 });
    expect(run.output).toBeTruthy();
    expect(actions).toContainEqual(expect.objectContaining({ kind: "edit", target: "units.py" }));
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "search", target: "**/units.py" }),
    );
    expect(actions.some((action) => action.status === "running")).toBe(false);
    expect(JSON.stringify(actions)).not.toContain("KITH_COMMAND");
  });

  it("Claude Code: takes details from the start event and hides agent plumbing", () => {
    const actions = workerActions(events, attemptOf("Claude Code"));
    expect(actions.find((action) => action.kind === "run")?.target).toContain("git status --short");
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "edit", target: "text_stats.py" }),
    );
    const shown = JSON.stringify(actions);
    expect(shown).not.toContain("ToolSearch");
    expect(shown).not.toContain("kith_command");
  });

  it("never lists one action twice (start and end are one entry)", () => {
    for (const agent of ["OpenCode", "Claude Code"]) {
      const actions = workerActions(events, attemptOf(agent));
      expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length);
    }
  });

  it("reads Codex commands, exit codes and file changes", () => {
    const codex = (type: string, item: Record<string, unknown>) =>
      ({
        id: 1,
        timestamp: "2026-11-12T00:00:00Z",
        type: "process.output",
        taskId: "t",
        attemptId: "a",
        projectId: null,
        payload: {
          role: "worker",
          event: { type, tool: "command", callId: "c1", payload: { item } },
        },
      }) as unknown as EventEnvelope;
    const actions = workerActions(
      [
        codex("tool.started", { type: "commandExecution", command: "pytest -q" }),
        codex("tool.completed", {
          type: "commandExecution",
          command: "pytest -q",
          exitCode: 1,
          aggregatedOutput: "1 failed",
        }),
      ],
      "a",
    );
    expect(actions).toEqual([
      expect.objectContaining({
        kind: "run",
        target: "pytest -q",
        status: "failed",
        exitCode: 1,
        output: "1 failed",
      }),
    ]);
  });

  it("shortens worktree paths to the file inside the worker's folder", () => {
    expect(shortPath("/data/worktrees/prj_1/tsk_2-workers/abc123/src/cli.py")).toBe("src/cli.py");
    expect(shortPath("/data/worktrees/prj_1/tsk_2/README.md")).toBe("README.md");
    expect(shortPath("notes.md")).toBe("notes.md");
  });
});

describe("stored and live session activity", () => {
  const envelope = (id: number, payload: Record<string, unknown>): EventEnvelope => ({
    id,
    timestamp: "2026-11-17T10:00:00Z",
    type: "process.output",
    taskId: "t",
    attemptId: "a",
    projectId: null,
    payload,
  });
  it("shares the journal's ids: no collision, no double, in order", () => {
    const stored = [
      envelope(5, { role: "worker", event: { type: "tool.started", n: "stored 5" } }),
      envelope(9, { role: "worker", event: { type: "tool.started", n: "stored 9" } }),
    ];
    const live = [
      // Live stream ids are another table's: 5 here is not journal entry 5.
      envelope(5, { role: "supervisor", kind: "permission_changed", workflowChanged: true }),
      envelope(70, {
        role: "worker",
        journalId: 9,
        event: { type: "tool.started", n: "stored 9" },
      }),
      envelope(71, {
        role: "worker",
        journalId: 12,
        event: { type: "tool.started", n: "live 12" },
      }),
      envelope(72, { role: "worker", journalId: 7, event: { type: "tool.started", n: "live 7" } }),
    ];
    const merged = mergeRuntimeActivity(stored, live);
    expect(merged.map((event) => event.id)).toEqual([5, 7, 9, 12]);
    expect(merged.map((event) => (event.payload.event as { n: string }).n)).toEqual([
      "stored 5",
      "live 7",
      "stored 9",
      "live 12",
    ]);
  });
});

describe("a running command's live output", () => {
  // Shaped like the Codex events of a training run in a live task.
  const envelope = (id: number, event: Record<string, unknown>): EventEnvelope =>
    ({
      id,
      timestamp: "2026-11-22T15:50:00.000Z",
      type: "process.output",
      taskId: "t",
      attemptId: "a",
      projectId: null,
      payload: { role: "worker", event },
    }) as unknown as EventEnvelope;
  const started = envelope(1, {
    type: "tool.started",
    tool: "command",
    callId: "exec-1",
    payload: { item: { type: "commandExecution", id: "exec-1", command: "python train.py" } },
  });
  const progress = (id: number, text: string) =>
    envelope(id, { type: "process.output", stream: "stdout", text, payload: { itemId: "exec-1" } });

  it("shows while the command runs, with progress bars redrawn in place", () => {
    const actions = workerActions(
      [
        started,
        progress(2, "Loading model\n"),
        progress(3, "\r 29%|██        | 58/200 [07:10<18:40]"),
        progress(4, "\r 30%|███       | 60/200 [07:25<18:24]"),
      ],
      "a",
    );
    const run = actions[0]!;
    expect(run.status).toBe("running");
    expect(terminalTail(run.output!)).toBe("Loading model\n 30%|███       | 60/200 [07:25<18:24]");
  });

  it("is replaced by the command's final output when it ends", () => {
    const ended = envelope(5, {
      type: "tool.completed",
      tool: "command",
      callId: "exec-1",
      payload: {
        item: {
          type: "commandExecution",
          id: "exec-1",
          command: "python train.py",
          exitCode: 0,
          status: "completed",
          aggregatedOutput: "Completed optimizer steps: 1",
        },
      },
    });
    const run = workerActions([started, progress(2, "\r 50%"), ended], "a")[0]!;
    expect(run).toMatchObject({ status: "ok", output: "Completed optimizer steps: 1" });
  });
});

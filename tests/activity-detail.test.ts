import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedRuntimeEvent } from "@kith/adapter-contract";
import type { EventEnvelope } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { ACP_RUNTIMES, AcpAdapter } from "../apps/server/src/adapters/acp/acp-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import {
  actionDetail,
  actionLabel,
  helperActivity,
  type WorkerAction,
  workerActions,
} from "../apps/web/src/workerActions.js";

const fixture = <T>(name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;

/** "Ran: ls" — the text a Watch line shows. */
const line = (action: WorkerAction) => {
  const detail = actionDetail(action);
  return `${actionLabel(action)}${detail ? `: ${detail}` : ""}`;
};

const envelope = (id: number, event: unknown): EventEnvelope =>
  ({
    id,
    timestamp: `2026-11-16T00:00:${String(id % 60).padStart(2, "0")}Z`,
    type: "process.output",
    taskId: "tsk_2",
    attemptId: "att_1",
    projectId: null,
    payload: { role: "helper", agentName: "Helper · Q1", event },
  }) as unknown as EventEnvelope;

/** Replay real OpenCode `session/update` notifications (recorded from `opencode acp`). */
function replayAcp(): EventEnvelope[] {
  const adapter = new AcpAdapter({
    config: loadConfig({ dataDir: join(tmpdir(), "kith-activity-unused"), port: 0 }),
    logger: createLogger({ toStdout: false, level: "error" }),
    spec: ACP_RUNTIMES.opencode,
  });
  const emitted: NormalizedRuntimeEvent[] = [];
  const internal = adapter as unknown as {
    context: { emit: (event: NormalizedRuntimeEvent) => void };
    handleNotification: (method: string, params: unknown) => void;
  };
  internal.context = { emit: (event) => emitted.push(event) };
  for (const update of fixture<unknown[]>("acp-opencode-session-updates.json"))
    internal.handleNotification("session/update", { sessionId: "s", update });
  return emitted.map((event, index) => envelope(index + 1, event));
}

describe("ACP (OpenCode) tool events carry their detail", () => {
  it("normalizes tool calls to name + input, with output and exit code on completion", () => {
    const events = replayAcp().map(
      (entry) => (entry.payload as { event: NormalizedRuntimeEvent }).event,
    );
    const started = events.find((event) => event.type === "tool.started")!;
    expect(started).toMatchObject({ tool: "command", payload: { name: "bash", kind: "execute" } });
    const completed = events.find((event) => event.type === "tool.completed")!;
    expect(completed).toMatchObject({
      payload: {
        name: "bash",
        input: { command: "ls" },
        status: "completed",
        isError: false,
        exitCode: 0,
        output: "calc.py\n",
      },
    });
  });

  it("passes on a running command's output so far, as OpenCode sends it mid-call", () => {
    const events = replayAcp().map(
      (entry) => (entry.payload as { event: NormalizedRuntimeEvent }).event,
    );
    const started = events.find((event) => event.type === "tool.started")!;
    const live = events.filter((event) => event.type === "process.output");
    expect(live).toContainEqual(
      expect.objectContaining({
        text: "calc.py\n",
        payload: { itemId: (started as { callId: string }).callId, replace: true },
      }),
    );
    // Only while it runs: the finished output comes with tool.completed.
    expect(events.indexOf(live[0]!)).toBeLessThan(
      events.findIndex((event) => event.type === "tool.completed"),
    );
  });

  it("Watch shows verb + detail for each tool, and what the agent said between them", () => {
    const activity = helperActivity(replayAcp());
    const shown = activity.map((item) =>
      item.kind === "action" ? line(item.action) : item.kind === "message" ? `"${item.text}"` : "…",
    );
    expect(shown).toEqual([
      '"I\'ll run all the independent operations in parallel first."',
      "Ran: ls",
      "Read: calc.py",
      "Searched files: return",
      "Fetched: example.com",
      '"Now editing calc.py:"',
      "Edited: calc.py",
      '"The `add()` function returns the sum of its two arguments (`a + b`)."',
    ]);
    expect(activity.every((item) => item.kind !== "action" || item.action.status === "ok")).toBe(
      true,
    );
  });

  it("marks a failed ACP tool", () => {
    const events = [
      envelope(1, {
        type: "tool.started",
        tool: "command",
        callId: "c1",
        payload: { name: "bash", title: "bash", kind: "execute", input: {} },
      }),
      envelope(2, {
        type: "tool.completed",
        tool: "command",
        callId: "c1",
        payload: {
          name: "bash",
          title: "pytest",
          kind: "execute",
          input: { command: "pytest -q" },
          status: "failed",
          isError: true,
          exitCode: 1,
        },
      }),
    ];
    expect(workerActions(events, null)).toEqual([
      expect.objectContaining({ kind: "run", target: "pytest -q", status: "failed", exitCode: 1 }),
    ]);
  });
});

describe("Codex events (recorded)", () => {
  const events = fixture<EventEnvelope[]>("codex-events.json");
  it("unwraps the login shell and reads what the command really did", () => {
    const shown = workerActions(events, null).map(line);
    expect(shown[0]).toMatch(/^Ran: pwd && rg --files -g 'README\*'/);
    expect(shown[0]!.length).toBeLessThanOrEqual(5 + 120);
    // Several reads in one command stay a command; the detail is the command itself.
    expect(shown[1]).toMatch(/^Ran: sed -n '1,240p' README.md/);
    expect(shown).toHaveLength(3);
  });
  it("shows the agent's own message", () => {
    const activity = helperActivity(events);
    expect(activity[0]).toMatchObject({ kind: "message" });
    expect((activity[0] as { text: string }).text).toContain("inspect the repository");
  });
  it("a single read is shown as Read: <path>", () => {
    const item = {
      type: "commandExecution",
      command: "/usr/bin/bash -lc \"sed -n '1,80p' texttools/cli.py\"",
      commandActions: [
        {
          type: "read",
          command: "sed -n '1,80p' texttools/cli.py",
          path: "/data/worktrees/prj_1/tsk_2/texttools/cli.py",
        },
      ],
    };
    const actions = workerActions(
      [
        envelope(1, { type: "tool.started", tool: "command", callId: "x", payload: { item } }),
        envelope(2, {
          type: "tool.completed",
          tool: "command",
          callId: "x",
          payload: { item: { ...item, exitCode: 0 } },
        }),
      ],
      null,
    );
    expect(actions.map(line)).toEqual(["Read: texttools/cli.py"]);
  });
});

describe("Claude Code events (recorded)", () => {
  const events = fixture<EventEnvelope[]>("worker-events.json");
  const claude = events.filter((event) =>
    String((event.payload as { agentName?: string }).agentName).startsWith("Claude Code"),
  );
  it("shows commands, edits and failures with their detail", () => {
    const actions = workerActions(claude, null);
    const shown = actions.map(line);
    expect(shown[0]).toMatch(/^Ran: pwd && git status --short/);
    expect(shown).toContain("Edited: text_stats.py");
    expect(actions[0]!.status).toBe("failed");
    expect(shown.some((text) => text === "Ran" || text === "Used")).toBe(false);
  });
  it("names web and other tools by what they did", () => {
    const tool = (callId: string, name: string, input: Record<string, unknown>) =>
      envelope(Number(callId.slice(1)), {
        type: "tool.started",
        tool: "tool",
        callId,
        payload: { name, input },
      });
    const actions = workerActions(
      [
        tool("c1", "WebSearch", { query: "pyproject scripts table" }),
        tool("c2", "WebFetch", {
          url: "https://packaging.python.org/en/latest/specs/",
          prompt: "x",
        }),
        tool("c3", "Glob", { pattern: "**/*.py" }),
        tool("c4", "LS", { path: "/data/worktrees/prj_1/tsk_2/src" }),
        tool("c5", "Task", { description: "Find the CLI entry point", prompt: "…" }),
      ],
      null,
    );
    expect(actions.map(line)).toEqual([
      'Searched the web: "pyproject scripts table"',
      "Fetched: packaging.python.org/en/latest/specs",
      "Searched files: **/*.py",
      "Listed: src",
      "Task: Find the CLI entry point",
    ]);
  });
});

describe("helper activity text", () => {
  it("collapses reasoning to one Thinking line and keeps a long command to one line", () => {
    const long = `python - <<'EOF'\n${"x".repeat(300)}\nEOF`;
    const activity = helperActivity([
      envelope(1, { type: "reasoning.delta", text: "Let" }),
      envelope(2, { type: "reasoning.delta", text: " me" }),
      envelope(3, {
        type: "tool.started",
        tool: "command",
        callId: "c1",
        payload: { name: "Bash", input: { command: long } },
      }),
    ]);
    expect(activity.map((item) => item.kind)).toEqual(["thinking", "action"]);
    const action = (activity[1] as { action: WorkerAction }).action;
    expect(actionDetail(action)).toBe("python - <<'EOF' …");
    expect(action.target).toBe(long);
  });
});

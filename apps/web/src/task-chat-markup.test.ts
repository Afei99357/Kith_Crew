import { EnginePolicySchema, type Task } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatMessage, SummaryLead, TaskContext } from "./api.js";
import type { AppData } from "./types.js";

/**
 * The task Chat's markup (bubbles, transcript and composer), pinned so moving its pieces into
 * shared components changes nothing a task shows.
 *
 * TaskWorkspace reads its messages in effects, which a server render does not run, so the page's
 * first two pieces of state (the task context, then the Chat messages) are seeded here: the
 * first two `useState` calls of the render get these values.
 */
const seeds: unknown[] = [];
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const state = actual.useState(initial);
      return seeds.length > 0 ? [seeds.shift(), state[1]] : state;
    },
  };
});

const { TaskWorkspace } = await import("./pages/TaskWorkspace.js");

const at = (second: number) =>
  new Date(Date.parse("2026-11-17T09:00:00.000Z") + second * 1000).toISOString();

const task = {
  id: "task",
  projectId: "project",
  title: "Add a todo list",
  status: "running",
  revision: 1,
  baseRef: "main",
  selection: { runtime: "claude", model: "sonnet" },
  archivedAt: null,
  createdAt: at(0),
  updatedAt: at(0),
} as unknown as Task;

function message(
  seq: number,
  fields: Partial<ChatMessage> & Pick<ChatMessage, "role" | "kind" | "text">,
): ChatMessage {
  return {
    seq,
    id: `m${seq}`,
    taskId: "task",
    sessionId: null,
    attemptId: null,
    agentId: null,
    agentName: null,
    reasoning: "",
    payload: {},
    status: "completed",
    dedupeKey: null,
    createdAt: at(seq * 60),
    deliveredAt: null,
    ...fields,
  } as ChatMessage;
}

const messages: ChatMessage[] = [
  message(1, { role: "user", kind: "message", text: "Add a todo list with a CLI." }),
  message(2, {
    role: "assistant",
    kind: "message",
    agentName: "Claude",
    text: "I will add storage first, then the CLI.",
  }),
  message(3, {
    role: "user",
    kind: "message",
    text: "Use JSON for storage.",
    status: "queued",
    inbox: {
      id: "m3",
      status: "reading",
      seq: 1,
      claimAttemptId: null,
    } as unknown as ChatMessage["inbox"],
  }),
  message(4, {
    role: "user",
    kind: "message",
    text: "And sort by date.",
    status: "queued",
    inbox: {
      id: "m4",
      status: "queued",
      seq: 2,
      claimAttemptId: null,
      queue: { position: 1, total: 1 },
    } as unknown as ChatMessage["inbox"],
  }),
  message(5, {
    role: "assistant",
    kind: "message",
    agentName: "Claude",
    text: "Storage is in place.",
    reasoning: "The tests need a temp directory.",
  }),
  message(6, {
    role: "system",
    kind: "plan",
    text: "Plan approved.",
    payload: { steps: 2 },
  }),
  message(7, {
    role: "assistant",
    kind: "message",
    agentName: "Claude",
    text: "Writing the CLI",
    reasoning: "Parsing arguments.",
    status: "streaming",
  }),
];

const lead = {
  run: {
    taskId: "task",
    policy: EnginePolicySchema.parse({ leadAgentId: "lead" }),
    phase: "working",
    revision: 1,
    generation: 1,
  },
  assignments: [],
  permissionChanges: [],
  turnLevels: [],
  active: true,
  moving: true,
  workflow: null,
  lastDecision: null,
  pendingDecision: null,
  lastPermissionChange: null,
} as unknown as SummaryLead;

function context(withLead: boolean | "idle"): TaskContext {
  return {
    lead: withLead === "idle" ? { ...lead, active: false } : withLead ? lead : null,
    worktreeAvailable: true,
    worktreeAvailability: "exists",
    task,
    project: {
      id: "project",
      name: "Todo",
      baseRef: "main",
      verificationCommands: [],
    },
    worktree: null,
    agents: [],
    openInteractions: [],
    latest: { attempt: null, verification: null, session: null },
    counts: {
      decisions: 0,
      planRevisions: 0,
      droppedSteps: 0,
      helpers: 0,
      helperAnswers: 0,
      helperAnswered: 0,
      verification: 0,
      verificationPassed: 0,
      verificationFailed: 0,
    },
  } as unknown as TaskContext;
}

const data = {
  projects: [],
  tasks: [task],
  inventory: null,
  pending: [],
  needs: {},
  held: {},
  workflows: [],
  eventsByTask: new Map(),
  streamGaps: 0,
  recent: [],
  connected: true,
  refresh: () => {},
} as unknown as AppData;

/** The Chat pane: the `section.conversation-pane` element, as the page renders it. */
function chatPane(withLead: boolean | "idle"): string {
  seeds.push(context(withLead), messages);
  const html = renderToStaticMarkup(
    createElement(TaskWorkspace, {
      data,
      navigate: () => {},
      taskId: "task",
      onOpenInteraction: () => {},
      onDuplicate: () => {},
    }),
  );
  expect(seeds).toEqual([]);
  const start = html.indexOf('<section class="conversation-pane');
  expect(start).toBeGreaterThanOrEqual(0);
  let depth = 0;
  const tag = /<section\b|<\/section>/g;
  tag.lastIndex = start;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    depth += match[0] === "</section>" ? -1 : 1;
    // React's useId values follow the component tree, not what the page shows: one name for all.
    if (depth === 0)
      return html
        .slice(start, match.index + match[0].length)
        .replace(/_R_[A-Za-z0-9]+_/g, "_R_id_");
  }
  throw new Error("The Chat pane is not closed");
}

describe("the task Chat's markup", () => {
  const originals = {
    time: Date.prototype.toLocaleTimeString,
    full: Date.prototype.toLocaleString,
  };
  beforeAll(() => {
    // Times read the same on every machine.
    Date.prototype.toLocaleTimeString = function () {
      return `${this.getUTCHours()}:${String(this.getUTCMinutes()).padStart(2, "0")}`;
    };
    Date.prototype.toLocaleString = function () {
      return this.toISOString();
    };
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
  });
  afterAll(() => {
    Date.prototype.toLocaleTimeString = originals.time;
    Date.prototype.toLocaleString = originals.full;
    vi.unstubAllGlobals();
  });

  it("renders bubbles, the transcript and the composer for a task with a lead", () => {
    expect(chatPane(true)).toMatchSnapshot();
  });

  it("renders the composer ready to send when the lead is between turns", () => {
    expect(chatPane("idle")).toMatchSnapshot();
  });

  it("renders them for a task without a lead", () => {
    expect(chatPane(false)).toMatchSnapshot();
  });
});

/**
 * Two-way chat end to end with a fake Discord connection: Kith posts what needs you into a
 * thread per task, and only allowed people's clicks and replies act, once.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import type {
  ChatConnector,
  ChatHandlers,
  ChatPost,
  ChatUser,
} from "../apps/server/src/services/chat/connector.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";
import { commitOwnWork } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

const ME: ChatUser = { id: "U1", name: "sam" };
const STRANGER: ChatUser = { id: "U9", name: "someone" };
const CHANNEL = "C1";

/** Records everything Kith posts; lets the test click and reply like a person. */
class FakeChat implements ChatConnector {
  readonly platform = "discord" as const;
  handlers!: ChatHandlers;
  messages = new Map<string, ChatPost & { thread: string }>();
  threads: string[] = [];
  /** Each thread's channel line, as last set. */
  titles = new Map<string, string>();
  notices: string[] = [];
  private next = 0;
  async start(handlers: ChatHandlers) {
    this.handlers = handlers;
    handlers.onStatus("connected");
  }
  async stop() {}
  async createThread(_channel: string, title: string) {
    this.threads.push(title);
    this.titles.set(`T${this.threads.length}`, title);
    return `T${this.threads.length}`;
  }
  async setThreadTitle(thread: string, title: string) {
    this.titles.set(thread, title);
  }
  async lookupUsers(_channel: string, names: string[]) {
    return Object.fromEntries(
      names.filter((name) => name === ME.name).map((name) => [name, ME.id]),
    );
  }
  async post(thread: string, post: ChatPost) {
    const ref = `${thread}/M${++this.next}`;
    this.messages.set(ref, { ...post, thread });
    return ref;
  }
  async update(ref: string, post: ChatPost) {
    this.messages.set(ref, { ...post, thread: this.messages.get(ref)!.thread });
  }
  async notice(_thread: string, user: ChatUser, text: string) {
    this.notices.push(`${user.id}: ${text}`);
  }
  find(button: string) {
    return [...this.messages.entries()].find(([, post]) =>
      post.buttons.some((entry) => entry.label === button),
    );
  }
  click(user: ChatUser, button: string) {
    const [ref, post] = this.find(button)!;
    const id = post.buttons.find((entry) => entry.label === button)!.id;
    this.handlers.onClick({ user, actionId: id, messageRef: ref, channelId: CHANNEL });
    return ref;
  }
  reply(user: ChatUser, thread: string, text: string) {
    this.handlers.onReply({ user, threadRef: thread, text, channelId: CHANNEL });
  }
  texts() {
    return [...this.messages.values()].map((post) => post.text);
  }
}

/** Plans one step; the implementation asks permission once, then writes a file. */
class Lead extends FakeAdapter {
  input!: SessionStartInput;
  static askPermission = false;
  /** The permission request's kind of question and answers; the answer it got. */
  static request: { details: Record<string, unknown>; allowed: string[] } = {
    details: {},
    allowed: ["once", "always", "reject"],
  };
  static answer: string | null = null;
  /** Questions the first plan asks the user (none when null). */
  static questions: unknown[] | null = null;
  override async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.input = input;
    return super.createSession(input, context);
  }
  override async startTurn(input: TurnInput, context: RuntimeAdapterContext) {
    const done = (text: string) => {
      context.emit({ type: "message.completed", text, itemId: "reply" });
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
    };
    const text = input.text;
    if (!this.input.readOnly) {
      if (Lead.askPermission) {
        Lead.askPermission = false;
        const answer = await context.requestInteraction({
          nativeRequestId: "req-1",
          nativeSessionId: null,
          kind: "permission",
          operation: "command",
          resource: "pytest -q",
          displaySummary: "Run command: pytest -q",
          details: Lead.request.details,
          allowedResponses: Lead.request.allowed,
        });
        Lead.answer = answer.response;
      }
      writeFileSync(join(this.input.cwd, "done.txt"), "done\n");
      commitOwnWork(this.input.cwd, this.input.developerInstructions);
      const reply = await submitWorkflowCommand(text, {
        outcome: "done",
        summary: "Wrote done.txt",
      });
      return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
    }
    const stage = text.match(/CURRENT STAGE: (.+)\./)?.[1];
    const id = `d-${Math.random().toString(36).slice(2)}`;
    const revising = stage === "revising the plan";
    const decision =
      stage === "planning" || revising
        ? {
            id,
            action: revising ? "update_plan" : "propose_work",
            reason: "Plan.",
            ...(revising ? { message: "I revised the plan." } : {}),
            plan: [
              {
                id: "do",
                title: revising ? "Write done.txt carefully" : "Write done.txt",
                dependsOn: [],
                status: "pending",
                outcome: null,
              },
            ],
            ...(!revising && Lead.questions ? { questions: Lead.questions } : {}),
          }
        : stage === "checking a finished step"
          ? { id, action: "assess_step", reason: "Good.", verdict: "accept" }
          : {
              id,
              action: "propose_complete",
              reason: "Done.",
              criteria: [{ criterion: "objective", outcome: "met", evidence: [], reason: "ok" }],
            };
    const reply = await submitWorkflowCommand(text, decision);
    done(reply.ok ? "Answered." : JSON.stringify(reply.error));
  }
}

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  Lead.askPermission = false;
  Lead.questions = null;
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-chat-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  const fake = new FakeChat();
  const app = await createApp(
    {
      dataDir: join(dir, "data"),
      projectsRoot: join(dir, "projects"),
      port: 0,
      defaultMemoryReserveMb: 0,
    },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new Lead(),
      chatConnector: () => fake,
    },
  );
  apps.push(app);
  await app.startup;
  app.settings.updateProviders({ enabled: ["opencode"] });
  const base = `http://127.0.0.1:${app.config.port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const connected = await call("PUT", "/api/chat/discord", {
    enabled: true,
    botToken: "fake-discord-bot-token",
    channelId: CHANNEL,
    // Listed by username, as people know themselves; user IDs work too.
    allowedUserIds: [`@${ME.name.toUpperCase()}`],
  });
  expect(connected.body).toMatchObject({ enabled: true, status: "connected", configured: true });
  expect(JSON.stringify(connected.body)).not.toContain("fake-discord-bot-token");
  const project = (
    await call("POST", "/api/projects", {
      mode: "create",
      name: "Chat",
      parentDir: join(dir, "projects"),
      slug: "chat",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).body.project;
  const lead = (await call("GET", `/api/projects/${project.id}/agents`)).body[0];
  const until = async (check: () => boolean, label: string) => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > 15000) throw new Error(`Timed out: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const task = (
    await call("POST", "/api/lead/tasks", {
      task: { projectId: project.id, title: "KIT-20: Write done.txt", prompt: "alpha" },
      policy: { leadAgentId: lead.id, continueAutomatically: false },
    })
  ).body;
  await call("POST", `/api/lead/tasks/${task.id}/start`, {});
  return { app, fake, task, until, call };
}

describe("chat connections (Discord, faked)", () => {
  it("plan approval: refuses strangers, approves once for you, and revises from a reply", async () => {
    const { app, fake, task, until } = await setup();
    await until(() => Boolean(fake.find("Approve plan")), "plan posted");
    expect(fake.threads).toHaveLength(1);
    expect(fake.texts().join()).toContain("1. Write done.txt");
    // Listed by username, looked up to an ID: the post mentions you and names the action.
    const [, planPost] = fake.find("Approve plan")!;
    expect(planPost.mentions).toEqual([ME.id]);
    expect(planPost.text.startsWith("**Needs you: approve the plan**")).toBe(true);
    // The channel line says the task needs you, and what for.
    await until(
      () => fake.titles.get("T1") === "🟡 **Needs you: approve the plan** · KIT-20: Write done.txt",
      "status line",
    );

    // Someone not on the list: refused, nothing changes.
    fake.click(STRANGER, "Approve plan");
    await until(() => fake.notices.length === 1, "stranger refused");
    expect(app.coordinator.core.get(task.id)!.phase).toBe("awaiting_approval");

    // A reply asks for changes: the lead revises and a new plan is posted. Sent at once,
    // while the lead may still be finishing its turn: Kith waits for it to settle.
    fake.reply(ME, "T1", "Be careful with the file.");
    await until(
      () => fake.texts().some((text) => text.includes("Write done.txt carefully")),
      "revised plan",
    );

    const ref = fake.click(ME, "Approve plan");
    await until(
      () => fake.messages.get(ref)!.text.includes("Plan approved by sam in Discord"),
      "approved",
    );
    expect(fake.messages.get(ref)!.buttons).toEqual([]);
    await until(() => app.repos.getTask(task.id)!.status === "awaiting_review", "work done");
  });

  it("a stop that needs access offers the stop panel's answers, and a click answers it", async () => {
    const { app, fake, task, until } = await setup();
    await until(() => Boolean(fake.find("Approve plan")), "plan posted");
    await until(() => !app.coordinator.isActive(task.id), "lead settled");
    app.coordinator.block(task.id, "Needs your help: the sandbox blocked /tmp/.X11-unix", {
      kind: "permission",
      access: [{ kind: "folder", value: "/tmp/.X11-unix" }],
    } as never);
    await until(() => Boolean(fake.find("Continue without it")), "stop posted");
    const [, post] = fake.find("Continue without it")!;
    expect(post.buttons.map((button) => button.label)).toEqual([
      "Allow for this task",
      "Always for this project",
      "Continue without it",
    ]);
    expect(post.text).toContain("/tmp/.X11-unix");
    const ref = fake.click(ME, "Continue without it");
    await until(
      () => fake.messages.get(ref)!.text.includes("Continuing without it by sam in Discord"),
      "answered",
    );
  });

  it("a sandbox question offers all its answers, and the clicked one is the answer", async () => {
    const { fake, until } = await setup();
    Lead.askPermission = true;
    Lead.request = {
      details: { sandboxQuestion: "site", host: "github.com", port: 443 },
      allowed: ["once", "task", "always", "deny", "always_deny"],
    };
    try {
      await until(() => Boolean(fake.find("Approve plan")), "plan posted");
      fake.click(ME, "Approve plan");
      await until(() => Boolean(fake.find("Always deny")), "permission posted");
      expect(fake.find("Always deny")![1].buttons.map((button) => button.label)).toEqual([
        "Allow once",
        "For this task",
        "Always for this project",
        "Deny",
        "Always deny",
      ]);
      const ref = fake.click(ME, "For this task");
      await until(
        () => fake.messages.get(ref)!.text.includes("Allowed for this task by sam"),
        "answered",
      );
      expect(Lead.answer).toBe("task");
    } finally {
      Lead.request = { details: {}, allowed: ["once", "always", "reject"] };
    }
  });

  it("permission, then merge from chat; old buttons say already handled", async () => {
    const { app, fake, task, until } = await setup();
    Lead.askPermission = true;
    await until(() => Boolean(fake.find("Approve plan")), "plan posted");
    fake.click(ME, "Approve plan");
    await until(() => Boolean(fake.find("Allow once")), "permission posted");
    expect(fake.texts().join()).toContain("asks permission: Run command: pytest -q");
    // The same choices as the Kith screen for an agent's own request.
    expect(fake.find("Allow once")![1].buttons.map((button) => button.label)).toEqual([
      "Allow once",
      "Allow for this task",
      "Deny",
    ]);
    const allow = fake.click(ME, "Allow once");
    await until(() => fake.messages.get(allow)!.text.includes("Allowed once by sam"), "allowed");
    expect(Lead.answer).toBe("once");

    await until(() => Boolean(fake.find("Merge")), "review posted");
    await until(
      () =>
        app.coordinator.core.get(task.id)?.phase === "awaiting_review" &&
        !app.coordinator.isActive(task.id),
      "settled",
    );
    const merge = fake.click(ME, "Merge");
    await until(() => app.repos.getTask(task.id)!.status === "done", "merged from chat");
    await until(
      () => fake.titles.get("T1") === "✅ Done · KIT-20: Write done.txt",
      "status line after merge",
    );
    await until(
      () => fake.messages.get(merge)!.text.includes("Merged by sam in Discord"),
      "updated",
    );
    // Every action is in Kith's history as done from chat, by whom.
    const actions = app.repos
      .listAudit()
      .filter((entry) => entry.target === task.id && entry.action.startsWith("chat."))
      .map((entry) => `${entry.action} by ${entry.details?.user}`);
    expect(actions.sort()).toEqual([
      "chat.allow by sam",
      "chat.approve by sam",
      "chat.merge by sam",
    ]);

    // Pressing an old button again does nothing and says so.
    const reviewRef = merge;
    fake.handlers.onClick({
      user: ME,
      actionId: `merge:${task.id}`,
      messageRef: reviewRef,
      channelId: CHANNEL,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(app.repos.getTask(task.id)!.status).toBe("done");
  });

  it("lead questions: posted once each, listed on the plan, and a reply answers the oldest", async () => {
    Lead.questions = [
      {
        id: "q1",
        text: "Which format?",
        options: [{ label: "JSON", detail: "Plain text." }, { label: "SQLite" }],
        suggested: 0,
        waits: "plan",
      },
      {
        id: "q2",
        text: "Which colour?",
        options: [{ label: "Red" }, { label: "Blue" }],
        suggested: null,
        waits: ["do"],
      },
    ];
    const { app, fake, task, until, call } = await setup();
    await until(() => Boolean(fake.find("Approve plan")), "plan posted");
    const [, planPost] = fake.find("Approve plan")!;
    expect(planPost.text).toContain(
      "Open questions:\n• Which format?\n• Which colour?\nApproving takes the suggested answers.",
    );
    const asked = (text: string) =>
      [...fake.messages.entries()].filter(([, post]) =>
        post.text.startsWith(
          `**Needs you: answer the lead's question**\n❓ The lead asks: ${text}`,
        ),
      );
    await until(() => asked("Which colour?").length === 1, "questions posted");
    const [formatRef, format] = asked("Which format?")[0]!;
    expect(format.text).toContain(
      [
        "1. JSON (suggested) — Plain text.",
        "2. SQLite",
        "Waits: the whole plan",
        "Reply in this thread to answer; a reply answers the oldest open question.",
      ].join("\n"),
    );
    expect(asked("Which colour?")[0]![1].text).toContain("1. Red\n2. Blue\nWaits: step 1 only");
    await until(
      () => fake.titles.get("T1") === "🟡 **Needs you: approve the plan** · KIT-20: Write done.txt",
      "status line",
    );

    // Turning the connection on again catches up without posting the questions twice.
    await call("PUT", "/api/chat/discord", { enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(asked("Which format?")).toHaveLength(1);
    expect(asked("Which colour?")).toHaveLength(1);

    // A reply answers the oldest open question (and asks the lead to revise the plan).
    await until(() => !app.coordinator.isActive(task.id), "lead settled");
    fake.reply(ME, "T1", "SQLite please");
    await until(
      () => fake.messages.get(formatRef)!.text === "✓ Answered: SQLite please",
      "question closed",
    );
    const q1 = app.coordinator.workflows.get(task.id)!.questions!.find((q) => q.ref === "q1")!;
    expect(q1.answer).toMatchObject({ option: null, text: "SQLite please" });
    expect(asked("Which colour?")).toHaveLength(1);
  });
});

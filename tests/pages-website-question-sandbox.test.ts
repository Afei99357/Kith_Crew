// A page's website question in Kith's real sandbox (bubblewrap + srt), with no model: a fake agent
// runs `curl` through the page session's sandbox, the command gives up and the session ends before
// the user answers. The question must outlive both; the answer is kept and its note starts the
// next turn. Linux only; skipped when the sandbox cannot start here.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentProcess,
  AgentRuntimeAdapter,
  NativeSession,
  RuntimeAdapterContext,
  SessionStartInput,
  TurnInput,
} from "@kith/adapter-contract";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { PageRepository } from "../apps/server/src/db/page-repository.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { PageService } from "../apps/server/src/pages/page-service.js";
import { PageSessionService } from "../apps/server/src/pages/page-session.js";
import { sandboxAvailable } from "../apps/server/src/sandbox/sandbox-manager.js";
import { SkillsService } from "../apps/server/src/services/skills-service.js";
import { until } from "./fixtures/wait.js";

const available = process.platform === "linux" && (await sandboxAvailable()).ok;
const logger = createLogger({ toStdout: false, level: "error" });
const cleanup: string[] = [];
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

/** What each turn's command printed, and its exit code. */
interface Ran {
  stdout: string;
  stderr: string;
  code: number | null;
}

/**
 * A fake agent: each turn runs one shell command in the session's sandbox (reported as a tool
 * call, as real adapters do), then ends, `afterExitMs` after the command (the agent writing).
 */
class ShellAdapter implements AgentRuntimeAdapter {
  readonly runtime = "codex" as const;
  private start: SessionStartInput | null = null;
  private process: AgentProcess | null = null;
  constructor(
    private readonly command: () => string,
    private readonly ran: Ran[],
    private readonly afterExitMs = 0,
  ) {}

  async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.start = input;
    const session: NativeSession = { nativeSessionId: "s", nativeThreadId: null, cwd: input.cwd };
    context.emit({ type: "session.created", nativeSessionId: "s", nativeThreadId: null });
    return session;
  }

  async startTurn(_input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    const start = this.start!;
    const child = start.sandbox!.spawn("sh", ["-c", this.command()], {
      cwd: start.cwd,
      env: process.env,
    });
    this.process = child;
    context.emit({ type: "tool.started", tool: "command", callId: `c${this.ran.length}` });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.once("exit", (code) => {
      context.emit({ type: "tool.completed", tool: "command", callId: `c${this.ran.length}` });
      this.ran.push({ stdout, stderr, code });
      context.emit({ type: "message.delta", text: "Waiting for the user's answer.", itemId: null });
      setTimeout(
        () => context.emit({ type: "turn.completed", nativeTurnId: null, status: "completed" }),
        this.afterExitMs,
      );
    });
  }

  async interrupt(context?: RuntimeAdapterContext): Promise<void> {
    this.process?.kill("SIGTERM");
    context?.emit({ type: "turn.completed", nativeTurnId: null, status: "interrupted" });
  }

  async resume(session: NativeSession) {
    return { resumed: true, session, messages: [] };
  }

  async dispose(): Promise<void> {
    // The session's process ends, as a real CLI's does after its turn.
    this.process?.kill("SIGKILL");
  }
}

/** Kith's page service and sessions on a temporary data folder, with the shell agent. */
const GIVE_UP =
  "curl -sS -m 3 -o /dev/null -w 'HTTP %{http_code}\\n' https://example.com/; echo exit=$?";

function setup(afterExitMs = 0, command = GIVE_UP) {
  const dir = mkdtempSync(path.join(tmpdir(), "kith-page-webq-"));
  cleanup.push(dir);
  // Stands in for the user's Codex folder (never the user's own login).
  const realHome = mkdtempSync(path.join(homedir(), ".kith-page-webq-real-"));
  cleanup.push(realHome);
  const realRoot = path.join(realHome, ".codex");
  mkdirSync(realRoot);
  writeFileSync(path.join(realRoot, "auth.json"), '{"fake":"login"}');
  const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
  const db = new Database(path.join(dir, "kith.db"), logger);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const skills = new SkillsService(config, new SkillRepository(db), repos, events);
  const repository = new PageRepository(db);
  const service = new PageService({ config, pages: repository, repos, events, skills });
  const ran: Ran[] = [];
  // The fetch gives up after 3 s, as a shell tool's command times out before most people answer.
  const sessions = new PageSessionService({
    config,
    pages: service,
    logger,
    realProviderRoot: realRoot,
    createAdapter: () => new ShellAdapter(() => command, ran, afterExitMs),
  });
  const page = service.create({
    request: "Read https://example.com.",
    projectId: null,
    folders: [],
    pointAt: [],
    runtime: "codex",
    model: "gpt-6-luna",
    reasoning: "low",
  });
  const notes = () =>
    repository
      .messages(page.id, { limit: 50 })
      .filter((m) => m.text.startsWith("The user allowed example.com"));
  return { service, sessions, repository, page, ran, notes };
}

describe.runIf(available)("a page's website question in the real sandbox", () => {
  it("outlives the command and the session; the answer is kept and its note starts the next turn", async () => {
    const { service, sessions, page, ran, notes } = setup();
    try {
      expect(page.websitesMode).toBe("ask");
      await until(() => service.question(page.id) !== null, 20000, "the question");
      const question = service.question(page.id)!;
      expect(question).toMatchObject({ resource: "example.com" });
      // The command gave up and the turn and its session ended: the question is still open.
      await until(
        () => ran.length === 1 && !sessions.running(page.id),
        20000,
        "the first turn to end",
      );
      expect(ran[0]!.stdout).toContain("exit=");
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(service.question(page.id)?.id).toBe(question.id);
      // The user answers: kept, and the note starts the next turn, where the site is allowed.
      service.answerQuestion(page.id, question.id, "task");
      await until(() => ran.length === 2, 20000, "the next turn");
      await until(() => !sessions.running(page.id), 20000, "the next turn to end");
      expect(service.access(page.id).sitesAllowed).toEqual(["example.com"]);
      expect(service.question(page.id)).toBeNull();
      expect(notes()).toHaveLength(1);
      // Not refused by the sandbox in the next turn (it may still fail without a network here).
      expect(ran[1]!.stderr).not.toContain("403");
    } finally {
      await sessions.shutdown();
    }
  }, 90000);

  it("an answer after the command gave up but before the turn ended still starts the next turn", async () => {
    const { service, sessions, page, ran, notes } = setup(3000);
    try {
      await until(() => service.question(page.id) !== null, 20000, "the question");
      const question = service.question(page.id)!;
      // The command gave up; the agent is still writing (the turn has not ended).
      await until(() => ran.length === 1, 20000, "the command to give up");
      expect(sessions.running(page.id)).toBe(true);
      service.answerQuestion(page.id, question.id, "task");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(notes()).toHaveLength(0);
      // At the turn's end: the note, and the next turn.
      await until(() => ran.length === 2, 30000, "the next turn");
      await until(() => !sessions.running(page.id), 20000, "the next turn to end");
      expect(notes()).toHaveLength(1);
      expect(service.access(page.id).sitesAllowed).toEqual(["example.com"]);
    } finally {
      await sessions.shutdown();
    }
  }, 90000);

  it("an answer while the command still waits reaches it: the sandbox dials the site, no note", async () => {
    // The fetch waits up to 30 s; the user answers after 1 s.
    const { service, sessions, page, ran, notes } = setup(
      0,
      "curl -sS -m 30 -o /dev/null -w 'HTTP %{http_code}\\n' https://example.com/; echo exit=$?",
    );
    try {
      await until(() => service.question(page.id) !== null, 20000, "the question");
      await new Promise((resolve) => setTimeout(resolve, 1000));
      service.answerQuestion(page.id, service.question(page.id)!.id, "task");
      await until(() => ran.length === 1 && !sessions.running(page.id), 40000, "the turn to end");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ran[0]!.stderr).not.toContain("403");
      expect(notes()).toHaveLength(0);
      expect(ran).toHaveLength(1);
    } finally {
      await sessions.shutdown();
    }
  }, 90000);

  it("two sites at once: each is asked about at once, neither waits behind the other", async () => {
    const { service, sessions, page } = setup(
      0,
      "curl -sS -m 4 -o /dev/null https://example.com/ & curl -sS -m 4 -o /dev/null https://example.org/ & wait",
    );
    try {
      const open = () => {
        const sites: string[] = [];
        service.questions.waitingFor(page.id, (question) => {
          sites.push(String(question.resource));
          return false;
        });
        return sites.sort();
      };
      await until(() => open().length === 2, 3000, "both questions");
      expect(open()).toEqual(["example.com", "example.org"]);
    } finally {
      await sessions.shutdown();
    }
  }, 90000);
});

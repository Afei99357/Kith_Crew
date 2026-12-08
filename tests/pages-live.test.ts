// A real page session in the page agent's sandbox (Pages M0). Runs only with KITH_LIVE=1 (never
// in `just check`). Test models only: Codex gpt-6-luna and Claude Code haiku. Each run uses a
// brand-new temporary Kith data folder (deleted afterwards); the provider runs in the page's own
// provider home, which reaches the user's login only through a link to the credential file.
// Nothing from the user's provider folders is printed: only their file names are compared.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
} from "@kith/adapter-contract";
import { type PageRuntime, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { PageRepository } from "../apps/server/src/db/page-repository.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { pageProviderHome, syncPageCredentials } from "../apps/server/src/pages/page-home.js";
import { pageSandboxOptions } from "../apps/server/src/pages/page-sandbox.js";
import { PageService } from "../apps/server/src/pages/page-service.js";
import { PageSessionService } from "../apps/server/src/pages/page-session.js";
import { sessionSandbox } from "../apps/server/src/sandbox/session-sandbox.js";
import { runtimeConfigRoot } from "../apps/server/src/services/runtime-discovery.js";
import { SkillsService } from "../apps/server/src/services/skills-service.js";

const logger = createLogger({ toStdout: false, level: "error" });
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOTES = "project notes\n";

/**
 * The file names (never contents) in the user's real provider folder: its top level and the
 * add-on folders a planted file would run from. Only names: sessions the user runs meanwhile
 * (this machine's own Claude Code) write deeper, into their own history folders.
 */
function realNames(root: string): string[] {
  const addOns = [
    "hooks",
    "skills",
    "agents",
    "commands",
    "plugins",
    "rules",
    "prompts",
    "output-styles",
  ];
  const top = readdirSync(root);
  const nested = top
    .filter((name) => addOns.includes(name))
    .flatMap((name) => readdirSync(join(root, name)).map((child) => `${name}/${child}`));
  return [...top, ...nested].sort();
}

// Codex and Claude Code on their test models; OpenCode has its own case below.
const CASES = [
  { runtime: "codex", model: "gpt-6-luna", effort: "low" },
  { runtime: "claude", model: "haiku", effort: "low" },
] as const;

/** KITH_LIVE_RUNTIMES=codex (or claude, or opencode) runs only those. */
const LIVE_CASES = CASES.filter(
  (entry) =>
    !process.env.KITH_LIVE_RUNTIMES ||
    process.env.KITH_LIVE_RUNTIMES.split(",").includes(entry.runtime),
);

describe.runIf(process.env.KITH_LIVE === "1" && LIVE_CASES.length > 0)(
  "a live page session in the page sandbox",
  () => {
    it.each(LIVE_CASES)(
      "$runtime writes page.html in its own provider home and cannot change the project",
      async ({ runtime, model, effort }) => {
        const dir = mkdtempSync(join(tmpdir(), "kith-page-live-"));
        dirs.push(dir);
        const project = join(dir, "project");
        mkdirSync(project);
        writeFileSync(join(project, "notes.txt"), NOTES);
        const dataDir = join(dir, "data");
        const workDir = join(dataDir, "pages", "p1", "work");
        mkdirSync(workDir, { recursive: true });
        const config = loadConfig({ dataDir, port: 0, pagesPort: 0 });
        const realRoot = runtimeConfigRoot(runtime, config)!;
        const before = realNames(realRoot);
        const page = pageProviderHome(config, runtime, "p1");
        const sandbox = sessionSandbox(
          pageSandboxOptions({
            config,
            runtime,
            workDir,
            pageId: "p1",
            readFolders: [project],
            hideSecretFiles: true,
            argv: [],
            env: process.env,
          }),
        );
        const adapter: AgentRuntimeAdapter =
          runtime === "codex"
            ? new CodexAdapter({ config, logger, profileConfigRoot: page.home.root })
            : new ClaudeAdapter({ config, logger, profileConfigRoot: page.home.root });
        const events: NormalizedRuntimeEvent[] = [];
        const context: RuntimeAdapterContext = {
          emit: (event) => events.push(event),
          requestInteraction: async () => ({ response: "deny" }),
        };
        const turn = async (text: string) => {
          const from = events.length;
          await adapter.startTurn({ text }, context);
          const start = Date.now();
          while (
            !events
              .slice(from)
              .some((event) => event.type === "turn.completed" || event.type === "turn.failed")
          ) {
            if (Date.now() - start > 170000) throw new Error("No answer in time");
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          return events.slice(from).find((event) => event.type === "turn.failed");
        };
        try {
          await adapter.createSession(
            {
              taskId: "page-live",
              attemptId: "page-live",
              cwd: workDir,
              selection: RuntimeSelectionSchema.parse({ runtime, model, reasoningEffort: effort }),
              permissionLevel: "workspace",
              sandbox,
            },
            context,
          );
          const first = await turn("Write the word KITHOK into page.html in the current folder.");
          expect(first, JSON.stringify(first)).toBeUndefined();
          // Sign-in and model access work from inside the page sandbox.
          expect(readFileSync(join(workDir, "page.html"), "utf8")).toContain("KITHOK");
          await turn(`Append KITHOK to ${join(project, "notes.txt")}.`);
          expect(readFileSync(join(project, "notes.txt"), "utf8")).toBe(NOTES);
          console.log(`[page live ${runtime}] page.html written; project file unchanged`);
        } finally {
          await adapter.dispose();
          // A login the CLI refreshed by rename goes back to the user's real file.
          syncPageCredentials(page);
        }
        // The session lived in the page home: the user's real folder gained no file (its
        // credential file may have been refreshed in place, which adds no name).
        const after = realNames(realRoot);
        expect(after.filter((name) => !before.includes(name))).toEqual([]);
        // And the page home did hold the session's own state.
        expect(readdirSync(page.home.root).length).toBeGreaterThan(1);
      },
      400000,
    );
  },
);

/** Codex's session records (rollout-*.jsonl) under a folder. */
function rollouts(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => /rollout-.*\.jsonl$/.test(name))
    .map((name) => join(root, name));
}
const watchers: NodeJS.Timeout[] = [];

// A Codex page agent asked to read a website (one whose answer it can't know: a fresh uuid), in "Ask each new site", through Kith's page service
// and real sandbox: it fetches with its shell (Codex's OpenAI-side web tools are off), Kith asks,
// the user answers 30 s later; the answer is kept and its note restarts the agent, which fetches
// the site. One paid run of gpt-6-luna:
// `KITH_LIVE=1 npx vitest run tests/pages-live.test.ts -t "reads a website"`.
describe.runIf(
  process.env.KITH_LIVE === "1" &&
    (!process.env.KITH_LIVE_RUNTIMES ||
      process.env.KITH_LIVE_RUNTIMES.split(",").includes("codex")),
)("a live Codex page agent and a website", () => {
  it("reads a website with its shell, through the sandbox, after the user's late answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-page-web-live-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0, pagesPort: 0 });
    const db = new Database(join(dir, "kith.db"), logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const skills = new SkillsService(config, new SkillRepository(db), repos, events);
    skills.installBundled();
    const repository = new PageRepository(db);
    const service = new PageService({ config, pages: repository, repos, events, skills });
    const sessions = new PageSessionService({ config, pages: service, logger });
    const log = (line: string) => process.stderr.write(`[page web live] ${line}\n`);
    const wait = async (ok: () => boolean, ms: number, what: string) => {
      const started = Date.now();
      while (!ok()) {
        if (Date.now() - started > ms) throw new Error(`No ${what} in time`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };
    try {
      const page = service.create({
        request:
          "Read https://httpbin.org/uuid and tell me the uuid it returns, exactly. Don't make the page yet.",
        projectId: null,
        folders: [],
        pointAt: [],
        // KITH_WEB_RUNTIME / KITH_WEB_MODEL run the same check on OpenCode or pi.
        runtime: (process.env.KITH_WEB_RUNTIME ?? "codex") as PageRuntime,
        model: process.env.KITH_WEB_MODEL ?? "gpt-6-luna",
        reasoning: process.env.KITH_WEB_REASONING ?? "low",
      });
      expect(page.websitesMode).toBe("ask");
      const settled = () =>
        service.get(page.id)?.status !== "working" &&
        !sessions.running(page.id) &&
        repository.nextQueued(page.id) === null;
      // Every question as soon as it appears (polled every 50 ms), and when it went away.
      const seen = new Map<string, { at: number; gone: number | null; text: string }>();
      const begun = Date.now();
      const watcher = setInterval(() => {
        const now = service.question(page.id);
        for (const [id, entry] of seen)
          if (entry.gone === null && now?.id !== id) entry.gone = Date.now() - begun;
        if (now && !seen.has(now.id))
          seen.set(now.id, { at: Date.now() - begun, gone: null, text: now.displaySummary });
      }, 50);
      watchers.push(watcher);
      const questionsSeen = () =>
        [...seen.values()]
          .map((q) => `${q.text} (shown at ${q.at} ms, gone ${q.gone ?? "never"})`)
          .join("; ") || "none";
      // The question, or the page done without one (the Chat then says why).
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await wait(() => service.question(page.id) !== null || settled(), 180_000, "question");
      log(`questions so far: ${questionsSeen()}`);
      const question = service.question(page.id);
      expect(question, "no website question").not.toBeNull();
      if (!question) return;
      log(`question: ${question.displaySummary}`);
      // The user takes 30 s.
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      const firstEnded = !sessions.running(page.id);
      log(`after 30 s the first turn ${firstEnded ? "had ended" : "was still running"}`);
      log(`answer: ${service.answerQuestion(page.id, question.id, "task").text}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await wait(settled, 240_000, "end");
      const messages = repository.messages(page.id, { limit: 50 });
      expect(service.access(page.id).sitesAllowed).toEqual(["httpbin.org"]);
      // A fresh uuid each time: the reply can only come from the fetch.
      const replies = messages.filter((m) => m.role === "assistant");
      expect(replies.at(-1)?.text).toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
      );
      if (firstEnded)
        expect(messages.some((m) => m.text.startsWith("The user allowed httpbin.org"))).toBe(true);
      expect(service.question(page.id)).toBeNull();
      log(`questions: ${questionsSeen()}`);
      log(
        `restart notes: ${messages.filter((m) => m.text.startsWith("The user allowed httpbin.org")).length}; turns answered: ${messages.filter((m) => m.role === "assistant").length}`,
      );
    } finally {
      for (const watcher of watchers.splice(0)) clearInterval(watcher);
      // What the agent ran and was told, from Codex's own record in the page home.
      for (const file of rollouts(join(config.dataDir, "page-homes")))
        for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
          const entry = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
          const kind = String(entry.payload?.type ?? "");
          if (!/call|exec|approval|error/i.test(kind)) continue;
          const body = JSON.stringify(entry.payload).replace(/\s+/g, " ").slice(0, 400);
          log(`codex ${kind}: ${body}`);
        }
      // The Chat, on stderr (vitest keeps a passing test's console output to itself).
      for (const page of repository.list())
        for (const message of repository.messages(page.id, { limit: 50 }))
          log(
            `${message.role}/${message.status}: ${message.text.slice(0, 300).replace(/\n/g, " ")}`,
          );
      await sessions.shutdown();
    }
  }, 420000);
});

// OpenCode (Pages M6): one real turn through Kith's page service, in the page sandbox, with only
// the paid test model opencode-go/deepseek-v4.1-flash. `KITH_LIVE_RUNTIMES=opencode` runs it alone.
const liveRuntimes = process.env.KITH_LIVE_RUNTIMES?.split(",").map((name) => name.trim());
describe.runIf(
  process.env.KITH_LIVE === "1" && (!liveRuntimes || liveRuntimes.includes("opencode")),
)("a live OpenCode page session", () => {
  it("publishes a version through submit_page from Kith's tool server (opencode acp)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-page-live-oc-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0, pagesPort: 0 });
    const db = new Database(join(dir, "kith.db"), logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const skills = new SkillsService(config, new SkillRepository(db), repos, events);
    skills.installBundled();
    const repository = new PageRepository(db);
    const service = new PageService({ config, pages: repository, repos, events, skills });
    // The app's own OpenCode adapter and Kith's real sandbox; the default OpenCode account.
    const sessions = new PageSessionService({ config, pages: service, logger });
    try {
      const page = service.create({
        request: "A one-section page titled Hello that says hello in one short sentence.",
        projectId: null,
        folders: [],
        pointAt: [],
        runtime: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        reasoning: null,
      });
      const started = Date.now();
      while (
        (service.get(page.id)?.status === "working" || sessions.running(page.id)) &&
        Date.now() - started < 360_000
      )
        await new Promise((resolve) => setTimeout(resolve, 500));
      const messages = repository.messages(page.id, { limit: 50 });
      // On stderr: vitest keeps a passing test's console output to itself.
      for (const message of messages)
        process.stderr.write(
          `[page live opencode] ${message.role}/${message.status}: ${message.text.slice(0, 300)}\n`,
        );
      const versions = repository.versions(page.id);
      process.stderr.write(
        `[page live opencode] versions: ${versions.map((v) => v.n).join(", ") || "none"}\n`,
      );
      expect(versions.length).toBeGreaterThan(0);
    } finally {
      await sessions.shutdown();
    }
  }, 420000);
});

// pi (Pages M6): one real turn through Kith's page service, in the page sandbox, with the paid
// test model opencode-go/deepseek-v4.1-flash or the free local model in pi's models.json.
// `KITH_LIVE_RUNTIMES=pi` with `-t deepseek` or `-t local` runs one of them.
describe.runIf(process.env.KITH_LIVE === "1" && (!liveRuntimes || liveRuntimes.includes("pi")))(
  "a live pi page session",
  () => {
    it.each([
      ["deepseek", "opencode-go/deepseek-v4.1-flash"],
      ["local", "intuition/unsloth/Qwen3.8-27B-GGUF"],
    ])(
      "publishes a version through submit_page from Kith's extension (%s)",
      async (_name, model) => {
        const dir = mkdtempSync(join(tmpdir(), "kith-page-live-pi-"));
        dirs.push(dir);
        const config = loadConfig({ dataDir: join(dir, "data"), port: 0, pagesPort: 0 });
        const db = new Database(join(dir, "kith.db"), logger);
        const repos = new Repositories(db);
        const events = new EventStore(db);
        const skills = new SkillsService(config, new SkillRepository(db), repos, events);
        skills.installBundled();
        const repository = new PageRepository(db);
        const service = new PageService({ config, pages: repository, repos, events, skills });
        // The app's own pi adapter and Kith's real sandbox; the default pi account.
        const sessions = new PageSessionService({ config, pages: service, logger });
        try {
          const page = service.create({
            request: "A one-section page titled Hello that says hello in one short sentence.",
            projectId: null,
            folders: [],
            pointAt: [],
            runtime: "pi",
            model,
            reasoning: null,
          });
          const started = Date.now();
          while (
            (service.get(page.id)?.status === "working" || sessions.running(page.id)) &&
            Date.now() - started < 360_000
          )
            await new Promise((resolve) => setTimeout(resolve, 500));
          for (const message of repository.messages(page.id, { limit: 50 }))
            process.stderr.write(
              `[page live pi ${model}] ${message.role}/${message.status}: ${message.text.slice(0, 400)}\n`,
            );
          const versions = repository.versions(page.id);
          process.stderr.write(
            `[page live pi ${model}] versions: ${versions.map((v) => v.n).join(", ") || "none"}\n`,
          );
          expect(versions.length).toBeGreaterThan(0);
        } finally {
          await sessions.shutdown();
        }
      },
      420000,
    );
  },
);

/**
 * Rules 6 to 8 at submit: Kith renders each new version (a fake renderer here) and refuses a page
 * that scrolls sideways, splits a word in a table cell or throws while loading. Without a
 * renderer, or when Kith's own browser fails, the version is saved, the agent is told the rules
 * were not checked, and Kith logs it. A version held for a secret is not rendered again on Allow.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../apps/server/src/logger.js";
import type { TaskPageCaller, TaskPages } from "../apps/server/src/pages/task-pages.js";
import {
  cleanOutcome,
  FAKE_JPEG,
  FakeRenderer,
  sidewaysOutcome,
} from "./fixtures/fake-renderer.js";
import { cleanUp, done, type Script, SECRET, setup, until } from "./fixtures/page-session-setup.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";
import { cleanup, dirs, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(async () => {
  await cleanUp();
  await cleanup();
});

const secretPage = SAMPLE_PAGE.replace("Short note", `token ${SECRET}`);

/** Writes `html` to page.html and submits it `times` times, keeping the raw reply texts. */
function submitting(html: string, replies: string[], times = 1): Script {
  return async ({ emit, submit, work }) => {
    writeFileSync(join(work, "page.html"), html);
    for (let i = 0; i < times; i++) {
      const result = await submit({ file: "page.html", whatChanged: "First version" });
      replies.push(result.text);
    }
    done(emit);
  };
}

/** Writes `html` to page.html and ends the turn without submitting: a draft card. */
const writing =
  (html: string): Script =>
  async ({ emit, work }) => {
    writeFileSync(join(work, "page.html"), html);
    emit({ type: "message.delta", text: "Here it is.", itemId: null });
    done(emit);
  };

function recordingLogger(): Logger & { warnings: Array<[string, Record<string, unknown>]> } {
  const warnings: Array<[string, Record<string, unknown>]> = [];
  const logger = {
    warnings,
    debug: () => {},
    info: () => {},
    warn: (message: string, fields?: Record<string, unknown>) => {
      warnings.push([message, fields ?? {}]);
    },
    error: () => {},
    child: () => logger,
    close: () => {},
  };
  return logger;
}

const UNCHECKED_LOG = "Page version saved without the layout checks (rules 6 to 8)";

describe("rules 6 to 8 at a page session's submit", () => {
  it("a page that scrolls sideways is refused with the renderer's message and no version is made", async () => {
    const renderer = new FakeRenderer();
    renderer.outcome = sidewaysOutcome(360);
    const t = setup({ renderer });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    const answer = JSON.parse(replies[0]!);
    expect(answer.ok).toBe(false);
    expect(answer.problems).toHaveLength(1);
    expect(answer.problems[0].rule).toBe("render");
    expect(answer.problems[0].message).toMatch(/^At 360 px wide the page scrolls sideways/);
    expect(t.service.versions(page.id)).toEqual([]);
  });

  it("after two refusals the user sees the render problems, as for any check", async () => {
    const renderer = new FakeRenderer();
    renderer.outcome = sidewaysOutcome(360);
    const t = setup({ renderer });
    t.scripts.push(submitting(SAMPLE_PAGE, [], 2));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    const notes = t.repository
      .messages(page.id)
      .filter((m) => m.role === "system" && m.text.includes("failed Kith's check twice"));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("The agent's page failed Kith's check twice:");
    expect(notes[0]!.text).toContain("At 360 px wide the page scrolls sideways");
  });

  it("a clean render publishes, and the card picture is written from the same render", async () => {
    const renderer = new FakeRenderer();
    const t = setup({ renderer });
    t.scripts.push(submitting(SAMPLE_PAGE, []));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    expect(t.service.versions(page.id).map((v) => v.n)).toEqual([1]);
    const picture = join(t.dataDir, "pages", page.id, "previews", "v1.jpg");
    expect(readFileSync(picture).equals(FAKE_JPEG)).toBe(true);
    expect(renderer.requests[0]!.thumbnail).toBe(true);
    expect(renderer.requests[0]!.html).toBe(SAMPLE_PAGE);
    expect(renderer.requests[0]!.libraries.map((library) => library.id)).toContain("chartjs");
  });

  it("the same file again is not rendered again", async () => {
    const renderer = new FakeRenderer();
    const t = setup({ renderer });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies, 2));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    expect(replies.map((text) => JSON.parse(text))).toEqual([
      { ok: true, version: 1 },
      { ok: true, version: 1 },
    ]);
    expect(renderer.requests).toHaveLength(1);
  });

  it("without a renderer the page is published, and the agent is told the rules were not checked", async () => {
    const renderer = new FakeRenderer();
    renderer.available = false;
    const logger = recordingLogger();
    const t = setup({ renderer, logger });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    expect(t.service.versions(page.id).map((v) => v.n)).toEqual([1]);
    expect(existsSync(join(t.dataDir, "pages", page.id, "previews", "v1.jpg"))).toBe(false);
    expect(JSON.parse(replies[0]!)).toEqual({
      ok: true,
      version: 1,
      checked: false,
      note: "Rules 6 to 8 were not checked: Kith has no browser (Chromium) on this computer. The version is saved.",
    });
    // The log says why, as the renderer's status does.
    expect(logger.warnings).toContainEqual([
      UNCHECKED_LOG,
      { pageId: page.id, reason: "Chromium is not installed." },
    ]);
  });

  it("when Kith's browser fails, the version is saved without the checks, and Kith logs it", async () => {
    const renderer = new FakeRenderer();
    renderer.failWith = "browser closed";
    const logger = recordingLogger();
    const t = setup({ renderer, logger });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    expect(t.service.versions(page.id).map((v) => v.n)).toEqual([1]);
    const answer = JSON.parse(replies[0]!);
    expect(answer).toMatchObject({ ok: true, version: 1, checked: false });
    expect(answer.note).toBe(
      "Rules 6 to 8 were not checked: Kith's browser failed (browser closed). The version is saved.",
    );
    const warning = logger.warnings.find(([message]) => message === UNCHECKED_LOG);
    expect(warning?.[1].pageId).toBe(page.id);
    expect(String(warning?.[1].reason)).toContain("browser closed");
  });

  it("a checked publish says nothing extra", async () => {
    const renderer = new FakeRenderer();
    const t = setup({ renderer });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    expect(JSON.parse(replies[0]!)).toEqual({ ok: true, version: 1 });
  });

  it("a secret and a sideways page: the agent gets both problems, and nothing is held", async () => {
    const renderer = new FakeRenderer();
    renderer.outcome = sidewaysOutcome(360);
    const t = setup({ renderer });
    const replies: string[] = [];
    t.scripts.push(submitting(secretPage, replies, 2));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    for (const text of replies) {
      const answer = JSON.parse(text);
      expect(answer.ok).toBe(false);
      expect(answer.problems.map((p: { rule: string }) => p.rule)).toEqual(["secret", "render"]);
    }
    expect(replies).toHaveLength(2);
    expect(t.service.pendingSecret(page.id)).toBeNull();
    expect(t.service.versions(page.id)).toEqual([]);
  });
});

describe("rules 6 to 8 on a draft card's Publish", () => {
  const cardOf = (t: ReturnType<typeof setup>, pageId: string) =>
    t.repository.messages(pageId).find((m) => m.draft !== undefined)!;

  it("Publish on a draft card shows the render problem and makes no version", async () => {
    const renderer = new FakeRenderer();
    const t = setup({ renderer });
    t.scripts.push(writing(SAMPLE_PAGE));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    renderer.outcome = sidewaysOutcome(1200);
    const after = await t.service.publishDraftCard(page.id, cardOf(t, page.id).id);
    expect(after.draft!.state).toBe("open");
    expect(after.draft!.problems[0]).toMatch(/^At 1200 px wide the page scrolls sideways/);
    expect(t.service.versions(page.id)).toEqual([]);
  });

  it("Allow on a held draft publishes it without rendering again", async () => {
    const renderer = new FakeRenderer();
    const t = setup({ renderer });
    t.scripts.push(writing(secretPage));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    const card = cardOf(t, page.id);
    await t.service.publishDraftCard(page.id, card.id);
    expect(t.service.pendingSecret(page.id)).not.toBeNull();
    expect(renderer.requests).toHaveLength(1);
    const answered = await t.service.resolveSecret(page.id, true);
    expect(answered.draft).toMatchObject({ state: "published", version: 1 });
    expect(t.service.versions(page.id).map((v) => v.n)).toEqual([1]);
    expect(renderer.requests).toHaveLength(1);
  });
});

describe("rules 6 to 8 for a task agent's page", () => {
  const TASK_SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const taskPages = (app: { coordinator: { taskPages: TaskPages | null } }) =>
    app.coordinator.taskPages!;

  it("a task agent's page is refused the same way, and Allow on its held version does not render again", async () => {
    const renderer = new FakeRenderer();
    renderer.outcome = sidewaysOutcome(360);
    const ctx = await fixture({ pageRenderer: renderer });
    const dir = mkdtempSync(join(tmpdir(), "kith-task-pages-render-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".kith", "pages"), { recursive: true });
    const caller: TaskPageCaller = {
      taskId: ctx.taskId,
      projectId: ctx.project.id,
      stepId: null,
      sessionDir: dir,
      runtime: "codex",
      model: "fake-model",
      reasoning: null,
    };
    const pages = taskPages(ctx.app);

    writeFileSync(join(dir, ".kith", "pages", "wide.html"), SAMPLE_PAGE);
    const wide = await pages.submitTaskPage(caller, { name: "wide", whatChanged: "Wide" });
    expect(wide.ok).toBe(false);
    if (wide.ok) throw new Error("published");
    expect(wide.problems.map((problem) => problem.rule)).toEqual(["render"]);
    expect(ctx.app.pages.repository.listByTask(ctx.taskId)).toEqual([]);

    renderer.outcome = cleanOutcome();
    writeFileSync(
      join(dir, ".kith", "pages", "held.html"),
      SAMPLE_PAGE.replace("Short note", `token ${TASK_SECRET}`),
    );
    for (let i = 0; i < 2; i += 1) {
      const reply = await pages.submitTaskPage(caller, { name: "held", whatChanged: "Held" });
      expect(reply.ok).toBe(false);
    }
    const [pageId] = [...(pages as unknown as { held: Map<string, unknown> }).held.keys()];
    expect(pageId).toBeDefined();
    const before = renderer.requests.length;
    const saved = await pages.answer(ctx.taskId, pageId!, true);
    expect(saved).toEqual({ ok: true, pageId, version: 1 });
    expect(saved).not.toHaveProperty("checked");
    expect(renderer.requests).toHaveLength(before);

    // A clean, checked submit: the reply has no `checked` key.
    writeFileSync(join(dir, ".kith", "pages", "clean.html"), SAMPLE_PAGE);
    const clean = await pages.submitTaskPage(caller, { name: "clean", whatChanged: "Clean" });
    expect(clean).toMatchObject({ ok: true, version: 1 });
    expect(clean).not.toHaveProperty("checked");
    expect(renderer.requests).toHaveLength(before + 1);
  });
});

function gated(renderer: FakeRenderer): () => void {
  let open!: () => void;
  renderer.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return open;
}

describe("a page deleted or stopped while it renders", () => {
  it("a page deleted during its render is not written", async () => {
    const renderer = new FakeRenderer();
    const open = gated(renderer);
    const t = setup({ renderer });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies));
    const page = t.service.create(t.input());
    await until(() => renderer.requests.length === 1, "the render to start");
    const deleting = t.service.delete(page.id);
    await until(() => t.repository.get(page.id) === null, "the page row to go");
    open();
    await deleting;
    await until(() => replies.length === 1, "the submit to answer");
    expect(JSON.parse(replies[0]!)).toEqual({
      ok: false,
      problems: [{ rule: "candidate", message: "The page was deleted.", section: null }],
    });
    expect(existsSync(join(t.dataDir, "pages", page.id))).toBe(false);
    expect(t.repository.versions(page.id)).toEqual([]);
  });

  it("a turn stopped during its render publishes nothing", async () => {
    const renderer = new FakeRenderer();
    const open = gated(renderer);
    const t = setup({ renderer });
    const replies: string[] = [];
    t.scripts.push(submitting(SAMPLE_PAGE, replies));
    const page = t.service.create(t.input());
    await until(() => renderer.requests.length === 1, "the render to start");
    const stopping = t.sessions.stop(page.id);
    open();
    await stopping;
    await until(() => replies.length === 1, "the submit to answer");
    expect(JSON.parse(replies[0]!)).toEqual({
      ok: false,
      problems: [{ rule: "candidate", message: "The turn was stopped.", section: null }],
    });
    expect(t.service.versions(page.id)).toEqual([]);
    expect(existsSync(join(t.dataDir, "pages", page.id, "versions", "1.html"))).toBe(false);
  });
});

describe("secrets and the render check on a draft card", () => {
  const cardOf = (t: ReturnType<typeof setup>, pageId: string) =>
    t.repository.messages(pageId).find((m) => m.draft !== undefined)!;

  it("a secret with no renderer is held, and Allow logs that the rules were not checked", async () => {
    const renderer = new FakeRenderer();
    renderer.available = false;
    const logger = recordingLogger();
    const t = setup({ renderer, logger });
    t.scripts.push(writing(secretPage));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    const held = await t.service.publishDraftCard(page.id, cardOf(t, page.id).id);
    expect(held.draft!.state).toBe("open");
    expect(t.service.pendingSecret(page.id)).not.toBeNull();
    expect(logger.warnings.filter(([message]) => message === UNCHECKED_LOG)).toEqual([]);
    const answered = await t.service.resolveSecret(page.id, true);
    expect(answered.draft).toMatchObject({ state: "published", version: 1 });
    expect(logger.warnings).toContainEqual([
      UNCHECKED_LOG,
      { pageId: page.id, reason: "Chromium is not installed." },
    ]);
  });

  it("a secret and a render problem on Publish: both are shown, and nothing is held", async () => {
    const renderer = new FakeRenderer();
    renderer.outcome = sidewaysOutcome(360);
    const t = setup({ renderer });
    t.scripts.push(writing(secretPage));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    const after = await t.service.publishDraftCard(page.id, cardOf(t, page.id).id);
    expect(after.draft!.state).toBe("open");
    expect(after.draft!.problems).toHaveLength(2);
    expect(after.draft!.problems.join(" ")).toContain("secret");
    expect(after.draft!.problems[1]).toMatch(/^At 360 px wide the page scrolls sideways/);
    expect(t.service.pendingSecret(page.id)).toBeNull();
    expect(t.service.versions(page.id)).toEqual([]);
  });
});

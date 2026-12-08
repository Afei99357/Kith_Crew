/**
 * Pages M4: a task's lead or worker makes a page. It asks Kith for the page instructions, writes
 * `.kith/pages/<name>.html` in its own folder and submits it through the task's command channel;
 * Kith reads the file on the host (no links, a regular file, at most 10 MB) and publishes it as a
 * page of the task, with the same checks, versions and secret handling page sessions have.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandReply } from "../apps/server/src/orchestration/command-bridge.js";
import {
  openedInside,
  pageStoreHooks,
  readAtMost,
  readCandidate,
} from "../apps/server/src/pages/page-store.js";
import {
  pageCommandInput,
  TASK_PAGE_NOTE,
  type TaskPageCaller,
  type TaskPages,
  taskPageSkillsDir,
} from "../apps/server/src/pages/task-pages.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";
import { FAKE_JPEG, FakeRenderer } from "./fixtures/fake-renderer.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";
import { cleanup, dirs, finished, fixture, until } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

/** A page that passes the checks, titled `title`. */
const page = (title: string, extra = "Short note") =>
  SAMPLE_PAGE.replaceAll("Page title", title).replace("Short note", extra);
const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;

/** What a published submit adds in the default suite, which has no renderer (no Chromium). */
const UNCHECKED = {
  checked: false,
  note: "Rules 6 to 8 were not checked: Kith has no browser (Chromium) on this computer. The version is saved.",
} as const;

function writePage(cwd: string, name: string, html: string): void {
  mkdirSync(join(cwd, ".kith", "pages"), { recursive: true });
  writeFileSync(join(cwd, ".kith", "pages", `${name}.html`), html);
}

const result = (reply: CommandReply) => {
  if (!reply.ok) throw new Error(JSON.stringify(reply.error));
  return reply.result as Record<string, unknown>;
};

function taskPages(app: { coordinator: { taskPages: TaskPages | null } }): TaskPages {
  return app.coordinator.taskPages!;
}

/** A second task of the fixture's project (a page submit needs its task to be going). */
async function otherTask(ctx: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const other = await ctx.call("/api/lead/tasks", {
    task: { projectId: ctx.project.id, title: "Other", prompt: "Other", acceptanceCriteria: "" },
    policy: { leadAgentId: ctx.leadId },
  });
  expect(other.status, JSON.stringify(other.body)).toBe(201);
  return (other.body as { id: string }).id;
}

describe("task agents make pages through the command channel", () => {
  it("the lead and a worker make pages; a submit with pageId is the next version", async () => {
    const replies: Record<string, Record<string, unknown>> = {};
    let instructions = "";
    let leadCwd = "";
    let workerCwd = "";
    const ctx = await fixture({
      delegate: true,
      onLeadTurn: async (text) => {
        if (replies.lead) return;
        leadCwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
        instructions = result(await submitWorkflowCommand(text, { page_instructions: {} }))
          .instructions as string;
        writePage(leadCwd, "plan", page("The plan"));
        replies.lead = result(
          await submitWorkflowCommand(text, {
            submit_page: { name: "plan", whatChanged: "First plan page" },
          }),
        );
      },
      onWorkerTurn: async (text, cwd) => {
        if (!text.includes("Build result0") || replies.worker) return;
        workerCwd = cwd;
        writePage(cwd, "results", page("Results"));
        replies.worker = result(
          await submitWorkflowCommand(text, {
            submit_page: { name: "results", whatChanged: "First results" },
          }),
        );
        writePage(cwd, "results", page("Results, again"));
        replies.again = result(
          await submitWorkflowCommand(text, {
            submit_page: {
              pageId: replies.worker.pageId,
              name: "results",
              whatChanged: "Second results",
            },
          }),
        );
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);

    // The instructions: the rules, the libraries and the submit form; no template.
    expect(instructions).not.toContain("Kith's basic template");
    expect(instructions).toContain(
      "The page rules. Kith checks rules 1 to 5 on every version, and rules 6 to 8 whenever it has its browser (Chromium); it refuses a page that breaks one. Everything else you are told about pages is advice.",
    );
    expect(instructions).toContain(join(leadCwd, ".kith", "pages"));
    expect(instructions).toContain('{"submit_page":{"name":"<name>"');
    expect(instructions).toContain("## Skill: kith-pages");

    // The lead's page: a row of the task with no step, v1 in Kith's data folder.
    expect(replies.lead).toMatchObject({ ok: true, version: 1 });
    const pages = ctx.app.pages.repository;
    const lead = pages.get(replies.lead!.pageId as string)!;
    expect(lead).toMatchObject({ taskId: ctx.taskId, stepId: null, title: "The plan" });
    expect(lead.projectId).toBe(ctx.project.id);
    expect(lead).not.toHaveProperty("kind");
    const v1 = join(ctx.app.config.dataDir, "pages", lead.id, "versions", "1.html");
    expect(readFileSync(v1, "utf8")).toBe(page("The plan"));

    // The worker's page records its step; the second submit is v2 of the same page.
    expect(replies.worker).toMatchObject({ ok: true, version: 1 });
    expect(replies.again).toEqual({
      ok: true,
      pageId: replies.worker!.pageId,
      version: 2,
      ...UNCHECKED,
    });
    const step = state.workers.find((w) => w.worktreePath === workerCwd)!.input.stepIds![0];
    expect(pages.get(replies.worker!.pageId as string)).toMatchObject({
      taskId: ctx.taskId,
      stepId: step,
      title: "Results, again",
    });
    expect(ctx.app.pages.versions(replies.worker!.pageId as string).map((v) => v.n)).toEqual([
      1, 2,
    ]);

    // .kith/ stays out of Git: not part of the worker's result.
    expect(
      execFileSync("git", ["-C", workerCwd, "status", "--porcelain", "--untracked-files=all"], {
        encoding: "utf8",
      }),
    ).not.toContain(".kith");
    expect(state.workers.every((w) => !w.snapshot?.patch.includes(".kith"))).toBe(true);

    // Ordinary prompts: the one line, once; none of the page rules.
    expect(ctx.behavior.workerPrompts?.length ?? 0).toBeGreaterThan(0);
    for (const prompt of ctx.behavior.workerPrompts ?? []) {
      expect(prompt.split(TASK_PAGE_NOTE).length - 1).toBe(1);
      expect(prompt).not.toContain("The page rules");
      expect(prompt).not.toContain(".kith/pages");
    }

    // A deleted task leaves its pages and their versions. Kith deletes a started task with its
    // project (the user's Remove project).
    const removed = await fetch(`${ctx.origin}/api/projects/${ctx.project.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
    expect(ctx.app.repos.getTask(ctx.taskId)).toBeNull();
    expect(pages.get(lead.id)).toMatchObject({ taskId: ctx.taskId });
    expect(ctx.app.pages.versions(lead.id)).toHaveLength(1);
    expect(existsSync(v1)).toBe(true);
  }, 60_000);

  it("the lead doing a step itself gets the one line, and its page records the step", async () => {
    let reply: Record<string, unknown> | null = null;
    const ctx = await fixture({
      onImplementationTurn: async (text, context) => {
        if (reply) return;
        void context;
        const cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
        writePage(cwd, "summary", page("Summary"));
        reply = result(
          await submitWorkflowCommand(text, {
            submit_page: { name: "summary", whatChanged: "Summary" },
          }),
        );
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(reply).toMatchObject({ ok: true, version: 1 });
    expect(ctx.app.pages.repository.get(reply!.pageId as string)).toMatchObject({
      taskId: ctx.taskId,
      stepId: "build",
    });
    const writing = (ctx.behavior.writerPrompts ?? []).filter((p) => !p.includes("Assignment:"));
    expect(writing.length).toBeGreaterThan(0);
    for (const prompt of writing) {
      expect(prompt.split(TASK_PAGE_NOTE).length - 1).toBe(1);
      expect(prompt).not.toContain("The page rules");
    }
  }, 60_000);

  it("a page with what looks like a secret: after two tries the task asks the user", async () => {
    const replies: Array<Record<string, unknown>> = [];
    let workerCwd = "";
    const ctx = await fixture({
      delegate: true,
      onWorkerTurn: async (text, cwd) => {
        if (!text.includes("Build result0") || replies.length) return;
        workerCwd = cwd;
        for (const name of ["kept", "saved"]) {
          writePage(cwd, name, page(`Page ${name}`, `token ${SECRET}`));
          for (let i = 0; i < 2; i++)
            replies.push(
              result(
                await submitWorkflowCommand(text, {
                  submit_page: { name, whatChanged: `${name} page` },
                }),
              ),
            );
        }
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    // The agent gets the page session's refusal: where and what kind, never the value.
    expect(replies).toHaveLength(4);
    for (const reply of replies) {
      expect(reply).toMatchObject({
        ok: false,
        problems: [{ rule: "secret", section: "details" }],
      });
      expect(JSON.stringify(reply)).not.toContain(SECRET);
    }
    const asks = ctx.app.coordinator
      .needsOf(ctx.taskId)
      .filter((item) => item.id.startsWith("pagesecret:"));
    expect(asks).toHaveLength(2);
    expect(asks[0]).toMatchObject({
      kind: "permission",
      title: "Kith found what looks like a secret in a page",
    });
    expect(asks[0]!.who).toMatch(/^Step \d+'s agent$/);
    expect(asks[0]!.actions.map((action) => [action.id, action.label])).toEqual([
      ["publish", "It's not a secret, save it"],
      ["keep", "Remove it"],
    ]);
    expect(JSON.stringify(asks)).not.toContain(SECRET);
    // No page row while it waits.
    const [kept, saved] = asks.map((item) => item.id.slice("pagesecret:".length));
    expect(ctx.app.pages.repository.get(kept!)).toBeNull();

    // Keep blocked: nothing stored, a line in the task's Chat.
    await ctx.app.coordinator.answerNeed(ctx.taskId, `pagesecret:${kept}`, { action: "keep" });
    expect(ctx.app.pages.repository.get(kept!)).toBeNull();
    expect(existsSync(join(ctx.app.config.dataDir, "pages", kept!, "versions", "1.html"))).toBe(
      false,
    );
    // Publish: the held version is stored, and the Chat says so.
    await ctx.app.coordinator.answerNeed(ctx.taskId, `pagesecret:${saved}`, {
      action: "publish",
    });
    expect(ctx.app.pages.repository.get(saved!)).toMatchObject({
      taskId: ctx.taskId,
      title: "Page saved",
    });
    expect(ctx.app.pages.versions(saved!).map((v) => v.n)).toEqual([1]);
    expect(
      ctx.app.coordinator.needsOf(ctx.taskId).some((i) => i.id.startsWith("pagesecret:")),
    ).toBe(false);
    const notes = ctx.app.coordinator.transcript
      .list(ctx.taskId)
      .filter((message) => message.role === "system")
      .map((message) => message.text);
    expect(notes.some((text) => text.includes('kept the page "kept" unpublished'))).toBe(true);
    expect(notes.some((text) => text.includes('"Page saved" is not a secret'))).toBe(true);
    expect(notes.join("\n")).not.toContain(SECRET);
    // Answered once.
    await expect(
      ctx.app.coordinator.answerNeed(ctx.taskId, `pagesecret:${saved}`, { action: "publish" }),
    ).rejects.toThrow(/no longer waiting/);

    // The worker never got the saved page's id: its next submit without pageId is v2 of it.
    const caller: TaskPageCaller = {
      taskId: ctx.taskId,
      projectId: ctx.project.id,
      stepId: null,
      sessionDir: workerCwd,
      runtime: "codex",
      model: "fake-model",
      reasoning: null,
    };
    writePage(workerCwd, "saved", page("Page saved", "clean now"));
    expect(
      await taskPages(ctx.app).submitTaskPage(caller, { name: "saved", whatChanged: "again" }),
    ).toEqual({ ok: true, pageId: saved, version: 2, ...UNCHECKED });
    // Another task submitting the same file name from the same folder gets its own page.
    const otherId = await otherTask(ctx);
    const other = (await taskPages(ctx.app).submitTaskPage(
      { ...caller, taskId: otherId },
      { name: "saved", whatChanged: "other task" },
    )) as { ok: boolean; pageId: string; version: number };
    expect(other).toMatchObject({ ok: true, version: 1 });
    expect(other.pageId).not.toBe(saved);
    expect(ctx.app.pages.repository.get(other.pageId)).toMatchObject({ taskId: otherId });
    expect(ctx.app.pages.versions(saved!).map((v) => v.n)).toEqual([1, 2]);
    // An answer starts the count again: one more failed try does not ask the user yet.
    const secretAsks = () =>
      ctx.app.coordinator.needsOf(ctx.taskId).filter((i) => i.id.startsWith("pagesecret:"));
    const submitKept = () =>
      taskPages(ctx.app).submitTaskPage(caller, { name: "kept", whatChanged: "kept again" });
    expect(await submitKept()).toMatchObject({ ok: false });
    expect(secretAsks()).toEqual([]);
    expect(await submitKept()).toMatchObject({ ok: false });
    expect(secretAsks().map((item) => item.id)).toEqual([`pagesecret:${kept}`]);
  }, 60_000);
});

describe("what Kith reads from a task agent's folder", () => {
  async function setup() {
    const ctx = await fixture();
    const sessionDir = mkdtempSync(join(tmpdir(), "kith-task-page-"));
    const outside = mkdtempSync(join(tmpdir(), "kith-task-page-out-"));
    dirs.push(sessionDir, outside);
    const caller: TaskPageCaller = {
      taskId: ctx.taskId,
      projectId: ctx.project.id,
      stepId: null,
      sessionDir,
      runtime: "codex",
      model: "fake-model",
      reasoning: null,
    };
    const submit = (input: unknown, who: TaskPageCaller = caller) =>
      taskPages(ctx.app).submitTaskPage(who, input);
    return { ctx, sessionDir, outside, caller, submit };
  }
  const refused = (reply: unknown, rule = "candidate") =>
    expect(reply).toMatchObject({ ok: false, problems: [{ rule }] });

  it("refuses names with .. or /, links, link folders, FIFOs, folders, hard links and large files", async () => {
    const { ctx, sessionDir, outside, submit } = await setup();
    const pagesDir = join(sessionDir, ".kith", "pages");
    for (const name of ["../x", "a/b", "..", "", "A", "x".repeat(49)])
      refused(await submit({ name, whatChanged: "x" }));
    // A page outside the folder, reached by `..` in the name: refused by the name rule above.
    writeFileSync(join(sessionDir, "x.html"), page("Outside"));
    refused(await submit({ name: "../../x", whatChanged: "x" }));

    // The file is a link: to a file outside, and to a file inside.
    mkdirSync(pagesDir, { recursive: true });
    writeFileSync(join(outside, "project.html"), page("Project file"));
    symlinkSync(join(outside, "project.html"), join(pagesDir, "out.html"));
    refused(await submit({ name: "out", whatChanged: "x" }));
    symlinkSync(join(sessionDir, "x.html"), join(pagesDir, "in.html"));
    refused(await submit({ name: "in", whatChanged: "x" }));

    // A FIFO (no hang) and a folder.
    execFileSync("mkfifo", [join(pagesDir, "fifo.html")]);
    refused(await submit({ name: "fifo", whatChanged: "x" }));
    mkdirSync(join(pagesDir, "folder.html"));
    refused(await submit({ name: "folder", whatChanged: "x" }));

    // A hard link (the same file lives elsewhere too).
    writeFileSync(join(sessionDir, "linked.html"), page("Linked"));
    linkSync(join(sessionDir, "linked.html"), join(pagesDir, "hard.html"));
    refused(await submit({ name: "hard", whatChanged: "x" }));

    // Larger than 10 MB.
    writePage(sessionDir, "big", page("Big", "x".repeat(10 * 1024 * 1024)));
    refused(await submit({ name: "big", whatChanged: "x" }), "size");

    // Nothing was published.
    expect(ctx.app.pages.repository.list().filter((p) => p.taskId === ctx.taskId)).toEqual([]);
  }, 60_000);

  it("refuses .kith or .kith/pages that is a link, inside the folder or out", async () => {
    const { sessionDir, outside, submit } = await setup();
    // .kith links to a folder outside holding pages/x.html.
    mkdirSync(join(outside, "pages"), { recursive: true });
    writeFileSync(join(outside, "pages", "x.html"), page("Outside"));
    symlinkSync(outside, join(sessionDir, ".kith"));
    refused(await submit({ name: "x", whatChanged: "x" }));
    // .kith links to a folder inside.
    unlinkSync(join(sessionDir, ".kith"));
    mkdirSync(join(sessionDir, "inside", "pages"), { recursive: true });
    writeFileSync(join(sessionDir, "inside", "pages", "x.html"), page("Inside"));
    symlinkSync(join(sessionDir, "inside"), join(sessionDir, ".kith"));
    refused(await submit({ name: "x", whatChanged: "x" }));
    // .kith is real, .kith/pages links inside.
    unlinkSync(join(sessionDir, ".kith"));
    mkdirSync(join(sessionDir, ".kith"));
    symlinkSync(join(sessionDir, "inside", "pages"), join(sessionDir, ".kith", "pages"));
    refused(await submit({ name: "x", whatChanged: "x" }));
    // Made real, it is published.
    rmSync(join(sessionDir, ".kith"), { recursive: true });
    writePage(sessionDir, "x", page("Real"));
    expect(await submit({ name: "x", whatChanged: "x" })).toMatchObject({ ok: true, version: 1 });
  }, 60_000);

  it("refuses the pageId of another task's page or of a page made in Pages", async () => {
    const { ctx, sessionDir, caller, submit } = await setup();
    writePage(sessionDir, "x", page("Mine"));
    const mine = await submit({ name: "x", whatChanged: "x" });
    expect(mine).toMatchObject({ ok: true });
    const other = await submit(
      { name: "x", whatChanged: "x" },
      { ...caller, taskId: await otherTask(ctx) },
    );
    expect(other).toMatchObject({ ok: true });
    const fromPages = ctx.app.pages.repository.create({
      title: "Made in Pages",
      projectId: ctx.project.id,
      runtime: "codex",
      model: "m",
      reasoning: null,
      folders: [],
    });
    writePage(sessionDir, "x", page("Mine, again"));
    for (const pageId of [(other as { pageId: string }).pageId, fromPages.id, "page_missing"]) {
      const reply = await submit({ pageId, name: "x", whatChanged: "x" });
      refused(reply);
      expect(JSON.stringify(reply)).toContain("is not this task's page");
    }
    expect(ctx.app.pages.versions(fromPages.id)).toEqual([]);
    expect(ctx.app.pages.versions((other as { pageId: string }).pageId)).toHaveLength(1);
  }, 60_000);

  it("two submits to the same page at once are two versions, in order", async () => {
    const { ctx, sessionDir, caller, submit } = await setup();
    writePage(sessionDir, "x", page("First"));
    const first = (await submit({ name: "x", whatChanged: "v1" })) as { pageId: string };
    // Two agents of the task, each in its own folder, submit the same page at once.
    const second = mkdtempSync(join(tmpdir(), "kith-task-page-"));
    dirs.push(second);
    writePage(sessionDir, "x", page("From one"));
    writePage(second, "x", page("From two"));
    const replies = await Promise.all([
      submit({ pageId: first.pageId, name: "x", whatChanged: "one" }),
      submit(
        { pageId: first.pageId, name: "x", whatChanged: "two" },
        { ...caller, sessionDir: second, stepId: "s2" },
      ),
    ]);
    expect(replies.map((reply) => (reply as { version: number }).version).sort()).toEqual([2, 3]);
    const versions = ctx.app.pages.versions(first.pageId);
    expect(versions.map((v) => v.n)).toEqual([1, 2, 3]);
    expect(
      versions
        .map((v) => v.summary.title)
        .slice(1)
        .sort(),
    ).toEqual(["From one", "From two"]);
  }, 60_000);
});

describe("reading the page file (page-store)", () => {
  it("a file that grows between its size check and the read is refused, without reading past the cap", async () => {
    const work = mkdtempSync(join(tmpdir(), "kith-grow-"));
    dirs.push(work);
    writePage(work, "x", page("Small"));
    const file = join(work, ".kith", "pages", "x.html");
    const max = 10 * 1024 * 1024;
    pageStoreHooks.afterStat = async () => {
      writeFileSync(file, Buffer.alloc(3 * max, 0x61), { flag: "a" });
    };
    // Every read of the candidate is counted: readCandidate must read through a bounded loop.
    const probe = await open(file, "r");
    const proto = Object.getPrototypeOf(probe) as {
      read: (...args: unknown[]) => Promise<{ bytesRead: number }>;
      readFile: (...args: unknown[]) => Promise<unknown>;
    };
    await probe.close();
    const { read: realRead, readFile: realReadFile } = proto;
    let total = 0;
    let readFileCalls = 0;
    proto.read = async function (this: unknown, ...args: unknown[]) {
      const result = await realRead.apply(this, args);
      total += result.bytesRead;
      return result;
    };
    proto.readFile = async function (this: unknown, ...args: unknown[]) {
      readFileCalls += 1;
      return realReadFile.apply(this, args);
    };
    try {
      const read = await readCandidate(work, file, { realParents: true });
      expect(read).toMatchObject({ refused: { ok: false, problems: [{ rule: "size" }] } });
    } finally {
      pageStoreHooks.afterStat = null;
      proto.read = realRead;
      proto.readFile = realReadFile;
    }
    expect(readFileCalls).toBe(0);
    expect(total).toBeGreaterThan(max);
    expect(total).toBeLessThanOrEqual(max + 1);
    // The bounded read itself stops at the cap plus one byte.
    const handle = await open(file, "r");
    try {
      let readBytes = 0;
      const read = handle.read.bind(handle);
      (handle as { read: unknown }).read = async (...args: Parameters<typeof handle.read>) => {
        const result = await read(...args);
        readBytes += result.bytesRead;
        return result;
      };
      expect(await readAtMost(handle, max)).toBeNull();
      expect(readBytes).toBeLessThanOrEqual(max + 1);
    } finally {
      await handle.close();
    }
  });

  it("the opened file must be exactly the expected name inside the folder", async () => {
    const work = mkdtempSync(join(tmpdir(), "kith-exact-"));
    dirs.push(work);
    writePage(work, "x", page("X"));
    writePage(work, "y", page("Y"));
    const real = realpathSync(work);
    const file = join(real, ".kith", "pages", "x.html");
    const handle = await open(file, "r");
    try {
      expect(await openedInside(handle, file, real, file)).toBe(true);
      // Inside the folder, but not the name Kith asked for (a swapped `.kith`).
      expect(await openedInside(handle, file, real, join(real, ".kith", "pages", "y.html"))).toBe(
        false,
      );
    } finally {
      await handle.close();
    }
  });
});

describe(".kith/ is kept out of Git before an agent can commit it", () => {
  const git = (cwd: string, ...args: string[]) => {
    try {
      return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };

  it("from the session's start, without any page command", async () => {
    let cwd = "";
    const ctx = await fixture({
      onLeadTurn: async () => {
        if (cwd) return;
        cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
        // Written and never submitted: `git add -A` must not pick it up.
        writePage(cwd, "draft", page("Draft"));
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(cwd).not.toBe("");
    expect(git(cwd, "check-ignore", ".kith/pages/draft.html")).toBe(".kith/pages/draft.html");
  });

  it("in Kith's worktree, the project's Git config is left as it was and the user's global ignore file still applies", async () => {
    let cwd = "";
    const ctx = await fixture({
      onLeadTurn: async () => {
        if (cwd) return;
        cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
        writePage(cwd, "draft", page("Draft"));
      },
    });
    const project = ctx.project.canonicalPath;
    const configBefore = readFileSync(join(project, ".git", "config"), "utf8");
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(realpathSync(cwd)).not.toBe(realpathSync(project));
    // The task's skills are there (the built-in ones), and `.kith/` with the page.
    expect(existsSync(join(cwd, ".agents", "skills"))).toBe(true);
    expect(readFileSync(join(project, ".git", "config"), "utf8")).toBe(configBefore);
    const gitDir = git(cwd, "rev-parse", "--absolute-git-dir");
    expect(existsSync(join(gitDir, "config.worktree"))).toBe(false);
    // The user's global ignore file keeps `.env` out of Git in Kith's worktree too.
    const home = mkdtempSync(join(tmpdir(), "kith-global-ignore-"));
    dirs.push(home);
    writeFileSync(join(home, "ignore"), ".env\n");
    writeFileSync(join(home, "gitconfig"), `[core]\n\texcludesFile = ${join(home, "ignore")}\n`);
    writeFileSync(join(cwd, ".env"), "SECRET=1\n");
    const userGit = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: join(home, "gitconfig") },
      }).trim();
    expect(userGit("check-ignore", ".env")).toBe(".env");
    expect(userGit("check-ignore", ".kith/pages/draft.html")).toBe(".kith/pages/draft.html");
    // Kith's files and the ignored `.env` stay out of Git (the agent's own work may show).
    expect(userGit("status", "--porcelain", "--untracked-files=all")).not.toMatch(
      /\.agents|\.kith|\.env/,
    );
  });

  it("first in submit_page, even when the submit is refused", async () => {
    const ctx = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "kith-task-pages-git-"));
    dirs.push(dir);
    execFileSync("git", ["-C", dir, "init", "-q"]);
    writePage(dir, "results", page("Results"));
    const caller: TaskPageCaller = {
      taskId: ctx.taskId,
      projectId: ctx.project.id,
      stepId: null,
      sessionDir: dir,
      runtime: "codex",
      model: "fake-model",
      reasoning: null,
    };
    const reply = await taskPages(ctx.app).submitTaskPage(caller, { name: "Bad Name" });
    expect(reply.ok).toBe(false);
    expect(git(dir, "check-ignore", ".kith/pages/results.html")).toBe(".kith/pages/results.html");
  });

  it("in place, only the repository's own exclude file: no Git config is changed", async () => {
    let cwd = "";
    const ctx = await fixture(
      {
        onLeadTurn: async () => {
          if (cwd) return;
          cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
          writePage(cwd, "draft", page("Draft"));
        },
      },
      { workspace: "project" },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const project = ctx.project.canonicalPath;
    expect(realpathSync(cwd)).toBe(realpathSync(project));
    expect(git(project, "config", "--get", "extensions.worktreeConfig")).toBe("");
    expect(git(project, "config", "--get-all", "core.excludesFile")).toBe("");
    expect(readFileSync(join(project, ".git", "info", "exclude"), "utf8").split("\n")).toContain(
      "/.kith",
    );
    expect(git(project, "check-ignore", ".kith/pages/draft.html")).toBe(".kith/pages/draft.html");
  });
});

describe("held secret versions are dropped", () => {
  const caller = (ctx: Awaited<ReturnType<typeof fixture>>, dir: string): TaskPageCaller => ({
    taskId: ctx.taskId,
    projectId: ctx.project.id,
    stepId: null,
    sessionDir: dir,
    runtime: "codex",
    model: "fake-model",
    reasoning: null,
  });
  const held = (pages: TaskPages) => (pages as unknown as { held: Map<string, unknown> }).held;
  /** Two refused submits of a page with a secret: Kith holds the version. */
  const hold = async (ctx: Awaited<ReturnType<typeof fixture>>, pageId?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "kith-task-pages-held-"));
    dirs.push(dir);
    writePage(dir, "results", page("Results", `token ${SECRET}`));
    for (let i = 0; i < 2; i += 1)
      await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
        name: "results",
        whatChanged: "With a token",
        ...(pageId ? { pageId } : {}),
      });
    return dir;
  };

  it("when the page is deleted", async () => {
    const ctx = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "kith-task-pages-held-"));
    dirs.push(dir);
    writePage(dir, "results", page("Results"));
    const first = await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
      name: "results",
      whatChanged: "First",
    });
    if (!first.ok) throw new Error("not published");
    await hold(ctx, first.pageId);
    expect(held(taskPages(ctx.app)).has(first.pageId)).toBe(true);
    const response = await fetch(`${ctx.origin}/api/pages/${first.pageId}`, { method: "DELETE" });
    expect(response.status).toBe(204);
    await expect.poll(() => held(taskPages(ctx.app)).size).toBe(0);
  });

  it("when the task's project (and so the task) is removed", async () => {
    const ctx = await fixture();
    await hold(ctx);
    expect(held(taskPages(ctx.app)).size).toBe(1);
    const response = await fetch(`${ctx.origin}/api/projects/${ctx.project.id}`, {
      method: "DELETE",
    });
    expect(response.status).toBeLessThan(300);
    await expect.poll(() => held(taskPages(ctx.app)).size).toBe(0);
  });

  it("when an answer finds nothing waiting any more", async () => {
    const ctx = await fixture();
    await hold(ctx);
    const [pageId] = [...held(taskPages(ctx.app)).keys()] as string[];
    // The flagged text is gone (as after a restart of the page's pending store).
    ctx.app.pages.forgetSecret(pageId!);
    await expect(taskPages(ctx.app).answer(ctx.taskId, pageId!, true)).rejects.toThrow(
      "no longer waiting",
    );
    expect(held(taskPages(ctx.app)).size).toBe(0);
  });
});

describe("libraries for a task's page", () => {
  it("the instructions list the libraries that are on, and a version records the ones it uses", async () => {
    const ctx = await fixture();
    const pages = taskPages(ctx.app);
    // The rules' list line for Mermaid (the page skills may name the marker too).
    const marker = 'write <script data-kith-lib="mermaid"></script> exactly as shown';
    expect(pages.pageInstructionsFor({ projectId: ctx.project.id }, "/w")).toContain(marker);
    // No request_library for task agents: that stays with page sessions.
    expect(pages.pageInstructionsFor({ projectId: ctx.project.id }, "/w")).not.toContain(
      "request_library",
    );
    ctx.app.pages.libraries.setEnabled("mermaid", false);
    expect(pages.pageInstructionsFor({ projectId: ctx.project.id }, "/w")).not.toContain(marker);

    const dir = mkdtempSync(join(tmpdir(), "kith-task-pages-libs-"));
    dirs.push(dir);
    writePage(
      dir,
      "chart",
      page("Chart").replace("</head>", '<script data-kith-lib="chartjs"></script></head>'),
    );
    const reply = await pages.submitTaskPage(
      {
        taskId: ctx.taskId,
        projectId: ctx.project.id,
        stepId: null,
        sessionDir: dir,
        runtime: "codex",
        model: "fake-model",
        reasoning: null,
      },
      { name: "chart", whatChanged: "A chart" },
    );
    if (!reply.ok) throw new Error(JSON.stringify(reply.problems));
    expect(
      ctx.app.pages.repository.versionLibraries(reply.pageId, 1)?.map((entry) => entry.id),
    ).toEqual(["chartjs"]);
  });
});

describe("preview_page in a task", () => {
  async function setup() {
    const renderer = new FakeRenderer();
    const ctx = await fixture({ pageRenderer: renderer });
    const sessionDir = mkdtempSync(join(tmpdir(), "kith-task-preview-"));
    const outside = mkdtempSync(join(tmpdir(), "kith-task-preview-out-"));
    dirs.push(sessionDir, outside);
    const caller: TaskPageCaller = {
      taskId: ctx.taskId,
      projectId: ctx.project.id,
      stepId: null,
      sessionDir,
      runtime: "codex",
      model: "fake-model",
      reasoning: null,
    };
    const preview = (input: unknown, who: TaskPageCaller = caller) =>
      taskPages(ctx.app).previewTaskPage(who, input);
    /** `runtime`'s fake-model reads images. */
    const seeing = (runtime: "codex" | "opencode") => {
      const installation = fakeInstallation(runtime);
      ctx.app.repos.saveRuntimeInstallation(runtime, {
        ...installation,
        models: [{ ...installation.models[0]!, id: "fake-model", supportsImages: true }],
      });
    };
    return { ctx, renderer, sessionDir, outside, caller, preview, seeing };
  }
  const refused = (reply: unknown) =>
    expect(reply).toMatchObject({ ok: false, problems: [{ rule: "candidate" }] });

  it("pageCommandInput knows preview_page", () => {
    expect(pageCommandInput({ preview_page: { name: "r" } })).toEqual({
      kind: "preview",
      input: { name: "r" },
    });
  });

  it("renders .kith/pages/<name>.html and makes no page or version", async () => {
    const { ctx, renderer, sessionDir, preview } = await setup();
    writePage(sessionDir, "r", page("Report"));
    expect(await preview({ name: "r" })).toMatchObject({ ok: true, versionMade: false });
    expect(renderer.requests).toHaveLength(1);
    expect(renderer.requests[0]!.html).toBe(page("Report"));
    expect(ctx.app.pages.repository.list().filter((p) => p.taskId === ctx.taskId)).toEqual([]);
  });

  it("a Codex agent whose model reads images gets two picture paths it can read", async () => {
    const { ctx, sessionDir, preview, seeing } = await setup();
    seeing("codex");
    writePage(sessionDir, "r", page("Report"));
    const reply = (await preview({ name: "r" })) as {
      ok: boolean;
      pictures: Array<{ what: string; path?: string }>;
      noPictures?: string;
    };
    expect(reply.ok).toBe(true);
    expect(reply.noPictures).toBeUndefined();
    expect(reply.pictures).toHaveLength(2);
    const dir = join(taskPageSkillsDir(ctx.app.config.dataDir, ctx.taskId), ".previews");
    for (const picture of reply.pictures) {
      expect(picture.path!.startsWith(`${dir}/`)).toBe(true);
      expect(readFileSync(picture.path!)).toEqual(FAKE_JPEG);
    }
    // page_instructions brings the copies up to date and leaves the pictures in place.
    await taskPages(ctx.app).instructions(
      { id: ctx.taskId, projectId: ctx.project.id },
      sessionDir,
    );
    for (const picture of reply.pictures) expect(existsSync(picture.path!)).toBe(true);
  });

  it("an OpenCode agent gets the report only", async () => {
    const { renderer, sessionDir, caller, preview, seeing } = await setup();
    seeing("opencode");
    writePage(sessionDir, "r", page("Report"));
    const reply = await preview({ name: "r" }, { ...caller, runtime: "opencode" });
    expect(reply).toMatchObject({ ok: true, pictures: [] });
    expect((reply as { noPictures?: string }).noPictures).toBeTruthy();
    expect(renderer.requests[0]!.pictures).toBeUndefined();
  });

  it("refuses names, links and other tasks' pages as submit does", async () => {
    const { ctx, renderer, sessionDir, outside, caller, preview } = await setup();
    refused(await preview({ name: "../x" }));
    refused(await preview({}));
    // .kith/pages is a link to a folder outside.
    mkdirSync(join(outside, "pages"), { recursive: true });
    writeFileSync(join(outside, "pages", "x.html"), page("Outside"));
    mkdirSync(join(sessionDir, ".kith"), { recursive: true });
    symlinkSync(join(outside, "pages"), join(sessionDir, ".kith", "pages"));
    refused(await preview({ name: "x" }));
    unlinkSync(join(sessionDir, ".kith", "pages"));
    // Another task's page.
    writePage(sessionDir, "x", page("Mine"));
    const other = await taskPages(ctx.app).submitTaskPage(
      { ...caller, taskId: await otherTask(ctx) },
      { name: "x", whatChanged: "other task" },
    );
    if (!other.ok) throw new Error(JSON.stringify(other.problems));
    const before = renderer.requests.length;
    refused(await preview({ name: "x", pageId: other.pageId }));
    expect(renderer.requests).toHaveLength(before);
  });

  it("stops after five previews of one page file; a successful submit resets it", async () => {
    const { ctx, renderer, sessionDir, caller, preview } = await setup();
    writePage(sessionDir, "r", page("Report"));
    for (let i = 0; i < 5; i += 1) expect(await preview({ name: "r" })).toMatchObject({ ok: true });
    expect(await preview({ name: "r" })).toMatchObject({
      ok: false,
      error:
        "You have previewed this page 5 times in this turn. Submit it, or end your turn and say what is left.",
    });
    expect(renderer.requests).toHaveLength(5);
    // Another page file has its own count.
    writePage(sessionDir, "s", page("Second"));
    expect(await preview({ name: "s" })).toMatchObject({ ok: true });
    // A submit of the file starts its count again.
    expect(
      await taskPages(ctx.app).submitTaskPage(caller, { name: "r", whatChanged: "First" }),
    ).toMatchObject({ ok: true, version: 1 });
    expect(await preview({ name: "r" })).toMatchObject({ ok: true });
  });

  it("a new session of the task starts the count again", async () => {
    const { ctx, sessionDir, outside, preview } = await setup();
    writePage(sessionDir, "r", page("Report"));
    for (let i = 0; i < 6; i += 1) await preview({ name: "r" });
    expect(await preview({ name: "r" })).toMatchObject({ ok: false });
    // Another folder's session leaves this count as it is.
    taskPages(ctx.app).resetPreviews(ctx.taskId, outside);
    expect(await preview({ name: "r" })).toMatchObject({ ok: false });
    taskPages(ctx.app).resetPreviews(ctx.taskId, sessionDir);
    expect(await preview({ name: "r" })).toMatchObject({ ok: true });
  });

  it("each session of a task starts its preview counts again", async () => {
    const calls: Array<[string, string]> = [];
    let leadCwd = "";
    const ctx = await fixture({
      onLeadTurn: async () => {
        leadCwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
      },
    });
    const pages = taskPages(ctx.app);
    const reset = pages.resetPreviews.bind(pages);
    pages.resetPreviews = (taskId, dir) => {
      calls.push([taskId, dir]);
      reset(taskId, dir);
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls).toContainEqual([ctx.taskId, leadCwd]);
  }, 60_000);

  it("a .kith that is a link is refused before anything is read", async () => {
    const { renderer, sessionDir, outside, preview } = await setup();
    mkdirSync(join(outside, "pages"), { recursive: true });
    writeFileSync(join(outside, "pages", "r.html"), page("Outside"));
    symlinkSync(outside, join(sessionDir, ".kith"));
    refused(await preview({ name: "r" }));
    expect(renderer.requests).toEqual([]);
  });
});

describe("a task's previews and submits after the task ended", () => {
  const provisional = (pages: TaskPages) =>
    (pages as unknown as { provisional: Map<string, unknown> }).provisional;
  async function setup() {
    const renderer = new FakeRenderer();
    const ctx = await fixture({ pageRenderer: renderer });
    const sessionDir = mkdtempSync(join(tmpdir(), "kith-task-ended-"));
    dirs.push(sessionDir);
    const installation = fakeInstallation("codex");
    ctx.app.repos.saveRuntimeInstallation("codex", {
      ...installation,
      models: [{ ...installation.models[0]!, id: "fake-model", supportsImages: true }],
    });
    const caller: TaskPageCaller = {
      taskId: ctx.taskId,
      projectId: ctx.project.id,
      stepId: null,
      sessionDir,
      runtime: "codex",
      model: "fake-model",
      reasoning: null,
    };
    let open!: () => void;
    renderer.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const end = async () => {
      const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/cancel`, {});
      expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
      expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("cancelled");
    };
    return { ctx, renderer, sessionDir, caller, open: () => open(), end };
  }

  it("a preview in flight when the task ends writes no pictures and leaves no folder of copies", async () => {
    const { ctx, renderer, sessionDir, caller, open, end } = await setup();
    writePage(sessionDir, "r", page("Report"));
    const previewing = taskPages(ctx.app).previewTaskPage(caller, { name: "r" });
    await until(() => renderer.requests.length === 1, 7000, "the render to start");
    await end();
    open();
    const reply = (await previewing) as { pictures?: unknown[] };
    expect(reply.pictures ?? []).toEqual([]);
    expect(existsSync(taskPageSkillsDir(ctx.app.config.dataDir, ctx.taskId))).toBe(false);
  });

  it("a submit in flight when the task ends is saved (its last page), and its new page's id is not kept", async () => {
    const { ctx, renderer, sessionDir, caller, open, end } = await setup();
    writePage(sessionDir, "r", page("Report"));
    const submitting = taskPages(ctx.app).submitTaskPage(caller, { name: "r", whatChanged: "x" });
    await until(() => renderer.requests.length === 1, 7000, "the render to start");
    await end();
    open();
    expect(await submitting).toMatchObject({ ok: true, version: 1 });
    expect(ctx.app.pages.repository.listByTask(ctx.taskId)).toHaveLength(1);
    expect(provisional(taskPages(ctx.app)).size).toBe(0);
  });

  it("a submit after the task ended is refused before anything is read", async () => {
    const { ctx, renderer, sessionDir, caller, open, end } = await setup();
    open();
    await end();
    writePage(sessionDir, "r", page("Report"));
    expect(
      await taskPages(ctx.app).submitTaskPage(caller, { name: "r", whatChanged: "x" }),
    ).toEqual({
      ok: false,
      problems: [{ rule: "candidate", message: "The task has ended.", section: null }],
    });
    expect(renderer.requests).toEqual([]);
  });

  it("a submit in flight when the task is removed saves nothing", async () => {
    const { ctx, renderer, sessionDir, caller, open } = await setup();
    writePage(sessionDir, "r", page("Report"));
    const submitting = taskPages(ctx.app).submitTaskPage(caller, { name: "r", whatChanged: "x" });
    await until(() => renderer.requests.length === 1, 7000, "the render to start");
    const removed = await fetch(`${ctx.origin}/api/projects/${ctx.project.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBeLessThan(300);
    await until(() => ctx.app.repos.getTask(ctx.taskId) === null, 7000, "the task to go");
    open();
    expect(await submitting).toEqual({
      ok: false,
      problems: [{ rule: "candidate", message: "The task was removed.", section: null }],
    });
    expect(ctx.app.pages.repository.listByTask(ctx.taskId)).toEqual([]);
  });

  it("a task's new pages' ids go when it ends, not only on a later submit", async () => {
    const { ctx, sessionDir, caller, open, end } = await setup();
    open();
    writePage(sessionDir, "r", page("Report"));
    expect(
      await taskPages(ctx.app).submitTaskPage(caller, { name: "r", whatChanged: "x" }),
    ).toMatchObject({ ok: true });
    expect(provisional(taskPages(ctx.app)).size).toBe(1);
    await end();
    expect(provisional(taskPages(ctx.app)).size).toBe(0);
  });
});

describe("a retry of a new page's first submit", () => {
  const caller = (ctx: Awaited<ReturnType<typeof fixture>>, dir: string): TaskPageCaller => ({
    taskId: ctx.taskId,
    projectId: ctx.project.id,
    stepId: null,
    sessionDir: dir,
    runtime: "codex",
    model: "fake-model",
    reasoning: null,
  });

  it("without pageId, within ten minutes, is the same page (the agent may never have heard the reply)", async () => {
    const ctx = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "kith-task-retry-"));
    dirs.push(dir);
    writePage(dir, "r", page("Report"));
    const first = await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
      name: "r",
      whatChanged: "First",
    });
    expect(first).toMatchObject({ ok: true, version: 1 });
    // The same file again: the same page and version, no second page.
    const again = await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
      name: "r",
      whatChanged: "First",
    });
    expect(again).toMatchObject({
      ok: true,
      version: 1,
      pageId: (first as { pageId: string }).pageId,
    });
    // Changed meanwhile: the next version of the same page.
    writePage(dir, "r", page("Report, again"));
    const changed = await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
      name: "r",
      whatChanged: "Second",
    });
    expect(changed).toMatchObject({
      ok: true,
      version: 2,
      pageId: (first as { pageId: string }).pageId,
    });
    expect(ctx.app.pages.repository.listByTask(ctx.taskId)).toHaveLength(1);
  });

  it("after ten minutes, a submit without pageId is a new page", async () => {
    const ctx = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "kith-task-retry-"));
    dirs.push(dir);
    writePage(dir, "r", page("Report"));
    const first = await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
      name: "r",
      whatChanged: "First",
    });
    expect(first).toMatchObject({ ok: true, version: 1 });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60_000 + 1);
    try {
      const later = await taskPages(ctx.app).submitTaskPage(caller(ctx, dir), {
        name: "r",
        whatChanged: "Another",
      });
      expect(later).toMatchObject({ ok: true, version: 1 });
      expect((later as { pageId: string }).pageId).not.toBe((first as { pageId: string }).pageId);
    } finally {
      clock.mockRestore();
    }
    expect(ctx.app.pages.repository.listByTask(ctx.taskId)).toHaveLength(2);
  });
});

import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

afterEach(cleanup);

interface CommitPreview {
  branch: string | null;
  blocked: string | null;
  files: Array<{ path: string; deleted: boolean; mixed: boolean }>;
  conflicts: Array<{ path: string; deleted: boolean }>;
  uncommitted: string[];
  message: string;
}

const lines = (...values: string[]) => `${values.join("\n")}\n`;

/** An in-place task in review, in a folder holding the user's own untracked, modified and staged
 * work. The agent edits notes.md, deletes gone.txt, writes result.txt, edits the last line of
 * mixed.txt (whose first line the user had changed) and the line of clash.txt the user had
 * changed too. */
async function reviewedTask() {
  const ctx = await fixture(
    {
      implement: (cwd) => {
        appendFileSync(join(cwd, "notes.md"), "agent edit\n");
        rmSync(join(cwd, "gone.txt"));
        writeFileSync(join(cwd, "mixed.txt"), lines("user 1", "2", "3", "4", "agent 5"));
        writeFileSync(join(cwd, "clash.txt"), lines("1", "agent 2", "3"));
      },
    },
    { workspace: "project" },
  );
  const folder = ctx.project.canonicalPath;
  const git = ctx.app.coordinator.workspace.git;
  writeFileSync(join(folder, "notes.md"), "committed notes\n");
  writeFileSync(join(folder, "gone.txt"), "committed, deleted by the agent\n");
  writeFileSync(join(folder, "mixed.txt"), lines("1", "2", "3", "4", "5"));
  writeFileSync(join(folder, "clash.txt"), lines("1", "2", "3"));
  await git.runOrThrow(folder, ["add", "-A"]);
  await git.runOrThrow(folder, ["commit", "-m", "Project files"]);
  writeFileSync(join(folder, "PLAN.md"), "the user's plan\n");
  appendFileSync(join(folder, "README.md"), "user edit\n");
  writeFileSync(join(folder, "staged.txt"), "staged by the user\n");
  await git.runOrThrow(folder, ["add", "staged.txt"]);
  writeFileSync(join(folder, "mixed.txt"), lines("user 1", "2", "3", "4", "5"));
  writeFileSync(join(folder, "clash.txt"), lines("1", "user 2", "3"));
  const status = await git.runOrThrow(folder, ["status", "--porcelain=v1"]);

  await ctx.app.coordinator.start(ctx.taskId);
  await finished(ctx.app, ctx.taskId);
  const preview = async () =>
    (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/commit-preview`)
    ).json()) as CommitPreview;
  const approve = (commit?: { message: string; choices?: Record<string, string> }) => {
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    return ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
      ...(commit ? { commit } : {}),
    });
  };
  const head = () => git.runOrThrow(folder, ["rev-parse", "HEAD"]);
  return { ...ctx, folder, git, status, preview, approve, head };
}

describe("Approve & commit for an in-place task", () => {
  it("commits only the task's edits, leaving the user's own work exactly as it was", async () => {
    const ctx = await reviewedTask();
    const { folder, git } = ctx;
    const preview = await ctx.preview();
    expect(preview).toEqual({
      branch: await git.runOrThrow(folder, ["branch", "--show-current"]),
      blocked: null,
      files: [
        { path: "gone.txt", deleted: true, mixed: false },
        { path: "mixed.txt", deleted: false, mixed: true },
        { path: "notes.md", deleted: false, mixed: false },
        { path: "result.txt", deleted: false, mixed: false },
      ],
      conflicts: [{ path: "clash.txt", deleted: false }],
      uncommitted: ["PLAN.md", "README.md", "staged.txt"],
      message: "Kith task: Workflow task",
    });

    // Every file whose edits cannot be separated needs a choice first.
    const before = await ctx.head();
    const undecided = await ctx.approve({ message: "Agent work" });
    expect(undecided.status).not.toBe(200);
    expect(JSON.stringify(undecided.body)).toContain("clash.txt");
    expect(await ctx.head()).toBe(before);

    const approved = await ctx.approve({
      message: "Agent work",
      choices: { "clash.txt": "leave" },
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const sha = await ctx.head();
    expect(await git.runOrThrow(folder, ["show", "--name-status", "--format=%s", "HEAD"])).toBe(
      "Agent work\n\nD\tgone.txt\nM\tmixed.txt\nM\tnotes.md\nA\tresult.txt",
    );
    // The mixed file's commit is HEAD plus the task's edit; the user's edit stays uncommitted.
    expect(await git.runOrThrow(folder, ["show", "HEAD:mixed.txt"])).toBe(
      lines("1", "2", "3", "4", "agent 5").trim(),
    );
    expect(readFileSync(join(folder, "mixed.txt"), "utf8")).toBe(
      lines("user 1", "2", "3", "4", "agent 5"),
    );
    expect(await git.runOrThrow(folder, ["diff", "mixed.txt"])).toContain("+user 1");
    expect(await git.runOrThrow(folder, ["diff", "mixed.txt"])).not.toContain("agent 5");
    // git status equals the one before the task: the task's changes are all committed or
    // (clash.txt) left out, the user's are untouched, the staged file still staged.
    expect(await git.runOrThrow(folder, ["status", "--porcelain=v1"])).toBe(ctx.status);
    expect(await git.runOrThrow(folder, ["diff", "--cached", "--name-only"])).toBe("staged.txt");

    const task = ctx.app.repos.getTask(ctx.taskId)!;
    expect(task.status).toBe("done");
    expect(task.completion).toMatchObject({ kind: "kept", commit: sha });
    const events = ctx.app.coordinator.events.listSince(0, { taskId: ctx.taskId });
    expect(events.some(({ type }) => type === "task.changes_kept")).toBe(true);
    expect(events.some(({ type }) => type === "task.merged")).toBe(false);
    expect(task.lastResultSummary).toBe(`Committed ${sha.slice(0, 7)}: 4 files`);
    expect(
      (await git.run(folder, ["rev-parse", "--verify", `refs/kith/baseline/${ctx.taskId}`])).code,
    ).not.toBe(0);
    const kinds: unknown[] = [];
    for (let page = ctx.app.coordinator.core.history(ctx.taskId, 0, 200); page.length; ) {
      kinds.push(...page.map((entry) => entry.kind));
      page = ctx.app.coordinator.core.history(ctx.taskId, page.at(-1)!.id as number, 200);
    }
    expect(kinds).toContain("in_place_changes_kept");
  });

  it("commits a file as it is when the user includes their own edits", async () => {
    const ctx = await reviewedTask();
    const approved = await ctx.approve({
      message: "Agent work",
      choices: { "clash.txt": "include" },
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await ctx.git.runOrThrow(ctx.folder, ["show", "HEAD:clash.txt"])).toBe(
      lines("1", "agent 2", "3").trim(),
    );
    expect(await ctx.git.runOrThrow(ctx.folder, ["status", "--porcelain=v1", "clash.txt"])).toBe(
      "",
    );
    expect(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary).toMatch(/: 5 files$/);
  });

  it("finishes without a commit when the task's changes are already committed", async () => {
    const ctx = await reviewedTask();
    await ctx.git.runOrThrow(ctx.folder, ["add", "-A", ":/"]);
    await ctx.git.runOrThrow(ctx.folder, ["commit", "-m", "by hand"]);
    const head = await ctx.head();
    const preview = await ctx.preview();
    expect(preview.files).toEqual([]);
    expect(preview.conflicts).toEqual([]);
    const approved = await ctx.approve({ message: "Agent work" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await ctx.head()).toBe(head);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("done");
  });

  it("refuses to commit a protected file changed after the task reached review", async () => {
    const ctx = await reviewedTask();
    writeFileSync(join(ctx.folder, ".mcp.json"), "{}\n");
    const head = await ctx.head();
    const refused = await ctx.approve({ message: "x", choices: { "clash.txt": "leave" } });
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.body)).toMatch(/won't commit \.mcp\.json/);
    expect(await ctx.head()).toBe(head);
  });

  it("refuses on a detached HEAD and during a merge", async () => {
    const ctx = await reviewedTask();
    const { folder, git } = ctx;
    await git.runOrThrow(folder, ["checkout", "--quiet", "--detach"]);
    expect((await ctx.preview()).blocked).toMatch(/detached HEAD/);
    const refused = await ctx.approve({ message: "x", choices: { "clash.txt": "leave" } });
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.body)).toMatch(/detached HEAD/);
    await git.runOrThrow(folder, ["checkout", "--quiet", "-"]);
    const head = await ctx.head();
    writeFileSync(
      join(await git.runOrThrow(folder, ["rev-parse", "--absolute-git-dir"]), "MERGE_HEAD"),
      `${head}\n`,
    );
    expect((await ctx.preview()).blocked).toMatch(/merge is in progress/);
    expect(
      (await ctx.approve({ message: "x", choices: { "clash.txt": "leave" } })).status,
    ).not.toBe(200);
    expect(await ctx.head()).toBe(head);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("awaiting_review");
  });

  it("refuses to commit when the task changed a hooks folder inside the project", async () => {
    const ctx = await fixture(
      {
        implement: (cwd) => {
          // The agent rewrites the project's pre-commit hook; committing would run it unsandboxed.
          writeFileSync(join(cwd, ".husky", "pre-commit"), "#!/bin/sh\ntouch agent-hook-ran\n");
          writeFileSync(join(cwd, "result.txt"), "task result\n");
        },
      },
      { workspace: "project" },
    );
    const folder = ctx.project.canonicalPath;
    const git = ctx.app.coordinator.workspace.git;
    mkdirSync(join(folder, ".husky"), { recursive: true });
    writeFileSync(join(folder, ".husky", "pre-commit"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(folder, ".husky", "pre-commit"), 0o755);
    await git.runOrThrow(folder, ["config", "core.hooksPath", ".husky"]);
    await git.runOrThrow(folder, ["add", "-A"]);
    await git.runOrThrow(folder, ["commit", "-m", "Project hooks"]);
    const head = await git.runOrThrow(folder, ["rev-parse", "HEAD"]);

    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const preview = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/commit-preview`)
    ).json()) as CommitPreview;
    expect(preview.blocked).toMatch(/changed your git hooks \(\.husky\/pre-commit\)/);

    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const refused = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
      commit: { message: "x", choices: {} },
    });
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.body)).toMatch(/git hooks/);
    // Nothing committed, the agent's hook never ran, and the task is still in review.
    expect(await git.runOrThrow(folder, ["rev-parse", "HEAD"])).toBe(head);
    expect(() => readFileSync(join(folder, "agent-hook-ran"))).toThrow();
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("awaiting_review");

    // Approving without committing still works; the user reviews the hook themselves.
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
    });
    expect(kept.status).toBe(200);
    expect(await git.runOrThrow(folder, ["rev-parse", "HEAD"])).toBe(head);
    expect(() => readFileSync(join(folder, "agent-hook-ran"))).toThrow();
  });

  it("runs the user's hooks and changes nothing when one fails", async () => {
    const ctx = await reviewedTask();
    const { folder, git } = ctx;
    const hooks = join(folder, "..", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, "pre-commit"),
      "#!/bin/sh\necho 'lint failed: notes.md' >&2\nexit 1\n",
    );
    chmodSync(join(hooks, "pre-commit"), 0o755);
    await git.runOrThrow(folder, ["config", "core.hooksPath", hooks]);
    const head = await ctx.head();
    const status = await git.runOrThrow(folder, ["status", "--porcelain=v1"]);
    const failed = await ctx.approve({ message: "x", choices: { "clash.txt": "leave" } });
    expect(failed.status).not.toBe(200);
    expect(JSON.stringify(failed.body)).toContain("lint failed: notes.md");
    expect(await ctx.head()).toBe(head);
    expect(await git.runOrThrow(folder, ["status", "--porcelain=v1"])).toBe(status);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("awaiting_review");
    expect(
      await git.runOrThrow(folder, ["rev-parse", "--verify", `refs/kith/baseline/${ctx.taskId}`]),
    ).toBeTruthy();
  });

  it("approves without committing", async () => {
    const ctx = await reviewedTask();
    const head = await ctx.head();
    const approved = await ctx.approve();
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await ctx.head()).toBe(head);
    expect(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary).toBe(
      "Changes left uncommitted in your folder",
    );
  });
});

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

/**
 * A worker task whose check rewrites a committed cache file (as Python does with __pycache__),
 * so the task's workspace has changes no step made when the next worker's result is merged.
 * `editReadme`: the check also edits a tracked source file there.
 */
async function task(editReadme = false, everywhere = false) {
  const ctx = await fixture({
    delegate: true,
    // Workers that run the tests while they work rewrite the cache in their own folders too.
    ...(everywhere
      ? {
          implement: (cwd: string) =>
            writeFileSync(join(cwd, "__pycache__", "a.pyc"), `rewritten in ${cwd}\n`),
        }
      : { dependencies: true }),
  });
  const git = ctx.app.coordinator.workspace.git;
  const folder = ctx.project.canonicalPath;
  mkdirSync(join(folder, "__pycache__"));
  writeFileSync(join(folder, "__pycache__", "a.pyc"), "committed by mistake\n");
  await git.runOrThrow(folder, ["add", "__pycache__/a.pyc"]);
  await git.runOrThrow(folder, ["commit", "-m", "Add bytecode"]);
  const project = ctx.app.repos.getProject(ctx.project.id)!;
  const check = project.verificationCommands[0]!;
  // Only in the task's own workspace (workers' folders sit under "-workers").
  const rewrite = `if(!process.cwd().includes('-workers')){fs.writeFileSync('__pycache__/a.pyc','rewritten by a check\\n');${editReadme ? "fs.writeFileSync('README.md','my own edit\\n');" : ""}}`;
  ctx.app.repos.updateProject(ctx.project.id, {
    verificationCommands: [
      { ...check, argv: [check.argv[0]!, "-e", `const fs=require('fs');${rewrite}`] },
    ],
  });
  const state = () => ctx.app.coordinator.workflows.get(ctx.taskId)!;
  const phase = () => ctx.app.coordinator.core.get(ctx.taskId)!.phase;
  const root = () => state().workspace!.path;
  const settle = () =>
    until(
      () =>
        ["awaiting_review", "needs_attention"].includes(phase()) &&
        !ctx.app.coordinator.isActive(ctx.taskId),
      15000,
    );
  const start = async () => {
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(
      state().blockerAction?.kind,
      JSON.stringify([
        phase(),
        state().blocker,
        ctx.app.coordinator.core
          .history(ctx.taskId, 0, 500)
          .map((e) => e.kind)
          .slice(-25),
      ]),
    ).toBe("workspace_changed");
  };
  return { ...ctx, git, state, phase, root, settle, start };
}

describe("unexpected workspace changes stop", () => {
  it("lists the changed files, ticks caches, and Stop tracking commits and goes on", async () => {
    const ctx = await task();
    await ctx.start();
    expect(ctx.phase(), JSON.stringify([ctx.state().blocker, ctx.state().completion])).toBe(
      "needs_attention",
    );
    expect(ctx.state().blockerAction, ctx.state().blocker ?? "").toMatchObject({
      kind: "workspace_changed",
      files: ["__pycache__/a.pyc"],
      preselected: ["__pycache__/a.pyc"],
    });
    expect(ctx.state().blocker).toContain("Your checks changed");

    await ctx.app.coordinator.answerBlocker(ctx.taskId, "untrack_files", ["__pycache__/a.pyc"]);
    await ctx.settle();
    expect(ctx.phase(), ctx.state().blocker ?? "").toBe("awaiting_review");
    const root = ctx.root();
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain("__pycache__/");
    // The local copy stays; Git no longer tracks it and the workspace is clean.
    expect(readFileSync(join(root, "__pycache__", "a.pyc"), "utf8")).toContain("rewritten");
    expect(await ctx.git.runOrThrow(root, ["ls-files", "__pycache__"])).toBe("");
    const log = await ctx.git.runOrThrow(root, ["log", "--format=%s"]);
    expect(log).toContain("Stop tracking __pycache__/a.pyc");
  });

  it("Undo restores the file as committed and goes on", async () => {
    const ctx = await task();
    await ctx.start();
    const history = () => ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((e) => e.kind);
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "restore_files", ["__pycache__/a.pyc"]);
    expect(history()).toContain("workspace_files_restored");
    // Restored right away (the check run after it rewrites it again: Undo is for one-offs).
    await ctx.settle();
    expect(ctx.phase(), ctx.state().blocker ?? "").not.toBe("running");
    const shown = await ctx.git.runOrThrow(ctx.root(), ["log", "--format=%s"]);
    expect(shown).not.toContain("Stop tracking");
  });

  it("refuses when a chosen file changed after the list was shown, and shows it again", async () => {
    const ctx = await task();
    await ctx.start();
    const shown = ctx.state().blockerAction!;
    writeFileSync(join(ctx.root(), "__pycache__", "a.pyc"), "edited after the preview\n");
    await expect(
      ctx.app.coordinator.answerBlocker(ctx.taskId, "restore_files", ["__pycache__/a.pyc"]),
    ).rejects.toThrow(/changed since you looked/);
    // Nothing was undone, and the stop now holds the new content.
    expect(readFileSync(join(ctx.root(), "__pycache__", "a.pyc"), "utf8")).toContain(
      "edited after the preview",
    );
    expect(ctx.phase()).toBe("needs_attention");
    expect(ctx.state().blockerAction!.contents).not.toEqual(shown.contents);
  });

  it("keeps other changed files and stays stopped on them", async () => {
    const ctx = await task(true);
    await ctx.start();
    expect(ctx.state().blockerAction?.files).toEqual(["README.md", "__pycache__/a.pyc"]);
    expect(ctx.state().blockerAction?.preselected).toEqual(["__pycache__/a.pyc"]);
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "untrack_files", ["__pycache__/a.pyc"]);
    await ctx.settle();
    expect(ctx.phase()).toBe("needs_attention");
    expect(ctx.state().blockerAction).toMatchObject({
      kind: "workspace_changed",
      files: ["README.md"],
    });
    expect(readFileSync(join(ctx.root(), "README.md"), "utf8")).toBe("my own edit\n");
  });

  it("rejects files that were not in the list", async () => {
    const ctx = await task();
    await ctx.start();
    await expect(
      ctx.app.coordinator.answerBlocker(ctx.taskId, "restore_files", ["README.md"]),
    ).rejects.toThrow(/Choose files from the stop's list/);
  });

  it("after Stop tracking, a worker that still changed those files merges without a conflict", async () => {
    // Each worker rewrote the cache while working: both results carry it.
    const ctx = await task(false, true);
    await ctx.start();
    expect(ctx.state().blockerAction?.kind).toBe("workspace_changed");
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "untrack_files", ["__pycache__/a.pyc"]);
    await ctx.settle();
    expect(ctx.phase(), ctx.state().blocker ?? "").toBe("awaiting_review");
    const kinds = ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((e) => e.kind);
    expect(kinds).not.toContain("integration_conflict");
    // The second worker's merge did conflict on the cache, and Kith kept it untracked.
    expect(kinds).toContain("untracked_files_kept");
    expect(await ctx.git.runOrThrow(ctx.root(), ["ls-files", "__pycache__"])).toBe("");
    expect(await ctx.git.runOrThrow(ctx.root(), ["status", "--porcelain"])).toBe("");
  });
});

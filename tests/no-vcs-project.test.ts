import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

afterEach(cleanup);

/** A project whose folder is not a Git repository: `initializeGit: false` leaves it plain. */
const noGit = { initializeGit: false, createInitialCommit: false } as const;

describe("a project that is not a Git repository", () => {
  it("runs a task in place without Git, and review keeps the files as they are", async () => {
    const ctx = await fixture(
      {
        implement: (cwd) => {
          writeFileSync(join(cwd, "notes.md"), "agent notes\n");
        },
      },
      { workspace: "project" },
      true,
      0,
      {},
      noGit,
    );
    const folder = ctx.project.canonicalPath;
    await ctx.app.coordinator.start(ctx.taskId);
    const context = await finished(ctx.app, ctx.taskId);

    // The task's workspace: in place, no VCS, no baseline or Git identity.
    expect(context.workspace).toMatchObject({
      kind: "project",
      vcs: "none",
      path: folder,
      branch: "",
      baseSha: "",
      baselineSha: "",
      commonDir: "",
    });
    // The agent's work is in the folder, and nothing was committed anywhere.
    expect(readFileSync(join(folder, "result.txt"), "utf8")).toBe("result\n");
    expect(readFileSync(join(folder, "notes.md"), "utf8")).toBe("agent notes\n");
    expect(existsSync(join(folder, ".git"))).toBe(false);
    // The agent was told the folder has no Git: edit files, do not run git commands.
    const instructions = (ctx.behavior.sessionInputs ?? []).map(
      (input) => input.developerInstructions ?? "",
    );
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions.every((text) => text.includes("not a Git repository"))).toBe(true);
    expect(instructions.every((text) => !text.includes("Commit your work with git"))).toBe(true);

    // In-place review: nothing to put back, and the folder cannot have "changed since checks".
    const review = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/in-place-review`)
    ).json()) as { changedSinceChecks: boolean; discard: { restore: string[] } };
    expect(review.changedSinceChecks).toBe(false);
    expect(review.discard.restore).toEqual([]);
    // The changeset cannot be listed without Git; the endpoint says so instead of failing.
    const changes = (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/diff`)).json()) as {
      files: unknown[];
      warnings: string[];
    };
    expect(changes.files).toEqual([]);
    expect(changes.warnings.join(" ")).toMatch(/not a Git repository/);

    // Keeping the task completes it: the files stay in the folder, no commit is made.
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const task = ctx.app.repos.getTask(ctx.taskId)!;
    expect(task.status).toBe("done");
    expect(task.completion).toMatchObject({ kind: "kept", commit: null });
    expect(readFileSync(join(folder, "result.txt"), "utf8")).toBe("result\n");
  });

  it("refuses an isolated workspace and a commit, saying Git is needed", async () => {
    const ctx = await fixture({}, { workspace: "project" }, true, 0, {}, noGit);
    const folder = ctx.project.canonicalPath;
    // A task asking for an isolated workspace is refused before it is created.
    const isolated = await ctx.call("/api/lead/tasks", {
      task: { projectId: ctx.project.id, title: "Isolated", prompt: "Try an isolated workspace" },
      policy: { leadAgentId: ctx.leadId, workspace: "isolated" },
    });
    expect(isolated.status).not.toBe(201);
    expect(JSON.stringify(isolated.body)).toMatch(/isolated workspace needs Git/);
    // Committing needs a repository there is not.
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const refused = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
      commit: { message: "x", choices: {} },
    });
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.body)).toMatch(/Committing needs Git/);
    expect(existsSync(join(folder, ".git"))).toBe(false);
  });

  it("runs delegated workers in the project folder, one at a time, and verifies their results", async () => {
    const ctx = await fixture({ delegate: true }, { workspace: "project" }, true, 0, {}, noGit);
    const folder = ctx.project.canonicalPath;
    await ctx.app.coordinator.start(ctx.taskId);
    const context = await finished(ctx.app, ctx.taskId, 30000);

    // Every worker's folder is the project folder itself: no worktrees, no branches, no SHAs.
    expect(context.workers.length).toBe(2);
    expect(context.workers.every((worker) => worker.worktreePath === folder)).toBe(true);
    expect(context.workers.every((worker) => worker.branch === null)).toBe(true);
    expect(context.workers.every((worker) => worker.inputSha === null)).toBe(true);
    // Both results are in the folder, integrated and verified (nothing was merged: there is
    // nothing to merge into).
    expect(readFileSync(join(folder, "result0.txt"), "utf8")).toBe("result\n");
    expect(readFileSync(join(folder, "result1.txt"), "utf8")).toBe("result\n");
    expect(context.workers.every((worker) => worker.integrationState === "verified")).toBe(true);
    // No diffs were recorded: without Git there is no baseline to diff against.
    expect(context.workers.every((worker) => worker.snapshot === null)).toBe(true);
    expect(existsSync(join(folder, ".git"))).toBe(false);

    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: ctx.app.coordinator.core.get(ctx.taskId)!.generation,
      revision: ctx.app.coordinator.core.get(ctx.taskId)!.revision,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("done");
  });
});

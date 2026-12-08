/**
 * Checks deliver nothing (design 2026-12-06, Kith_Harness-6ws): what a check leaves is
 * uncommitted, so it never stops the task and never merges. The live run of 2026-12-06 stopped
 * after every worker merge on the checks' own `__pycache__/` and committed `.pyc` files to main.
 * (A check that rewrites a tracked file still stops it: workspace-changes.test.ts.)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

afterEach(cleanup);

describe("a check that writes new files", () => {
  it("does not stop the task, and its files are not merged", async () => {
    const ctx = await fixture({ delegate: true, dependencies: true });
    const project = ctx.app.repos.getProject(ctx.project.id)!;
    const check = project.verificationCommands[0]!;
    // As `python -m unittest` does: bytecode beside the code, in every folder it runs in.
    const writeCache = `const fs=require('fs');fs.mkdirSync('__pycache__',{recursive:true});fs.writeFileSync('__pycache__/calc.cpython-314.pyc','bytecode '+Date.now());`;
    ctx.app.repos.updateProject(ctx.project.id, {
      verificationCommands: [{ ...check, argv: [check.argv[0]!, "-e", writeCache] }],
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase, state.blocker ?? "").toBe(
      "awaiting_review",
    );
    expect(state.blockerAction ?? null).toBeNull();
    // More than one worker was merged after a check ran (the stop came after each merge).
    expect(state.workers.filter((worker) => worker.integration?.state).length).toBeGreaterThan(1);
    const folder = ctx.project.canonicalPath;
    const destination = execFileSync("git", ["branch", "--show-current"], {
      cwd: folder,
      encoding: "utf8",
    }).trim();
    const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: folder, encoding: "utf8" });
    await ctx.app.review.merge(ctx.taskId, destination);
    const merged = execFileSync("git", ["diff", "--name-only", before.trim(), "HEAD"], {
      cwd: folder,
      encoding: "utf8",
    });
    expect(merged).not.toContain("__pycache__");
    expect(existsSync(join(folder, "__pycache__"))).toBe(false);
  });
});

describe("a file a check left where a worker's result brings one", () => {
  it("is set aside, kept on a ref, and the worker's file merges", async () => {
    let turns = 0;
    const ctx = await fixture({
      delegate: true,
      dependencies: true,
      onWorkerTurn: async (_text, cwd) => {
        // The second step makes the report the check writes too.
        if (++turns === 2) writeFileSync(join(cwd, "report.txt"), "the worker's report\n");
      },
    });
    const project = ctx.app.repos.getProject(ctx.project.id)!;
    const check = project.verificationCommands[0]!;
    // Only while there is none (once the worker's is merged, rewriting it would be a real stop).
    const writeReport = `const fs=require('fs');if(!process.cwd().includes('-workers')&&!fs.existsSync('report.txt'))fs.writeFileSync('report.txt','the check\\'s report\\n');`;
    ctx.app.repos.updateProject(ctx.project.id, {
      verificationCommands: [{ ...check, argv: [check.argv[0]!, "-e", writeReport] }],
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase, state.blocker ?? "").toBe(
      "awaiting_review",
    );
    const task = state.workspace!.path;
    const git = (args: string[]) => execFileSync("git", args, { cwd: task, encoding: "utf8" });
    expect(git(["show", "HEAD:report.txt"])).toBe("the worker's report\n");
    const aside = ctx.app.coordinator.core
      .history(ctx.taskId, 0, 1000)
      .find((event) => event.kind === "left_set_aside");
    expect(aside?.payload).toMatchObject({ paths: ["report.txt"] });
    const sha = (aside!.payload as { sha: string }).sha;
    expect(git(["show", `${sha}:report.txt`])).toBe("the check's report\n");
  });
});

describe("no sweep is left", () => {
  /** Every .ts file under `dir`. */
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
    });

  it('Kith never runs `git add -A` on a task\'s work (it only commits tracked changes, "add -u")', () => {
    const root = join(import.meta.dirname, "..", "apps", "server", "src");
    const files = [
      ...sources(join(root, "orchestration")),
      join(root, "services", "review-service.ts"),
    ];
    const sweeping = files.filter((file) =>
      /["']add["'],\s*["'](-A|--all|\.)["']/.test(readFileSync(file, "utf8")),
    );
    expect(sweeping).toEqual([]);
  });
});

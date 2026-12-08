/**
 * Produced files (foundations phase 3): what a task makes outside Git's tracking is found by
 * Kith, carried with a worker's result, and placed into the project when the user keeps it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  carryProduced,
  chosenFiles,
  ignoredFiles,
  placeProduced,
  sameContent,
  saveBaseline,
  sinceBaseline,
} from "../apps/server/src/orchestration/produced-files.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
const dir = mkdtempSync(join(tmpdir(), "kith-produced-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanup);

const git = {
  runOrThrow: async (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY }),
};
const repo = (name: string) => {
  const root = join(dir, name);
  mkdirSync(root);
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, ".gitignore"), "output/\n__pycache__/\n");
  return root;
};
const write = (root: string, path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

describe("produced files", () => {
  it("are the ignored files, without tool caches or protected files", async () => {
    const root = repo("r1");
    write(root, "output/report.md", "findings\n");
    write(root, "output/model.bin", "weights");
    write(root, "__pycache__/x.pyc", "cache");
    write(root, "tracked.txt", "not ignored");
    const { files } = await ignoredFiles(git, root);
    expect(files.map((file) => file.path).sort()).toEqual(["output/model.bin", "output/report.md"]);
    expect(files.find((file) => file.path === "output/model.bin")!.size).toBe(7);
  });

  it("leave out Kith's own .kith/ folder (task pages, saved by Kith)", async () => {
    const root = repo("r-kith");
    writeFileSync(join(root, ".gitignore"), "output/\n.kith\n");
    write(root, ".kith/pages/results.html", "<!doctype html>");
    write(root, "output/report.md", "findings\n");
    const { files } = await ignoredFiles(git, root);
    expect(files.map((file) => file.path)).toEqual(["output/report.md"]);
  });

  it("leave out the skill copies Kith put in .agents/skills, and list each file once", async () => {
    const root = repo("r-skills");
    // Kith's copy, kept out of Git the way Kith does it; and the user's own ignored skill.
    write(root, ".agents/skills/kith-planning/SKILL.md", "---\nname: kith-planning\n---\n");
    write(root, ".agents/skills/kith-planning/.kith-provisioned", "{}");
    write(root, ".agents/skills/kith-planning/.gitignore", "*\n");
    write(root, ".agents/skills/kith-planning/references/more.md", "more");
    write(root, ".agents/skills/mine/SKILL.md", "mine");
    write(root, ".git/info/exclude", "/.agents/skills/mine\n");
    write(root, "output/report.md", "findings\n");
    const { files } = await ignoredFiles(git, root);
    expect(files.map((file) => file.path).sort()).toEqual([
      ".agents/skills/mine/SKILL.md",
      "output/report.md",
    ]);
  });

  it("since a baseline: only what was added or changed", async () => {
    const root = repo("r2");
    write(root, "output/old.txt", "the user's");
    const baseline = join(dir, "baseline.json");
    saveBaseline(baseline, (await ignoredFiles(git, root)).files);
    write(root, "output/new.txt", "the task's");
    const after = sinceBaseline(baseline, (await ignoredFiles(git, root)).files);
    expect(after.map((file) => file.path)).toEqual(["output/new.txt"]);
  });

  it("are moved into the task's copy; a different file there is replaced and reported", async () => {
    const worker = repo("w");
    const task = repo("t");
    write(worker, "output/a.txt", "from the worker");
    write(worker, "output/b.txt", "same");
    write(task, "output/b.txt", "same");
    write(worker, "output/c.txt", "newer");
    write(task, "output/c.txt", "older");
    const { files } = await ignoredFiles(git, worker);
    const carried = carryProduced(worker, task, files);
    expect(carried.moved.sort()).toEqual(["output/a.txt", "output/c.txt"]);
    expect(carried.replaced).toEqual(["output/c.txt"]);
    expect(readFileSync(join(task, "output/c.txt"), "utf8")).toBe("newer");
    expect(existsSync(join(worker, "output/a.txt"))).toBe(false);
  });

  it("same size is not the same file: content decides", () => {
    const a = repo("s1");
    const b = repo("s2");
    write(a, "output/model.bin", "AAAAAAAA");
    write(b, "output/model.bin", "BBBBBBBB");
    write(a, "output/same.txt", "x");
    write(b, "output/same.txt", "x");
    expect(sameContent(join(a, "output/model.bin"), join(b, "output/model.bin"))).toBe(false);
    expect(sameContent(join(a, "output/same.txt"), join(b, "output/same.txt"))).toBe(true);
  });

  it("are placed into the project, never over a different file unless chosen", async () => {
    const task = repo("t2");
    const project = repo("p2");
    write(task, "output/new.txt", "new");
    write(task, "output/mine.txt", "the task's");
    write(project, "output/mine.txt", "the user's own");
    const { files } = await ignoredFiles(git, task);
    const pick = (...paths: string[]) => chosenFiles(files, paths);
    const kept = placeProduced(task, project, pick("output/new.txt", "output/mine.txt"), []);
    expect(kept).toEqual({ placed: ["output/new.txt"], skipped: ["output/mine.txt"], failed: [] });
    expect(readFileSync(join(project, "output/mine.txt"), "utf8")).toBe("the user's own");
    placeProduced(task, project, pick("output/mine.txt"), ["output/mine.txt"]);
    expect(readFileSync(join(project, "output/mine.txt"), "utf8")).toBe("the task's");
    // Never outside the project.
    const outside = { path: "../escape.txt", size: 1, mtimeMs: 0 };
    expect(placeProduced(task, project, [outside], []).placed).toEqual([]);
  });

  it("a whole folder is chosen by its path, less what is skipped", async () => {
    const task = repo("t3");
    write(task, "output/model/a.bin", "a");
    write(task, "output/model/b.bin", "b");
    write(task, "output/model/logs/run.txt", "log");
    write(task, "output/modelling.txt", "not inside output/model");
    const { files } = await ignoredFiles(git, task);
    const paths = (chosen: { path: string }[]) => chosen.map((file) => file.path).sort();
    expect(paths(chosenFiles(files, ["output/model"]))).toEqual([
      "output/model/a.bin",
      "output/model/b.bin",
      "output/model/logs/run.txt",
    ]);
    expect(paths(chosenFiles(files, ["output/model/"], ["output/model/logs"]))).toEqual([
      "output/model/a.bin",
      "output/model/b.bin",
    ]);
  });

  it("come along with a worker's result into the task's copy", async () => {
    const ctx = await fixture({
      delegate: true,
      implement: (cwd) => {
        writeFileSync(join(cwd, ".gitignore"), "out/\n");
        mkdirSync(join(cwd, "out"), { recursive: true });
        writeFileSync(join(cwd, "out", `report-${Math.random()}.md`), "findings\n");
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const carried = state.workers.filter((worker) => worker.produced?.files);
    expect(carried.length).toBeGreaterThan(0);
    const response = await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/produced`);
    const produced = (await response.json()) as {
      kind: string;
      files: { path: string; destination: string }[];
    };
    expect(produced.kind).toBe("worktree");
    expect(produced.files.some((file) => file.path.startsWith("out/report-"))).toBe(true);
    expect(produced.files.every((file) => file.destination === "new")).toBe(true);
  });

  it("in a direct-folder task, each worker's change and files land in the folder", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        implement: (cwd) => {
          writeFileSync(join(cwd, ".gitignore"), "out/\n");
          mkdirSync(join(cwd, "out"), { recursive: true });
          writeFileSync(join(cwd, "out", "report.md"), "findings\n");
        },
      },
      { workspace: "project" },
    );
    // The folder doesn't need to be clean for workers.
    writeFileSync(join(ctx.project.canonicalPath, "notes.txt"), "the user's own notes\n");
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.workers.map((worker) => worker.integrationState)).toEqual([
      "verified",
      "verified",
    ]);
    // Both workers' changes (each wrote its own file, and both the same .gitignore).
    expect(existsSync(join(ctx.project.canonicalPath, "result0.txt"))).toBe(true);
    expect(existsSync(join(ctx.project.canonicalPath, "result1.txt"))).toBe(true);
    // Nothing committed on the user's branch.
    expect(
      execFileSync("git", ["log", "--oneline"], {
        cwd: ctx.project.canonicalPath,
        encoding: "utf8",
      })
        .trim()
        .split("\n"),
    ).toHaveLength(1);
    expect(readFileSync(join(ctx.project.canonicalPath, "out", "report.md"), "utf8")).toBe(
      "findings\n",
    );
    expect(readFileSync(join(ctx.project.canonicalPath, "notes.txt"), "utf8")).toBe(
      "the user's own notes\n",
    );
    const produced = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/produced`)
    ).json()) as { kind: string; files: { path: string; destination: string }[] };
    expect(produced.files).toContainEqual(
      expect.objectContaining({ path: "out/report.md", destination: "here" }),
    );
  });

  it("in a direct-folder task, two workers changing the same lines: the second is a conflict", async () => {
    let count = 0;
    const ctx = await fixture(
      {
        delegate: true,
        implement: (cwd) => writeFileSync(join(cwd, "README.md"), `worker ${count++}'s line\n`),
      },
      { workspace: "project" },
    );
    const folder = ctx.project.canonicalPath;
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const conflicted = state.workers.find((worker) => worker.integrationState === "conflicted");
    expect(conflicted?.integration?.conflictFiles).toEqual(["README.md"]);
    // The folder keeps the first worker's change, untouched by the second.
    expect(readFileSync(join(folder, "README.md"), "utf8")).toMatch(/^worker \d's line\n$/);
  });

  it("a later step's worker is told where earlier steps' files are (Git doesn't carry them)", async () => {
    let made = false;
    const ctx = await fixture({
      delegate: true,
      dependencies: true,
      implement: (cwd) => {
        if (made) return;
        made = true;
        writeFileSync(join(cwd, ".gitignore"), "out/\n");
        mkdirSync(join(cwd, "out"), { recursive: true });
        writeFileSync(join(cwd, "out", "model.json"), "{}\n");
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const later = ctx.behavior.workerPrompts!.find((prompt) => prompt.includes("Build result1"))!;
    expect(later).toContain(
      `Files earlier steps made outside Git are in the task's copy at ${state.workspace!.path}`,
    );
    expect(later).toContain("out/model.json");
    // Only what the step made: not the skill copies Kith put in the task's copy.
    expect(later).toContain("not in your folder: out/model.json. Read them there");
  });
});

describe("the task's own folders", () => {
  it("every agent of a task may read its copy, its workers' folders and its jobs' logs", async () => {
    const { taskFolders } = await import("../apps/server/src/orchestration/workflow-store.js");
    const state = {
      workspace: { path: "/data/worktrees/p/task" },
      workers: [{ worktreePath: "/data/worktrees/p/task-workers/a" }, { worktreePath: null }],
      jobs: [{ folder: "/data/jobs/task/job-1" }],
    } as unknown as Parameters<typeof taskFolders>[0];
    expect(taskFolders(state)).toEqual([
      "/data/worktrees/p/task",
      "/data/worktrees/p/task-workers/a",
      "/data/jobs/task/job-1",
    ]);
  });
});

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { kithGitWrite } from "../apps/server/src/util/git-hooks.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";

const dirs: string[] = [];
afterEach(async () => {
  await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "pipe",
  }).toString();

/** A repository whose tracked .githooks (core.hooksPath) leave a mark when they run. */
function repoWithTrackedHooks(): { dir: string; marks: string } {
  const dir = mkdtempSync(join(tmpdir(), "kith-hooks-"));
  dirs.push(dir);
  const marks = join(dir, "..", `${dir.split("/").at(-1)}-marks`);
  dirs.push(marks);
  mkdirSync(marks);
  git(dir, ["init", "-q", "-b", "main"]);
  mkdirSync(join(dir, ".githooks"));
  for (const hook of [
    "pre-commit",
    "commit-msg",
    "pre-merge-commit",
    "post-merge",
    "post-commit",
  ]) {
    writeFileSync(join(dir, ".githooks", hook), `#!/bin/sh\ntouch "${marks}/${hook}"\n`);
    chmodSync(join(dir, ".githooks", hook), 0o755);
  }
  git(dir, ["config", "core.hooksPath", ".githooks"]);
  writeFileSync(join(dir, "a.txt"), "a");
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "base"]);
  return { dir, marks };
}

describe("Kith's own commits and merges and git hooks", () => {
  it.each([
    ["workspace", false],
    ["ask", false],
    ["full", true],
  ] as const)("at %s, hooks run: %s", (level, run) => {
    const { dir, marks } = repoWithTrackedHooks();
    writeFileSync(join(dir, "b.txt"), "b");
    git(dir, ["add", "-A"]);
    git(dir, kithGitWrite(level, ["commit", "-qm", "Kith task"]));
    expect(existsSync(join(marks, "pre-commit"))).toBe(run);
    expect(existsSync(join(marks, "commit-msg"))).toBe(run);

    git(dir, ["-c", "core.hooksPath=/dev/null", "checkout", "-qb", "side", "HEAD~1"]);
    writeFileSync(join(dir, "c.txt"), "c");
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "side"]);
    git(dir, ["-c", "core.hooksPath=/dev/null", "checkout", "-q", "main"]);
    git(dir, kithGitWrite(level, ["merge", "--no-ff", "-qm", "Integrate", "side"]));
    expect(existsSync(join(marks, "pre-merge-commit"))).toBe(run);
    expect(existsSync(join(marks, "post-merge"))).toBe(run);
  });

  it("reads a task's level from its run, else its project, else Ask", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-level-"));
    dirs.push(dir);
    const db = new Database(
      join(dir, "db.sqlite"),
      createLogger({ toStdout: false, level: "error" }),
    );
    const repos = new Repositories(db);
    const selection = {
      runtime: "codex" as const,
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    };
    const project = repos.createProject({
      name: "p",
      canonicalPath: dir,
      gitCommonDir: null,
      isGitRepo: false,
      baseRef: null,
      defaultSelection: selection,
      harnessInstructions: null,
    });
    repos.updateProject(project.id, { permissionLevel: "full" });
    const task = repos.createTask({
      projectId: project.id,
      title: "t",
      prompt: "p",
      acceptanceCriteria: null,
      baseRef: null,
      selection,
      priority: 2,
    });
    expect(repos.gitWriteLevel(task.id)).toBe("full");
    db.raw
      .prepare(
        "INSERT INTO orchestration_runs (task_id, policy_json, phase, generation, revision, created_at, updated_at) VALUES (?, ?, 'draft', 1, 1, 'x', 'x')",
      )
      .run(task.id, JSON.stringify({ permissionLevel: "workspace" }));
    expect(repos.gitWriteLevel(task.id)).toBe("workspace");
    expect(repos.gitWriteLevel("missing")).toBe("ask");
  });
});

describe("through Kith's real worktree, commit and merge paths", () => {
  it.each([
    ["workspace", false],
    ["full", true],
  ] as const)(
    "at %s, the project's tracked hooks run: %s",
    async (level, run) => {
      const ctx = await fixture({ delegate: true }, { permissionLevel: level });
      const repo = ctx.project.canonicalPath;
      const marks = mkdtempSync(join(tmpdir(), "kith-hook-marks-"));
      dirs.push(marks);
      mkdirSync(join(repo, ".githooks"));
      for (const hook of ["post-checkout", "pre-commit", "post-commit", "post-merge"]) {
        writeFileSync(join(repo, ".githooks", hook), `#!/bin/sh\ntouch "${marks}/${hook}"\n`);
        chmodSync(join(repo, ".githooks", hook), 0o755);
      }
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "tracked hooks"]);
      git(repo, ["config", "core.hooksPath", ".githooks"]);
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId);
      // Kith added worker worktrees and merged the work its agents committed (Kith makes no
      // commit of its own here, so only its checkout and merge hooks are Kith's).
      expect(state.workers.length).toBeGreaterThan(0);
      expect(
        state.workers.every((worker) =>
          ["merged", "verified"].includes(worker.integration?.state ?? ""),
        ),
      ).toBe(true);
      const ran = readdirSync(marks).sort();
      if (run) expect(ran).toEqual(["post-checkout", "post-merge"]);
      else expect(ran).toEqual([]);
    },
    30000,
  );
});

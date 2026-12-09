import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitService, gitSubcommand } from "../apps/server/src/services/git-service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("git worktree commands", () => {
  it("finds the subcommand past leading options", () => {
    expect(gitSubcommand(["worktree", "add", "x"])).toBe("worktree");
    expect(gitSubcommand(["-c", "core.hooksPath=/dev/null", "worktree", "add"])).toBe("worktree");
    expect(gitSubcommand(["-C", "/repo", "--no-pager", "status"])).toBe("status");
    expect(gitSubcommand(["--version"])).toBeNull();
  });

  it("many folders made at once from separate GitServices all succeed", async () => {
    const root = mkdtempSync(join(tmpdir(), "kith-worktree-queue-"));
    dirs.push(root);
    const repo = join(root, "repo");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "start",
    );
    // As a task's workers do: each with its own GitService, all at the same moment.
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        new GitService().run(repo, ["worktree", "add", "-b", `w${i}`, join(root, `w${i}`), "main"]),
      ),
    );
    expect(results.map((result) => [result.code, result.stderr.includes("fatal")])).toEqual(
      results.map(() => [0, false]),
    );
    for (let i = 0; i < 12; i++) expect(existsSync(join(root, `w${i}`, ".git"))).toBe(true);
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(13);
  });

  it("a failed worktree command does not hold up the next", async () => {
    const root = mkdtempSync(join(tmpdir(), "kith-worktree-queue-"));
    dirs.push(root);
    const service = new GitService();
    const failed = await service.run(root, ["worktree", "list"]);
    expect(failed.code).not.toBe(0);
    execFileSync("git", ["init", "-q", root]);
    expect((await service.run(root, ["worktree", "list"])).code).toBe(0);
  });
});

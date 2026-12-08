import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSessionGit,
  removeSessionGit,
  takeIn,
} from "../apps/server/src/orchestration/session-git.js";
import { prepareSandboxGit } from "../apps/server/src/sandbox/sandbox-git.js";
import { GitService } from "../apps/server/src/services/git-service.js";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const sh = (cwd: string, args: string[], env: NodeJS.ProcessEnv = ENV) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A repository with no .gitignore and the task's linked worktree on branch `task`. */
function world() {
  root = mkdtempSync(join(tmpdir(), "kith-session-git-"));
  const repo = join(root, "repo");
  const work = join(root, "work");
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# Calc\n");
  sh(repo, ["add", "-A"]);
  sh(repo, ["commit", "-qm", "init"]);
  sh(repo, ["worktree", "add", "-q", work, "-b", "task"]);
  return { repo, work, dir: join(root, "data", "session-git", "s1") };
}

function filesUnder(dir: string) {
  const out = new Map<string, number>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name);
      out.set(file, statSync(file).mtimeMs);
    }
  return out;
}

describe("a session's own Git folder", () => {
  it("takes in exactly what the agent committed, and nothing reaches the repository's .git", async () => {
    const { repo, work, dir } = world();
    const git = new GitService();
    const session = await createSessionGit(git, { dir, worktree: work });
    const before = filesUnder(join(repo, ".git"));

    // The agent: plain Git with the session's folder, as the sandbox's wrapper runs it.
    const agent = { ...ENV, GIT_DIR: dir, GIT_WORK_TREE: work };
    writeFileSync(join(work, "calc.py"), "def add(a, b):\n    return a + b\n");
    mkdirSync(join(work, "__pycache__"));
    writeFileSync(join(work, "__pycache__", "calc.cpython-314.pyc"), "junk");
    expect(sh(work, ["status", "--short"], agent)).toContain("?? calc.py");
    sh(work, ["add", "calc.py"], agent);
    sh(work, ["commit", "-qm", "Add add()"], agent);

    const changed = [...filesUnder(join(repo, ".git"))].filter(([f, t]) => before.get(f) !== t);
    expect(changed).toEqual([]);

    const taken = await takeIn(git, session, "w1", "workspace");
    expect(taken.kind).toBe("commits");
    if (taken.kind !== "commits") return;
    expect(taken.commits.map((c) => c.subject)).toEqual(["Add add()"]);
    expect(sh(work, ["show", "--name-only", "--format=", taken.head])).toBe("calc.py");
    // The caller moves the branch; what is left is exactly what was not committed.
    sh(work, ["reset", "-q", "--mixed", taken.head]);
    expect(sh(work, ["status", "--short", "--untracked-files=all"])).toBe(
      "?? __pycache__/calc.cpython-314.pyc",
    );
    removeSessionGit(session);
  });

  it("says when nothing was committed", async () => {
    const { work, dir } = world();
    const git = new GitService();
    const session = await createSessionGit(git, { dir, worktree: work });
    writeFileSync(join(work, "calc.py"), "x = 1\n");
    expect(await takeIn(git, session, "w1", "workspace")).toEqual({ kind: "none" });
  });

  it("refuses commits that do not start from the session's start", async () => {
    const { work, dir } = world();
    const git = new GitService();
    const session = await createSessionGit(git, { dir, worktree: work });
    const agent = { ...ENV, GIT_DIR: dir, GIT_WORK_TREE: work };
    sh(work, ["checkout", "-q", "--orphan", "other"], agent);
    writeFileSync(join(work, "x.txt"), "x\n");
    sh(work, ["add", "x.txt"], agent);
    sh(work, ["commit", "-qm", "unrelated"], agent);
    const taken = await takeIn(git, session, "w1", "workspace");
    expect(taken.kind).toBe("refused");
  });

  it("shows a continued attempt's uncommitted files as uncommitted", async () => {
    const { work, dir } = world();
    writeFileSync(join(work, "half.py"), "# started\n");
    writeFileSync(join(work, "README.md"), "# Calc, edited\n");
    const git = new GitService();
    await createSessionGit(git, { dir, worktree: work });
    const agent = { ...ENV, GIT_DIR: dir, GIT_WORK_TREE: work };
    expect(
      sh(work, ["status", "--porcelain"], agent)
        .split("\n")
        .map((l) => l.trim())
        .sort(),
    ).toEqual(["?? half.py", "M README.md"]);
  });
});

describe("the sandbox's git wrapper with a session Git folder", () => {
  it("commits in the task's folder go to the session's folder; a nested repository keeps its own", async () => {
    const { repo, work, dir } = world();
    const git = new GitService();
    await createSessionGit(git, { dir, worktree: work });
    const nested = join(work, "vendor", "lib");
    mkdirSync(nested, { recursive: true });
    sh(nested, ["init", "-q", "-b", "main"]);
    const base = join(root, "sbx");
    mkdirSync(base);
    const wrapper = prepareSandboxGit(
      base,
      { topLevel: work, excludes: "", release() {} },
      [],
      dir,
    );
    expect(wrapper.executable).not.toBeNull();
    const run = (cwd: string, args: string[]) =>
      execFileSync(wrapper.executable!, args, { cwd, env: ENV, encoding: "utf8" }).trim();
    const before = filesUnder(join(repo, ".git"));

    writeFileSync(join(work, "calc.py"), "x = 1\n");
    run(work, ["add", "calc.py"]);
    run(work, ["commit", "-qm", "Add calc"]);
    writeFileSync(join(nested, "lib.txt"), "lib\n");
    run(nested, ["add", "lib.txt"]);
    run(nested, ["commit", "-qm", "lib"]);

    expect([...filesUnder(join(repo, ".git"))].filter(([f, t]) => before.get(f) !== t)).toEqual([]);
    expect(sh(root, [`--git-dir=${dir}`, "log", "--format=%s", "-1"])).toBe("Add calc");
    expect(sh(nested, ["log", "--format=%s", "-1"])).toBe("lib");
  });
});

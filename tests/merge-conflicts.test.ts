import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitService } from "../apps/server/src/services/git-service.js";
import { predictConflicts } from "../apps/server/src/services/merge-conflicts.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "kith-conflicts-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "master");
  return { dir, git };
}

describe("predicting merge conflicts", () => {
  it("names the clashing lines of each side without touching the checkout", async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "tests.py"), "import x\n\n# tests\n");
    writeFileSync(join(dir, "other.py"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "task");
    writeFileSync(join(dir, "tests.py"), "import x\n\n# tests\ndef test_word_count(): pass\n");
    git("commit", "-qam", "task");
    git("checkout", "-q", "master");
    writeFileSync(join(dir, "tests.py"), "import x\n\n# tests\ndef test_version(): pass\n");
    writeFileSync(join(dir, "other.py"), "b\n");
    git("commit", "-qam", "master");
    const conflicts = await predictConflicts(new GitService(), dir, "master", "task");
    expect(conflicts).toEqual([
      {
        path: "tests.py",
        regions: [
          { line: 4, incoming: "def test_version(): pass", task: "def test_word_count(): pass" },
        ],
      },
    ]);
    // Nothing changed in the checkout: still on master, clean.
    expect(git("status", "--porcelain")).toBe("");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("master");
  });

  it("reports no conflicts when the branches change different lines", async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.py"), "1\n2\n3\n4\n5\n6\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "task");
    writeFileSync(join(dir, "a.py"), "1 task\n2\n3\n4\n5\n6\n");
    git("commit", "-qam", "task");
    git("checkout", "-q", "master");
    writeFileSync(join(dir, "a.py"), "1\n2\n3\n4\n5\n6 master\n");
    git("commit", "-qam", "master");
    expect(await predictConflicts(new GitService(), dir, "master", "task")).toEqual([]);
  });
});

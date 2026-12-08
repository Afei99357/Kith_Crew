/**
 * Kith refuses to start with a Git older than 2.38 (no `merge-tree --write-tree`, so every merge
 * failed: found on a Mac with Apple's Git 2.33), and says how to get a newer one.
 */
import { describe, expect, it } from "vitest";
import { checkGit, gitProblem, parseGitVersion } from "../apps/server/src/util/git-version.js";

describe("the Git version check", () => {
  it("reads Git's own line, Apple's included", () => {
    expect(parseGitVersion("git version 2.56.1")).toEqual({ major: 2, minor: 56 });
    expect(parseGitVersion("git version 2.33.0 (Apple Git-136)")).toEqual({ major: 2, minor: 33 });
    expect(parseGitVersion("git version 2.45.1.windows.1")).toEqual({ major: 2, minor: 45 });
    expect(parseGitVersion("something else")).toBeNull();
  });

  it("accepts 2.38 and newer", () => {
    for (const line of [
      "git version 2.38.0",
      "git version 2.39.5 (Apple Git-154)",
      "git version 3.0.0",
    ])
      expect(gitProblem(line, "linux")).toBeNull();
  });

  it("refuses an older Git and says how to update, per system", () => {
    const mac = gitProblem("git version 2.33.0 (Apple Git-136)", "darwin");
    expect(mac).toMatch(/^Kith needs Git 2\.38 or newer; this is Git 2\.33\./);
    expect(mac).toContain("brew install git");
    expect(mac).toContain("softwareupdate --list");
    const linux = gitProblem("git version 2.37.9", "linux");
    expect(linux).toMatch(/this is Git 2\.37\..*system's packages/);
    expect(linux).not.toContain("brew");
  });

  it("refuses when there is no git at all", () => {
    expect(gitProblem(null, "linux")).toMatch(
      /^Kith needs Git 2\.38 or newer, and no git was found\./,
    );
  });

  it("does not refuse a version line it can't read", () => {
    expect(gitProblem("git version unknown", "linux")).toBeNull();
  });

  it("passes with the Git this machine runs the tests with", async () => {
    expect(await checkGit()).toBeNull();
  });
});

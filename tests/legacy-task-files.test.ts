/**
 * A task that ran under an earlier Kith has Kith's files in its folder: skill copies in
 * `.agents/skills/` (marked), page drafts in `.kith/pages/`, and in the user's own checkout lines
 * in the exclude file. The next session takes out exactly those, moves the drafts to the agent's
 * drafts folder, and leaves everything else as it is.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanLegacyTaskFiles } from "../apps/server/src/services/legacy-task-files.js";
import { KITH_SKILL_MARKER } from "../apps/server/src/services/skills-service.js";

const root = mkdtempSync(join(tmpdir(), "kith-legacy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;

function checkout(): string {
  count += 1;
  const dir = join(root, `repo-${count}`);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", dir]);
  writeFileSync(join(dir, "README.md"), "hi\n");
  return dir;
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** A skill copy as an earlier Kith wrote it. */
function oldCopy(dir: string, name: string, createdDirs: string[]): void {
  write(dir, `.agents/skills/${name}/SKILL.md`, `---\nname: ${name}\n---\n`);
  write(dir, `.agents/skills/${name}/.gitignore`, "*\n");
  write(
    dir,
    `.agents/skills/${name}/${KITH_SKILL_MARKER}`,
    JSON.stringify({ owner: "s1", createdDirs }),
  );
}

describe("cleaning an earlier Kith's files out of a task's folder", () => {
  it("removes Kith's skill copies and the folders it made for them", async () => {
    const dir = checkout();
    oldCopy(dir, "kith-planning", [".agents", ".agents/skills"]);
    oldCopy(dir, "kith-prove-it", []);
    const removed = await cleanLegacyTaskFiles(dir, { inPlace: false, drafts: null });
    expect(removed.sort()).toEqual([
      ".agents/skills/kith-planning",
      ".agents/skills/kith-prove-it",
    ]);
    expect(readdirSync(dir).sort()).toEqual([".git", "README.md"]);
  });

  it("leaves the user's own skills, and the folders that hold them", async () => {
    const dir = checkout();
    oldCopy(dir, "kith-planning", [".agents", ".agents/skills"]);
    write(dir, ".agents/skills/mine/SKILL.md", "mine");
    write(dir, ".agents/other.txt", "mine");
    await cleanLegacyTaskFiles(dir, { inPlace: false, drafts: null });
    expect(readdirSync(join(dir, ".agents", "skills"))).toEqual(["mine"]);
    expect(readFileSync(join(dir, ".agents", "other.txt"), "utf8")).toBe("mine");
  });

  it("moves the drafts to the agent's drafts folder and removes .kith", async () => {
    const dir = checkout();
    const drafts = join(root, `drafts-${count}`);
    write(dir, ".kith/.gitignore", "*\n");
    write(dir, ".kith/pages/results.html", "<p>results</p>");
    write(dir, ".kith/pages/plan.html", "<p>plan</p>");
    mkdirSync(drafts);
    writeFileSync(join(drafts, "plan.html"), "<p>newer plan</p>");
    await cleanLegacyTaskFiles(dir, { inPlace: false, drafts });
    expect(existsSync(join(dir, ".kith"))).toBe(false);
    expect(readFileSync(join(drafts, "results.html"), "utf8")).toBe("<p>results</p>");
    // A draft already in the new folder is the newer one: kept.
    expect(readFileSync(join(drafts, "plan.html"), "utf8")).toBe("<p>newer plan</p>");
  });

  it("leaves a .kith that holds anything else, and never follows a link", async () => {
    const dir = checkout();
    const elsewhere = mkdtempSync(join(root, "elsewhere-"));
    write(elsewhere, "pages/x.html", "<p>not Kith's</p>");
    write(dir, ".kith/pages/a.html", "<p>a</p>");
    write(dir, ".kith/notes.md", "the user's");
    const drafts = join(root, `drafts-${count}`);
    await cleanLegacyTaskFiles(dir, { inPlace: false, drafts });
    expect(readdirSync(join(dir, ".kith"))).toEqual(["notes.md"]);
    // A .kith that is a link: nothing is read or removed through it.
    const linked = checkout();
    symlinkSync(elsewhere, join(linked, ".kith"));
    await cleanLegacyTaskFiles(linked, { inPlace: false, drafts });
    expect(readFileSync(join(elsewhere, "pages", "x.html"), "utf8")).toBe("<p>not Kith's</p>");
    // A skills folder that is a link: the same.
    const skillsLinked = checkout();
    oldCopy(elsewhere, "kith-planning", []);
    mkdirSync(join(skillsLinked, ".agents"));
    symlinkSync(join(elsewhere, ".agents", "skills"), join(skillsLinked, ".agents", "skills"));
    await cleanLegacyTaskFiles(skillsLinked, { inPlace: false, drafts: null });
    expect(existsSync(join(elsewhere, ".agents", "skills", "kith-planning", "SKILL.md"))).toBe(
      true,
    );
  });

  it("in the user's checkout, takes Kith's lines out of the exclude file and keeps the user's", async () => {
    const dir = checkout();
    const exclude = join(dir, ".git", "info", "exclude");
    writeFileSync(
      exclude,
      "# git ls-files --others --exclude-from=.git/info/exclude\n*.log\n/.agents/skills/kith-planning\n/.kith\n/build\n",
    );
    await cleanLegacyTaskFiles(dir, { inPlace: true, drafts: null });
    expect(readFileSync(exclude, "utf8")).toBe(
      "# git ls-files --others --exclude-from=.git/info/exclude\n*.log\n/build\n",
    );
    // A worktree's session leaves the repository's exclude file alone.
    writeFileSync(exclude, "/.kith\n");
    await cleanLegacyTaskFiles(dir, { inPlace: false, drafts: null });
    expect(readFileSync(exclude, "utf8")).toBe("/.kith\n");
  });

  it("a folder with nothing of Kith's is left exactly as it was", async () => {
    const dir = checkout();
    const exclude = join(dir, ".git", "info", "exclude");
    const before = readFileSync(exclude, "utf8");
    expect(await cleanLegacyTaskFiles(dir, { inPlace: true, drafts: null })).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual([".git", "README.md"]);
    expect(readFileSync(exclude, "utf8")).toBe(before);
  });
});

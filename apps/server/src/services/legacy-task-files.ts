import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runCommand } from "../util/process.js";
import { KITH_SKILL_MARKER } from "./skills-service.js";

/**
 * An earlier Kith wrote its own files into a task's working folder: copies of the task's skills
 * in `.agents/skills/<name>/` (each with Kith's mark and a `.gitignore` of `*`), page drafts in
 * `.kith/pages/`, and in the user's own checkout lines in the repository's exclude file for both.
 * Kith now keeps all of them in its data folder. At each session's start this takes out what an
 * earlier Kith left in the folder; once nothing is left it does nothing.
 *
 * Only Kith's: a skill folder without Kith's mark, a `.kith` that holds anything else, a link
 * and every other line of the exclude file are left as they are.
 */
export async function cleanLegacyTaskFiles(
  folder: string,
  options: {
    /** The folder is the user's own checkout (an in-place task): its exclude file had lines. */
    inPlace: boolean;
    /** Where this session's agent now writes its drafts: leftover drafts are moved there. */
    drafts: string | null;
  },
): Promise<string[]> {
  const removed = [...removeSkillCopies(folder), ...moveDrafts(folder, options.drafts)];
  if (options.inPlace) await removeExcludeLines(folder);
  return removed;
}

const SKILLS = join(".agents", "skills");

function isRealFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Kith's marked skill copies, then `.agents/skills` and `.agents` when Kith made them and they are empty. */
function removeSkillCopies(folder: string): string[] {
  const root = join(folder, SKILLS);
  if (!isRealFolder(join(folder, ".agents")) || !isRealFolder(root)) return [];
  const removed: string[] = [];
  const createdDirs = new Set<string>();
  for (const name of readdirSync(root).sort()) {
    const copy = join(root, name);
    if (!isRealFolder(copy) || !existsSync(join(copy, KITH_SKILL_MARKER))) continue;
    for (const dir of markerDirs(copy)) createdDirs.add(dir);
    // Its `.gitignore` last: Git never sees the copy's files while they go.
    for (const entry of readdirSync(copy))
      if (entry !== ".gitignore") rmSync(join(copy, entry), { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
    removed.push(join(SKILLS, name));
  }
  if (removed.length === 0) return removed;
  for (const dir of [SKILLS, ".agents"]) {
    if (!createdDirs.has(dir)) continue;
    try {
      if (readdirSync(join(folder, dir)).length === 0)
        rmSync(join(folder, dir), { recursive: true });
    } catch {
      // already gone
    }
  }
  return removed;
}

/** The folders Kith created for a copy, as its mark recorded them. */
function markerDirs(copy: string): string[] {
  try {
    const value = JSON.parse(readFileSync(join(copy, KITH_SKILL_MARKER), "utf8")) as {
      createdDirs?: unknown;
    };
    return Array.isArray(value.createdDirs)
      ? value.createdDirs.filter((dir): dir is string => typeof dir === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * The drafts in `.kith/pages/` (regular `.html` files) go to the agent's drafts folder, unless a
 * draft of that name is there already; then `.kith/pages` and `.kith` go if nothing else is in
 * them (Kith's `.gitignore` of `*` in `.kith` aside).
 */
function moveDrafts(folder: string, drafts: string | null): string[] {
  const kith = join(folder, ".kith");
  const pages = join(kith, "pages");
  if (!isRealFolder(kith)) return [];
  const removed: string[] = [];
  if (isRealFolder(pages)) {
    for (const name of readdirSync(pages)) {
      const file = join(pages, name);
      const stat = lstatSync(file);
      if (!stat.isFile() || !name.endsWith(".html")) continue;
      if (drafts) {
        mkdirSync(drafts, { recursive: true, mode: 0o700 });
        const target = join(drafts, name);
        if (!existsSync(target)) copyFileSync(file, target);
      }
      rmSync(file, { force: true });
      removed.push(join(".kith", "pages", name));
    }
    removeIfEmpty(pages);
  }
  const ignore = join(kith, ".gitignore");
  const left = readdirSync(kith);
  if (
    left.length === 1 &&
    left[0] === ".gitignore" &&
    lstatSync(ignore).isFile() &&
    readFileSync(ignore, "utf8") === "*\n"
  )
    rmSync(ignore, { force: true });
  if (removeIfEmpty(kith)) removed.push(".kith");
  return removed;
}

function removeIfEmpty(dir: string): boolean {
  try {
    if (readdirSync(dir).length > 0) return false;
    rmSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/** The exclude-file lines an earlier Kith added: `/.kith` and `/.agents/skills/<name>`. */
const KITH_EXCLUDE_LINE = /^\/(\.kith|\.agents\/skills\/[a-z0-9][a-z0-9-]{1,63})$/;

/** Takes Kith's lines out of the checkout's exclude file; every other line stays as it was. */
async function removeExcludeLines(folder: string): Promise<void> {
  const common = await runCommand("git", ["-C", folder, "rev-parse", "--git-common-dir"]);
  if (common.code !== 0) return;
  const file = join(resolve(folder, common.stdout.trim()), "info", "exclude");
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return;
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const kept = lines.filter((line) => !KITH_EXCLUDE_LINE.test(line));
  if (kept.length !== lines.length) writeFileSync(file, kept.join("\n"));
}

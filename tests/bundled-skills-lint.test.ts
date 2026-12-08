/**
 * The skills that come with Kith stay inside Kith's rules: none tells an agent to do what Kith
 * does itself (worktrees, merging, committing, pull requests) or to delegate, and the six role
 * skills speak Kith's actions and formats.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUNDLED_SKILLS, skillRolesOf } from "../apps/server/src/services/skills-service.js";

const ROLE_SKILLS = {
  "kith-planning": ["lead"],
  "kith-reviewing": ["lead"],
  "kith-test-first": ["worker"],
  "kith-root-cause": ["worker"],
  "kith-prove-it": ["lead", "worker"],
  "kith-research": ["helper"],
} as const;
const ADAPTED = [
  "kith-planning",
  "kith-reviewing",
  "kith-test-first",
  "kith-root-cause",
  "kith-prove-it",
];
/** Instructions no bundled skill may give: Kith does these, or they break its flow. */
const FORBIDDEN_INSTRUCTIONS = [
  /git\s+(worktree|merge|commit|push|rebase|checkout\s+-b)/i,
  /\bcreate (a |the )?worktree/i,
  /\b(commit|merge) (your|the|these|all) (work|changes|code)/i,
  /\bpull request/i,
  /\bopen (a )?PR\b/i,
  /\bsub-?agents?\b/i,
  /\bdispatch/i,
  /human partner/i,
  /\bSkill tool\b/i,
];
/** Words the role skills avoid altogether (the page skills use "merged" and "commit" in other senses). */
const FORBIDDEN_WORDS =
  /\b(worktrees?|merg(e|es|ed|ing)|commit(s|ted|ting)?|pull requests?|PRs?|subagents?)\b/i;

const read = (path: string) => readFileSync(path, "utf8");
const skillMd = (name: string) => join(BUNDLED_SKILLS, name, "SKILL.md");
/** A SKILL.md without its frontmatter. */
const bodyOf = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, "");

function everyMarkdownFileUnder(root: string): string[] {
  return readdirSync(root, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("the skills that come with Kith", () => {
  it("no bundled skill gives an instruction Kith forbids", () => {
    const files = everyMarkdownFileUnder(BUNDLED_SKILLS);
    expect(files.length).toBeGreaterThan(6);
    for (const file of files)
      for (const pattern of FORBIDDEN_INSTRUCTIONS)
        expect(pattern.test(read(file)), `${file}: ${pattern}`).toBe(false);
  });

  it("the role skills avoid Git and delegation words altogether", () => {
    for (const name of Object.keys(ROLE_SKILLS))
      expect(read(skillMd(name)).match(FORBIDDEN_WORDS)?.[0] ?? null, name).toBeNull();
  });

  it("each role skill names its roles, its folder, and is short", () => {
    for (const [name, roles] of Object.entries(ROLE_SKILLS)) {
      const text = read(skillMd(name));
      expect(skillRolesOf(text), name).toEqual(roles);
      expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
      expect(text.split("\n").length, name).toBeLessThanOrEqual(70);
    }
  });

  it("each says Kith's rules come first, near its top", () => {
    for (const name of Object.keys(ROLE_SKILLS))
      expect(
        bodyOf(read(skillMd(name)))
          .split("\n")
          .slice(0, 8)
          .join("\n"),
        name,
      ).toContain("Kith's rules and the task's instructions come first.");
  });

  it("the adapted ones credit Superpowers and carry the MIT licence; the notice lists them", () => {
    const notice = read(join(BUNDLED_SKILLS, "THIRD_PARTY_NOTICES.md"));
    for (const name of ADAPTED) {
      expect(read(skillMd(name))).toContain("Adapted from Superpowers by Jesse Vincent (MIT)");
      expect(read(join(BUNDLED_SKILLS, name, "LICENSE"))).toContain(
        "Copyright (c) 2025 Jesse Vincent",
      );
      expect(notice).toContain(name);
    }
    expect(notice).toContain("Permission is hereby granted, free of charge");
  });

  it("the lead's skills speak Kith's actions; the worker's speak its report", () => {
    const planning = read(skillMd("kith-planning"));
    for (const word of ["propose_work", "update_plan", "dependsOn", "request_human"])
      expect(planning).toContain(word);
    expect(planning).not.toMatch(/plan file|Markdown plan|docs\/plans/i);
    // The lead asks the user through the plan's questions; request_human is for blockers only.
    expect(planning).not.toContain("request_human (blocker");
    expect(planning).toContain("questions");
    expect(planning).toContain("[pq1]");
    const reviewing = read(skillMd("kith-reviewing"));
    for (const word of ["review_result", "repair", "startOver", "propose_complete"])
      expect(reviewing).toContain(word);
    const prove = read(skillMd("kith-prove-it"));
    expect(prove).toContain('"not checked: ');
    // One form of "not checked" wherever the role skills spell it out.
    for (const name of ["kith-planning", "kith-reviewing", "kith-prove-it"])
      expect(read(skillMd(name)).match(/"not checked: [^"]*"/g), name).toEqual([
        '"not checked: <what> - <why>"',
      ]);
    expect(planning).not.toMatch(/^## Scope$/m);
    expect(prove).toContain('"skipped"');
    expect(read(skillMd("kith-research"))).toContain("sources");
  });
});

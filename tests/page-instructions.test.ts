/**
 * Kith's instructions to an agent that makes a page come from one builder, for a page session
 * and for a task agent: the same page rules and the same skills text, every chosen skill's
 * SKILL.md pasted, and a skill's folder named only when it has references.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPage } from "../apps/server/src/pages/page-check.js";
import {
  type PageAgent,
  type PageSkillText,
  pageContract,
  pageInstructions,
} from "../apps/server/src/pages/page-instructions.js";
import { PAGE_LIBRARIES } from "../apps/server/src/pages/page-libraries.js";
import { skillTextAt } from "../apps/server/src/services/skills-service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const libraries = PAGE_LIBRARIES;
const page: PageAgent = { kind: "page", workFile: "page.html" };
const task: PageAgent = { kind: "task", folder: "/w/.kith/pages" };
const build = (agent: PageAgent, skills: PageSkillText[] = []) =>
  pageInstructions({ agent, libraries, skills });

const BEFORE_FIRST =
  "- Before the first version, ask at most two questions, and only when different plausible readings would materially change the page or essential information is missing. Otherwise make the page without asking.";
const FOLLOW_QUESTION =
  '- When your answer to a question changes or materially extends the page\'s explanation, evidence, recommendation or plan, it goes on the page (a new or changed part, with a picture when it helps) and briefly in the Chat. A conversational or incidental answer ("how long did that take?") goes in the Chat only, without submitting. When the user asks for an answer without changing the page, give it without submitting.';
const CHANGING = [
  "- A comment on a part changes that part.",
  "- A new question or a change of direction goes back to the design step: add a part, or reshape the page when its shape no longer fits. Sections that stay keep their ids.",
  "- Every turn that changes the page starts from the same design step as the first one.",
];

describe("pageContract", () => {
  const text = pageContract(libraries);

  it("the contract has eight rules, and says that 6 to 8 need Chromium", () => {
    expect(text).toContain(
      "Kith checks rules 1 to 5 on every version, and rules 6 to 8 whenever it has its browser (Chromium); it refuses a page that breaks one.",
    );
    expect(text).toContain("Everything else you are told about pages is advice.");
    const lines = text.split("\n");
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8])
      expect(lines.some((l) => l.startsWith(`${n}.`))).toBe(true);
    expect(lines.some((l) => l.startsWith("9."))).toBe(false);
    expect(text.indexOf("6. The page does not scroll sideways")).toBeGreaterThan(
      text.indexOf("is written by hand."),
    );
    expect(text.indexOf("8. The page's scripts run")).toBeLessThan(
      text.indexOf("Kith does not check these"),
    );
    expect(text).toContain(
      "words of more than 32 characters, such as addresses or hashes, do not count",
    );
  });

  it("the contract names no class and no styles", () => {
    expect(text).not.toContain("table-wrap");
    expect(text).not.toMatch(/template/i);
    expect(text).not.toContain("keep its styles");
  });

  it("the summary rule has no kind", () => {
    expect(text).not.toContain('"kind"');
    expect(text).not.toContain("kind is one of");
  });

  it("the summary rule's example passes Kith's own check", () => {
    const example = /<script type="application\/json" id="kith-page">(.*)<\/script>/.exec(
      text,
    )![1]!;
    const summary = JSON.parse(example) as { sections: string[] };
    const sections = summary.sections
      .map((id) => `<section id="${id}"><h2>${id}</h2><p>Text.</p></section>`)
      .join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Plan</title></head><body><script type="application/json" id="kith-page">${example}</script>${sections}</body></html>`;
    const check = checkPage(html, { knownSecrets: [] });
    expect(check.ok ? [] : check.problems).toEqual([]);
    expect(text).toContain(
      "each entry names a section listed in sections, or null for the whole page.",
    );
  });

  it("what Kith relies on is listed apart from what it checks", () => {
    const apart = text.indexOf("Kith does not check these");
    expect(apart).toBeGreaterThan(text.indexOf("5. Libraries only"));
    const after = text.slice(apart);
    expect(after).toContain("A section keeps its id across versions.");
    expect(after).toContain('hidden attribute or aria-hidden="true"');
  });
});

describe("following up on a page", () => {
  it("both agents get the rules for changing a page", () => {
    for (const text of [build(page), build(task)]) {
      expect(text).toContain(`Changing a page that has a version:\n${CHANGING.join("\n")}`);
    }
  });

  it("a page session answers a question about the subject on the page", () => {
    const text = build(page);
    expect(text).toContain(FOLLOW_QUESTION);
    expect(text).toContain(BEFORE_FIRST);
    expect(text).not.toMatch(/answer without submitting\.$/m);
    expect(text).not.toContain("leave the rest as it is");
  });
});

describe("pageInstructions", () => {
  it("only a task agent is told not to stop and ask the user", () => {
    const sentence =
      "In a task, don't stop to ask the user: state your assumptions on the page, or leave a real decision to the lead as an open question (openQuestions in the summary).";
    expect(build(task)).toContain(`something to try). ${sentence}`);
    expect(build(page)).not.toContain("In a task, don't stop to ask");
  });

  it("each agent is told to preview once before it submits", () => {
    const bullet =
      '- Before you submit, call the preview_page tool with {"file": "page.html"} once: Kith renders the page at 360 px and 1200 px wide, light and dark, and replies with what it measured (sideways scroll, words split in table cells, script errors, text cut off, empty charts) and, for a model that sees images, pictures of the page. It makes no version. Fix what it shows, then submit.';
    expect(build(page)).toContain(`Submitting:\n${bullet}\n- Changing page.html shows nothing`);
    expect(build(task)).not.toContain("preview_page tool");
    const taskBullet =
      '- Before you submit, send {"kind":"preview_page","name":"<name>"} once: Kith renders /w/.kith/pages/<name>.html at 360 px and 1200 px wide, light and dark, and answers with what it measured (sideways scroll, words split in table cells, script errors, text cut off, empty charts) and, for a model that sees images, the paths of two pictures of the page to open. It makes no version. Fix what it shows, then submit.';
    const lines = build(task).split("\n");
    const at = lines.indexOf("Submitting:");
    expect(lines[at + 1]).toMatch(/^- Writing the file shows nothing to the user\./);
    expect(lines[at + 2]).toBe(taskBullet);
  });

  it("neither agent is given a template", () => {
    for (const text of [build(page), build(task)]) {
      expect(text).not.toMatch(/template/i);
      expect(text).not.toContain("keep its styles");
      expect(text).toContain("Design the page for the request:");
    }
  });

  it("a page session and a task agent get the same rules and the same skills text", () => {
    const skills = [{ name: "a", description: "D", body: "BODY-A" }];
    for (const text of [build(page, skills), build(task, skills)]) {
      expect(text).toContain(pageContract(libraries));
      expect(text).toContain("## Skill: a\nD\n\nBODY-A");
    }
  });

  it("names a skill's folder only when it has references", () => {
    const skill = { name: "a", description: "D", body: "BODY-A" };
    expect(build(page, [{ ...skill, folder: ".agents/skills/a/" }])).toContain(
      "is at .agents/skills/a/ (in your working folder; Kith puts a fresh copy there at every session); links in it",
    );
    expect(build(task, [{ ...skill, folder: "/data/task-page-skills/t1/a" }])).toContain(
      "is at /data/task-page-skills/t1/a (read-only); links in it",
    );
    for (const agent of [page, task]) {
      expect(build(agent, [{ ...skill, folder: null }])).toContain(
        "Its references are unavailable",
      );
      const plain = build(agent, [skill]);
      expect(plain).not.toContain("Its references are unavailable");
      expect(plain).not.toContain("Its full folder");
    }
  });

  it("with no skills there is no skills block", () => {
    for (const agent of [page, task]) {
      const text = build(agent);
      expect(text).not.toContain("## Skill:");
      expect(text).not.toContain("Skills for");
    }
  });

  it("only a page session is told how to talk with the user and how to ask for a library or folder", () => {
    const text = build(task);
    expect(text).not.toContain("Talking with the user:");
    expect(text).not.toContain("request_library");
    expect(text).not.toContain("request_folder");
    const pageText = pageInstructions({
      agent: { ...page, requestable: [{ id: "extra", name: "Extra" }] },
      libraries,
      skills: [],
    });
    expect(pageText).toContain("Talking with the user:");
    expect(pageText).toContain("request_library");
    expect(pageText).toContain("request_folder");
  });
});

describe("skillTextAt", () => {
  const folder = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "kith-skill-text-"));
    dirs.push(dir);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return dir;
  };
  const manifest = "---\nname: s\ndescription: Says hi\n---\n\nHello.\n";

  it("a SKILL.md with LICENSE and NOTICE has no references; the body has no frontmatter", () => {
    const text = skillTextAt(folder({ "SKILL.md": manifest, LICENSE: "x", NOTICE: "y" }), "s");
    expect(text).toEqual({
      name: "s",
      description: "Says hi",
      body: "Hello.",
      hasReferences: false,
    });
  });

  it("a reference file counts", () => {
    const text = skillTextAt(folder({ "SKILL.md": manifest, "references/x.md": "x" }), "s");
    expect(text?.hasReferences).toBe(true);
  });

  it("no SKILL.md: null", () => {
    expect(skillTextAt(folder({ "references/x.md": "x" }), "s")).toBeNull();
  });
});

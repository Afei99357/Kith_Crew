import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { upgradeStoredPages } from "../apps/server/src/pages/page-upgrades.js";
import { BUNDLED_SKILLS, SkillsService } from "../apps/server/src/services/skills-service.js";
import { cleanUp, dirs, done, setup } from "./fixtures/page-session-setup.js";

afterEach(cleanUp);

type Setup = ReturnType<typeof setup>;

/** A skill in the global library, made from a package with `references/x.md`. */
function packageSkill(t: Setup, name: string) {
  const source = mkdtempSync(join(tmpdir(), "kith-old-skill-"));
  dirs.push(source);
  const folder = join(source, name);
  mkdirSync(join(folder, "references"), { recursive: true });
  writeFileSync(
    join(folder, "SKILL.md"),
    `---\nname: ${name}\ndescription: The old ${name}.\n---\n\nOld guidance.\n`,
  );
  writeFileSync(join(folder, "references", "x.md"), "Old reference.\n");
  return t.skills.importPackage(null, folder);
}

/** A data folder from before the guide: the two old built-ins, marked built-in. */
function oldDataFolder(t: Setup) {
  const design = packageSkill(t, "kith-page-design");
  const kinds = packageSkill(t, "kith-page-kinds");
  const repository = new SkillRepository(t.db);
  repository.markBuiltIn(design.id);
  repository.markBuiltIn(kinds.id);
  const guide = t.skills.listGlobal().skills.find((skill) => skill.name === "kith-pages")!;
  return { design: design.id, kinds: kinds.id, guide: guide.id };
}

const upgrade = (t: Setup, warnings: string[] = []) =>
  upgradeStoredPages({
    config: t.config,
    skills: t.skills,
    pages: t.service,
    repos: t.repos,
    logger: { warn: (message, meta) => warnings.push(`${message} ${JSON.stringify(meta)}`) },
  });

const copies = (t: Setup, pageId: string) => readdirSync(t.service.skillsDir(pageId)).sort();

async function page(t: Setup, skillIds: string[]) {
  const made = t.service.create(t.input({ skillIds }));
  await t.idle(made.id);
  return made.id;
}

describe("upgradeStoredPages, page-guide", () => {
  it("moves a page from the two old built-ins to the guide", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design, old.kinds]);
    expect(copies(t, pageId)).toEqual(["kith-page-design", "kith-page-kinds"]);

    expect(upgrade(t)).toEqual(["page-guide", "no-template"]);

    expect(copies(t, pageId)).toEqual(["kith-pages"]);
    expect(t.service.settings(pageId).skillIds).toEqual([old.guide]);
    const names = t.skills.listGlobal().skills.map((skill) => skill.name);
    expect(names).not.toContain("kith-page-design");
    expect(names).not.toContain("kith-page-kinds");
    const record = join(t.dataDir, "page-upgrades.json");
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(["page-guide", "no-template"]);
    expect(statSync(record).mode & 0o777).toBe(0o600);
  });

  it("keeps the user's own skill beside it, in order, without a duplicate", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const mine = t.skills.create(null, {
      name: "team-report-style",
      description: "Our report look",
      body: "Use our colours.",
    });
    const mixed = await page(t, [old.design, mine.id, old.kinds]);
    const both = await page(t, [old.guide, old.design]);

    upgrade(t);

    expect(t.service.settings(mixed).skillIds).toEqual([old.guide, mine.id]);
    expect(copies(t, mixed)).toEqual(["kith-pages", "team-report-style"]);
    expect(t.service.settings(both).skillIds).toEqual([old.guide]);
    expect(copies(t, both)).toEqual(["kith-pages"]);
  });

  it("leaves a page with only the user's skills alone", async () => {
    const t = setup();
    oldDataFolder(t);
    const mine = t.skills.create(null, {
      name: "team-report-style",
      description: "Our report look",
      body: "Use our colours.",
    });
    const pageId = await page(t, [mine.id]);
    const manifest = join(t.service.skillsDir(pageId), "team-report-style", "SKILL.md");
    const before = readFileSync(manifest, "utf8");

    upgrade(t);

    expect(t.service.settings(pageId).skillIds).toEqual([mine.id]);
    expect(copies(t, pageId)).toEqual(["team-report-style"]);
    expect(readFileSync(manifest, "utf8")).toBe(before);
  });

  it("a page from before ids were kept goes by the names of its copies", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design]);
    t.repository.update(pageId, { skillIds: null });

    upgrade(t);

    expect(copies(t, pageId)).toEqual(["kith-pages"]);
    expect(t.service.settings(pageId).skillIds).toBeNull();
  });

  it("moves a project's page default, and leaves a project that never set one", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const mine = t.skills.create(t.projectId, {
      name: "team-report-style",
      description: "Our report look",
      body: "Use our colours.",
    });
    t.repos.updateProject(t.projectId, { pageSkillIds: [old.kinds, mine.id] });
    const other = t.repos.createProject({
      name: "Q",
      canonicalPath: join(t.dir, "other"),
      gitCommonDir: null,
      isGitRepo: false,
      baseRef: "main",
      defaultSelection: t.repos.getProject(t.projectId)!.defaultSelection,
      harnessInstructions: null,
    });

    upgrade(t);

    expect(t.repos.getProject(t.projectId)!.pageSkillIds).toEqual([old.guide, mine.id]);
    expect(t.repos.getProject(other.id)!.pageSkillIds).toBeNull();
    expect(t.skills.pageDefaults(other.id)).toEqual([old.guide]);
  });

  it("with the user's own kith-pages, pages get that one and nothing fails", async () => {
    // The user's own global kith-pages, made before Kith adds its built-ins.
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-upgrade-"));
    dirs.push(dir);
    const logger = createLogger({ toStdout: false, level: "error" });
    const db = new Database(join(dir, "kith.db"), logger);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0, pagesPort: 0 });
    const repos = new Repositories(db);
    const before = new SkillsService(config, new SkillRepository(db), repos, new EventStore(db));
    const own = before.create(null, {
      name: "kith-pages",
      description: "My own page guide",
      body: "My pages.",
    });
    db.close();

    const t = setup({ dir });
    expect(t.skills.listGlobal().skills.find((s) => s.name === "kith-pages")!.id).toBe(own.id);
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design, old.kinds]);

    expect(upgrade(t)).toEqual(["page-guide", "no-template"]);

    expect(t.service.settings(pageId).skillIds).toEqual([own.id]);
    expect(copies(t, pageId)).toEqual(["kith-pages"]);
    expect(
      readFileSync(join(t.service.skillsDir(pageId), "kith-pages", "SKILL.md"), "utf8"),
    ).toContain("My pages.");
  });

  it("runs once", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design]);
    expect(upgrade(t)).toEqual(["page-guide", "no-template"]);

    const again = t.skills.create(null, {
      name: "kith-page-design",
      description: "Mine now",
      body: "My design.",
    });
    t.service.setSkills(pageId, [old.guide, again.id]);
    const before = t.service.settings(pageId);

    expect(upgrade(t)).toEqual([]);

    expect(t.service.settings(pageId)).toEqual(before);
    expect(copies(t, pageId)).toEqual(["kith-page-design", "kith-pages"]);
    expect(t.skills.get(again.id).name).toBe("kith-page-design");
  });

  it("a moved page starts a fresh session with the chat so far, on its next message", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const summary = JSON.stringify({ title: "Plan", summary: "Two trials.", sections: ["plan"] });
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Plan</title></head><body><script type="application/json" id="kith-page">${summary}</script><section id="plan"><h1>Plan</h1></section></body></html>`;
    t.scripts.push(async ({ emit, submit, work }) => {
      writeFileSync(join(work, "page.html"), html);
      await submit({ file: "page.html", whatChanged: "First version" });
      done(emit);
    });
    const pageId = await page(t, [old.design, old.kinds]);
    expect(t.service.versions(pageId)).toHaveLength(1);
    expect(t.repository.get(pageId)!.nativeSession).toContain("native-1");
    const work = t.service.workDir(pageId);
    // An edit the old session never submitted: a fresh session starts from version 1.
    writeFileSync(join(work, "page.html"), "scratch");

    upgrade(t);
    t.sessions.post(pageId, "Add a risks part.");
    await t.idle(pageId);

    const start = t.adapters.at(-1)!.start!;
    expect(start.resumeSession).toBeUndefined();
    expect(start.developerInstructions).toContain("kith-pages");
    expect(start.developerInstructions).not.toContain("kith-page-design");
    const prompt = t.adapters.at(-1)!.prompts[0]!;
    expect(prompt).toContain("The chat so far (oldest first):");
    expect(prompt).toContain("Make a plan for two fine-tuning trials.");
    expect(readFileSync(join(work, "page.html"), "utf8")).toBe(
      t.service.readVersionHtml(pageId, 1),
    );
  });

  it("keeps the page list's order and each page's last change", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const first = await page(t, [old.design, old.kinds]);
    const mine = t.skills.create(null, { name: "team-look", description: "Ours", body: "Ours." });
    await page(t, [mine.id]);
    await page(t, [old.kinds]);
    t.repository.update(first, { title: "Touched last" });
    const listed = () => t.service.list().map((p) => [p.id, p.updatedAt]);
    const before = listed();

    expect(upgrade(t)).toEqual(["page-guide", "no-template"]);

    expect(listed()).toEqual(before);
    expect(t.service.settings(first).skillIds).toEqual([old.guide]);
  });

  it("a page that cannot be moved is reported; the others move and the step is tried again", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const bad = await page(t, [old.design]);
    const good = await page(t, [old.design, old.kinds]);
    // The guide cannot be copied into the bad page's folder of copies.
    chmodSync(t.service.skillsDir(bad), 0o500);
    const warnings: string[] = [];
    try {
      expect(upgrade(t, warnings)).toEqual(["no-template"]);
    } finally {
      chmodSync(t.service.skillsDir(bad), 0o700);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(bad);
    expect(JSON.parse(readFileSync(join(t.dataDir, "page-upgrades.json"), "utf8"))).toEqual([
      "no-template",
    ]);
    const names = t.skills.listGlobal().skills.map((skill) => skill.name);
    expect(names).toContain("kith-page-design");
    expect(names).toContain("kith-page-kinds");
    expect(t.service.settings(good).skillIds).toEqual([old.guide]);
    expect(copies(t, good)).toEqual(["kith-pages"]);
    expect(t.service.settings(bad).skillIds).toEqual([old.design]);

    // The next start finishes it.
    expect(upgrade(t)).toEqual(["page-guide"]);
    expect(t.service.settings(bad).skillIds).toEqual([old.guide]);
    expect(copies(t, bad)).toEqual(["kith-pages"]);
    expect(t.skills.listGlobal().skills.map((skill) => skill.name)).not.toContain(
      "kith-page-design",
    );
  });

  it("a page or project with its project's own kith-pages keeps it, without the guide beside it", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const own = t.skills.create(t.projectId, {
      name: "kith-pages",
      description: "The project's page guide",
      body: "Project pages.",
    });
    const pageId = await page(t, [own.id, old.design]);
    t.repos.updateProject(t.projectId, { pageSkillIds: [old.kinds, own.id] });

    upgrade(t);

    expect(t.service.settings(pageId).skillIds).toEqual([own.id]);
    expect(copies(t, pageId)).toEqual(["kith-pages"]);
    expect(
      readFileSync(join(t.service.skillsDir(pageId), "kith-pages", "SKILL.md"), "utf8"),
    ).toContain("Project pages.");
    expect(() => t.service.setSkills(pageId, [own.id])).not.toThrow();
    expect(t.repos.getProject(t.projectId)!.pageSkillIds).toEqual([own.id]);
  });

  it("a move stopped half-way is finished by one call", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design, old.kinds]);
    // Kith stopped after the guide was copied and the old copies removed, before the ids.
    const dir = t.service.skillsDir(pageId);
    t.skills.snapshotPage(t.projectId, [old.guide], dir);
    rmSync(join(dir, "kith-page-design"), { recursive: true, force: true });
    rmSync(join(dir, "kith-page-kinds"), { recursive: true, force: true });
    expect(t.service.settings(pageId).skillIds).toEqual([old.design, old.kinds]);

    expect(upgrade(t)).toEqual(["page-guide", "no-template"]);

    expect(t.service.settings(pageId).skillIds).toEqual([old.guide]);
    expect(copies(t, pageId)).toEqual(["kith-pages"]);
  });

  it("without the guide in the library, waits: nothing changes and the step is tried again", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design, old.kinds]);
    t.repos.updateProject(t.projectId, { pageSkillIds: [old.kinds] });
    // Kith could not add its guide at this start (it tries again at the next).
    const repository = new SkillRepository(t.db);
    repository.delete(old.guide);
    const warnings: string[] = [];

    expect(upgrade(t, warnings)).toEqual(["no-template"]);

    expect(warnings.join("\n")).toContain("kith-pages");
    expect(t.service.settings(pageId).skillIds).toEqual([old.design, old.kinds]);
    expect(copies(t, pageId)).toEqual(["kith-page-design", "kith-page-kinds"]);
    expect(t.repos.getProject(t.projectId)!.pageSkillIds).toEqual([old.kinds]);
    const names = t.skills.listGlobal().skills.map((skill) => skill.name);
    expect(names).toContain("kith-page-design");
    expect(names).toContain("kith-page-kinds");
    expect(JSON.parse(readFileSync(join(t.dataDir, "page-upgrades.json"), "utf8"))).toEqual([
      "no-template",
    ]);

    // The next start has the guide: the pages and the project move then.
    const guide = t.skills.importPackage(null, join(BUNDLED_SKILLS, "kith-pages"));
    repository.markBuiltIn(guide.id);
    expect(upgrade(t)).toEqual(["page-guide"]);
    expect(t.service.settings(pageId).skillIds).toEqual([guide.id]);
    expect(copies(t, pageId)).toEqual(["kith-pages"]);
    expect(t.repos.getProject(t.projectId)!.pageSkillIds).toEqual([guide.id]);
    expect(t.skills.listGlobal().skills.map((skill) => skill.name)).not.toContain(
      "kith-page-design",
    );
  });

  it("a project that cannot be moved is reported; the others move and the step is tried again", async () => {
    const t = setup();
    const old = oldDataFolder(t);
    t.repos.updateProject(t.projectId, { pageSkillIds: [old.kinds] });
    const other = t.repos.createProject({
      name: "Q",
      canonicalPath: join(t.dir, "other"),
      gitCommonDir: null,
      isGitRepo: false,
      baseRef: "main",
      defaultSelection: t.repos.getProject(t.projectId)!.defaultSelection,
      harnessInstructions: null,
    });
    t.repos.updateProject(other.id, { pageSkillIds: [old.design] });
    const update = t.repos.updateProject.bind(t.repos);
    t.repos.updateProject = (id, patch) => {
      if (id === t.projectId) throw new Error("disk full");
      return update(id, patch);
    };
    const warnings: string[] = [];
    try {
      expect(upgrade(t, warnings)).toEqual(["no-template"]);
    } finally {
      t.repos.updateProject = update;
    }

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(t.projectId);
    expect(t.repos.getProject(other.id)!.pageSkillIds).toEqual([old.guide]);
    expect(t.repos.getProject(t.projectId)!.pageSkillIds).toEqual([old.kinds]);
    expect(t.skills.listGlobal().skills.map((skill) => skill.name)).toContain("kith-page-kinds");

    expect(upgrade(t)).toEqual(["page-guide"]);
    expect(t.repos.getProject(t.projectId)!.pageSkillIds).toEqual([old.guide]);
  });

  it("a guide copy stopped half-way is never kept: the next call copies it whole", async () => {
    // The user's own global kith-pages, with a reference, made before Kith adds its built-ins.
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-upgrade-"));
    dirs.push(dir);
    const logger = createLogger({ toStdout: false, level: "error" });
    const db = new Database(join(dir, "kith.db"), logger);
    const config = loadConfig({
      dataDir: join(dir, "data"),
      port: 0,
      pagesPort: 0,
    });
    const before = new SkillsService(
      config,
      new SkillRepository(db),
      new Repositories(db),
      new EventStore(db),
    );
    const source = join(dir, "own", "kith-pages");
    mkdirSync(join(source, "references"), { recursive: true });
    writeFileSync(
      join(source, "SKILL.md"),
      "---\nname: kith-pages\ndescription: My own page guide.\n---\n\nMy pages.\n",
    );
    writeFileSync(join(source, "references", "look.md"), "My look.\n");
    const own = before.importPackage(null, source);
    db.close();

    const t = setup({ dir });
    const old = oldDataFolder(t);
    const pageId = await page(t, [old.design]);
    // The copy fails part-way: the reference cannot be read.
    const reference = join(own.directory, "references", "look.md");
    chmodSync(reference, 0o000);
    const warnings: string[] = [];
    try {
      expect(upgrade(t, warnings)).toEqual(["no-template"]);
    } finally {
      chmodSync(reference, 0o600);
    }
    expect(warnings).toHaveLength(1);
    expect(copies(t, pageId)).toEqual(["kith-page-design"]);
    // Nothing of the stopped copy is left beside the page's folders either.
    expect(
      readdirSync(join(t.service.pagesRoot, pageId)).filter((name) => name.startsWith(".")),
    ).toEqual([]);

    expect(upgrade(t)).toEqual(["page-guide"]);
    const copy = join(t.service.skillsDir(pageId), "kith-pages");
    expect(copies(t, pageId)).toEqual(["kith-pages"]);
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("My pages.");
    expect(readFileSync(join(copy, "references", "look.md"), "utf8")).toBe("My look.\n");
  });

  it("a move that throws never stops Kith from starting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-upgrade-"));
    dirs.push(dir);
    const dataDir = join(dir, "data");
    // The record of finished steps cannot be written.
    mkdirSync(join(dataDir, "page-upgrades.json"), { recursive: true });
    const app = await createApp({ dataDir, port: 0, pagesPort: 0 }, { skipDiscovery: true });
    try {
      await app.startup;
    } finally {
      await app.shutdown();
    }
  });
});

describe("upgradeStoredPages, no-template", () => {
  it("removes Kith's old template from every work folder, once", async () => {
    const t = setup();
    const first = await page(t, []);
    const second = await page(t, []);
    const outside = join(t.dir, "outside.html");
    writeFileSync(outside, "mine");
    const one = join(t.service.workDir(first), "template.html");
    const two = join(t.service.workDir(second), "template.html");
    writeFileSync(one, "old template");
    symlinkSync(join(t.dir, "nowhere.html"), two);
    const keep = join(t.service.workDir(first), "page.html");
    writeFileSync(keep, "the page");

    expect(upgrade(t)).toContain("no-template");

    expect(existsSync(one)).toBe(false);
    expect(() => lstatSync(two)).toThrow();
    expect(readFileSync(keep, "utf8")).toBe("the page");
    expect(readFileSync(outside, "utf8")).toBe("mine");

    // A file an agent names template.html later is its own.
    writeFileSync(one, "agent's own");
    expect(upgrade(t)).toEqual([]);
    expect(readFileSync(one, "utf8")).toBe("agent's own");
  });
});

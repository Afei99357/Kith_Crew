/** A skill says which roles it is for (`kith-roles`); no roles means every role. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { SkillsService, skillRolesOf } from "../apps/server/src/services/skills-service.js";

const dir = mkdtempSync(join(tmpdir(), "kith-skill-roles-"));
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const logger = createLogger({ toStdout: false, level: "error" });

const config = loadConfig({ dataDir: join(dir, "lib"), port: 0 });
const db = new Database(config.dbPath, logger);
const skills = new SkillsService(
  config,
  new SkillRepository(db),
  new Repositories(db),
  new EventStore(db),
);

/** A SKILL.md named `name` with the given frontmatter lines. */
const md = (roles: string, name = "xx") =>
  `---\nname: ${name}\ndescription: d\n${roles}---\nBody\n`;
let folders = 0;
/** Writes the text to a new temp folder as SKILL.md. */
function folderWith(text: string): string {
  folders += 1;
  const folder = join(dir, `pkg-${folders}`);
  mkdirSync(folder);
  writeFileSync(join(folder, "SKILL.md"), text);
  return folder;
}

describe("skill roles", () => {
  it("reads kith-roles in each form; absent means every role", () => {
    expect(skillRolesOf(md("kith-roles: [lead, worker]\n"))).toEqual(["lead", "worker"]);
    expect(skillRolesOf(md("kith-roles: worker, lead\n"))).toEqual(["lead", "worker"]);
    expect(skillRolesOf(md("kith-roles:\n  - helper\n  - helper\n"))).toEqual(["helper"]);
    expect(skillRolesOf(md(""))).toBeNull();
  });

  it("refuses an unknown role and an empty list", () => {
    expect(() => skillRolesOf(md("kith-roles: [lead, boss]\n"))).toThrow('Unknown role "boss"');
    expect(() => skillRolesOf(md("kith-roles: []\n"))).toThrow("at least one role");
    expect(() => skills.importPackage(null, folderWith(md("kith-roles: [boss]\n")))).toThrow(
      /Unknown role/,
    );
  });

  it("an imported skill keeps its roles in the record; one without roles has none", () => {
    expect(
      skills.importPackage(null, folderWith(md("kith-roles: [worker]\n", "aa"))).roles,
    ).toEqual(["worker"]);
    expect(skills.importPackage(null, folderWith(md("", "yy"))).roles ?? null).toBeNull();
  });

  it("a skill made or edited in Kith writes its roles into SKILL.md; undefined keeps them", () => {
    const s = skills.create(null, { name: "mine", description: "d", body: "b", roles: ["lead"] });
    expect(readFileSync(join(s.directory, "SKILL.md"), "utf8")).toContain("kith-roles: [lead]");
    expect(skills.update(s.id, { name: "mine", description: "d2", body: "b" }).roles).toEqual([
      "lead",
    ]);
    expect(
      skills.update(s.id, { name: "mine", description: "d2", body: "b", roles: null }).roles ??
        null,
    ).toBeNull();
    expect(readFileSync(join(s.directory, "SKILL.md"), "utf8")).not.toContain("kith-roles");
  });

  it("the store keeps a skill's roles when an update leaves them out; null clears them", () => {
    const repository = new SkillRepository(db);
    const s = skills.create(null, { name: "kept", description: "d", body: "b", roles: ["helper"] });
    const patch = { name: "kept", description: "d3", contentHash: s.contentHash };
    expect(repository.update(s.id, patch).roles).toEqual(["helper"]);
    expect(repository.update(s.id, { ...patch, roles: ["lead"] }).roles).toEqual(["lead"]);
    expect(repository.update(s.id, { ...patch, roles: null }).roles ?? null).toBeNull();
  });

  it("Duplicate keeps the roles", () => {
    const s = skills.create(null, {
      name: "dup",
      description: "d",
      body: "b",
      roles: ["worker", "helper"],
    });
    expect(skills.duplicate(s.id).roles).toEqual(["worker", "helper"]);
  });

  it("the API refuses an unknown role", async () => {
    const app = await createApp(
      { dataDir: join(dir, "api"), projectsRoot: dir, port: 0, defaultMemoryReserveMb: 0 },
      { skipDiscovery: true, prepareSandbox: async () => undefined },
    );
    apps.push(app);
    const post = (roles: string[]) =>
      fetch(`http://127.0.0.1:${app.config.port}/api/skills`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "api-skill", description: "d", body: "b", roles }),
      });
    expect((await post(["boss"])).status).toBe(400);
    expect((await post(["lead"])).status).toBeLessThan(300);
  });
});

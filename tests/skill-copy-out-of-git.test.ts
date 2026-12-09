/**
 * Kith's skill copies in an agent's folder are out of Git from their first file to their last:
 * a check of the folder that runs while a copy is written or removed (a review's "unchanged since
 * the checks", say) never sees the copy's files.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { SkillsService } from "../apps/server/src/services/skills-service.js";

/** Each moment a file inside a copy was written or removed while Git could see it. */
const seen: string[] = [];
const copies = `${sep}.agents${sep}skills${sep}`;
/** The copy (`…/.agents/skills/<name>`) a path is in, or null. */
const copyOf = (path: string) => {
  const at = path.indexOf(copies);
  if (at < 0) return null;
  const name = path.slice(at + copies.length).split(sep)[0];
  return name ? path.slice(0, at + copies.length) + name : null;
};
const visible = (path: string) => {
  const copy = copyOf(path);
  if (!copy || path === copy || basename(path) === ".gitignore") return;
  if (!fs.existsSync(join(copy, ".gitignore"))) seen.push(path);
};

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      if (typeof args[0] === "string") visible(args[0]);
      return real.writeFileSync(...args);
    },
    rmSync: (...args: Parameters<typeof real.rmSync>) => {
      if (typeof args[0] === "string") {
        const copy = copyOf(args[0]);
        if (copy && args[0] === copy && real.existsSync(copy))
          // Removing a whole copy: anything left in it once its `.gitignore` goes is seen.
          for (const entry of real.readdirSync(copy))
            if (entry !== ".gitignore") seen.push(join(copy, entry));
        visible(args[0]);
      }
      return real.rmSync(...args);
    },
  };
});

const dir = fs.mkdtempSync(join(tmpdir(), "kith-skill-copy-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it("a skill copy's files are never visible to Git while Kith writes, replaces or removes it", async () => {
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, createLogger({ toStdout: false, level: "error" }));
  const repos = new Repositories(db);
  const skills = new SkillsService(config, new SkillRepository(db), repos, new EventStore(db));
  const repo = join(dir, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const project = repos.createProject({
    name: "p",
    canonicalPath: repo,
    gitCommonDir: join(repo, ".git"),
    isGitRepo: true,
    baseRef: "HEAD",
    defaultSelection: {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
    harnessInstructions: null,
  });
  const ids = ["do-it", "plan-it"].map(
    (name) =>
      skills.create(null, { name, description: `${name} skill`, body: `How to ${name}.` }).id,
  );
  const task = repos.createTask({
    projectId: project.id,
    title: "t",
    prompt: "t",
    acceptanceCriteria: null,
    baseRef: "HEAD",
    selection: {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
    mode: "direct",
    selectedSkillIds: ids,
    selectedSkills: [],
    priority: 2,
  });
  skills.snapshotTask(task.id, project.id, ids);

  // Written, then written again over the first copies (a session's next turn), then removed.
  await skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "session-1" });
  await skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "session-1" });
  expect(fs.existsSync(join(repo, ".agents", "skills", "do-it", "SKILL.md"))).toBe(true);
  skills.removeSkillCopies(repo, "session-1");
  expect(fs.existsSync(join(repo, ".agents", "skills", "do-it"))).toBe(false);
  expect(seen.map((path) => path.slice(dirname(repo).length))).toEqual([]);
});

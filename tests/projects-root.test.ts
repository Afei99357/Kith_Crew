/**
 * Folders reached through a link: on macOS the temp folder /var/folders/… is really
 * /private/var/folders/…, and Git and the operating system report the real path. Found by CI on
 * macOS, where every new project was refused by the projects root and no task's worktree could
 * be verified. The same happens on any system when the data folder or the projects root is
 * given through a link.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { ProjectService } from "../apps/server/src/services/project-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { WorktreeManager } from "../apps/server/src/services/worktree-manager.js";

const made: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real folder and a link to it, as /private/var and /var are on macOS. */
function folders() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kith-linked-")));
  made.push(dir);
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link);
  return { dir, real, link };
}

const create = (parentDir: string, projectsRoot: string, slug = "app") =>
  new GitService().createProjectDirectory({
    parentDir,
    slug,
    initializeGit: false,
    createReadme: false,
    createInitialCommit: false,
    projectsRoot,
  });

describe("the projects root", () => {
  it("contains a new project when the root is given through a link", () => {
    const { real, link } = folders();
    expect(create(link, link).realPath).toBe(join(real, "app"));
    expect(create(real, link, "other").realPath).toBe(join(real, "other"));
  });

  it("still refuses a project outside it", () => {
    const { dir, link } = folders();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    expect(() => create(outside, link)).toThrow(/Projects root policy/);
  });
});

describe("a data folder given through a link", () => {
  it("is kept by its real path, and a task's worktree there is verified", async () => {
    const { real, link } = folders();
    const logger = createLogger({ toStdout: false, level: "error" });
    const config = loadConfig({
      dataDir: join(link, "data"),
      port: 0,
      projectsRoot: join(link, "projects"),
    });
    expect(config.dataDir).toBe(join(real, "data"));
    expect(config.worktreesDir).toBe(join(real, "data", "worktrees"));
    mkdirSync(join(link, "projects"));
    const db = new Database(config.dbPath, logger);
    closers.push(() => db.close());
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const git = new GitService();
    const runtimes = new RuntimeRegistry(config, repos, logger);
    const projects = new ProjectService(config, repos, events, git, runtimes, logger);
    const worktrees = new WorktreeManager(config, repos, events, git, logger);
    const { project } = await projects.createProject({
      name: "Demo",
      parentDir: join(link, "projects"),
      slug: "demo",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const task = repos.createTask({
      projectId: project.id,
      title: "Task",
      prompt: "Do it",
      acceptanceCriteria: null,
      baseRef: await git.currentBranch(project.canonicalPath),
      selection: {
        runtime: "codex" as const,
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      priority: 1,
    });
    const worktree = await worktrees.createForTask(project, task);
    expect(worktree.state).toBe("ready");
    expect(worktree.path.startsWith(join(real, "data", "worktrees"))).toBe(true);
  });
});

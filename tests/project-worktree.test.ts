import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-proj-"));
  dirs.push(dir);
  const config = loadConfig({
    dataDir: join(dir, "data"),
    port: 0,
    projectsRoot: join(dir, "projects"),
  });
  mkdirSync(join(dir, "projects"), { recursive: true });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const git = new GitService();
  const runtimes = new RuntimeRegistry(config, repos, logger);
  const projects = new ProjectService(config, repos, events, git, runtimes, logger);
  const worktrees = new WorktreeManager(config, repos, events, git, logger);
  return { dir, config, db, repos, events, git, runtimes, projects, worktrees };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("projects and git", () => {
  it("creates a new repository and rejects a duplicate import", async () => {
    const ctx = setup();
    const created = await ctx.projects.createProject({
      name: "Demo",
      parentDir: join(ctx.dir, "projects"),
      slug: "demo",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    expect(created.project.isGitRepo).toBe(true);
    expect(created.project.baseRef).toBeTruthy();
    expect(created.gitStatus.dirty).toBe(false);
    expect(existsSync(join(created.project.canonicalPath, "README.md"))).toBe(true);
    await expect(
      ctx.projects.importProject({
        path: created.project.canonicalPath,
        initializeGit: false,
        createInitialCommit: false,
      }),
    ).rejects.toThrow(/already imported/);
    ctx.db.close();
  });

  it("imports a dirty repository without modifying it", async () => {
    const ctx = setup();
    const repo = join(ctx.dir, "dirty");
    mkdirSync(repo);
    writeFileSync(join(repo, "README.md"), "before\n");
    await ctx.git.initializeRepository(repo, true);
    const before = readFileSync(join(repo, "README.md"), "utf8");
    writeFileSync(join(repo, "README.md"), "dirty change\n");
    const imported = await ctx.projects.importProject({
      path: repo,
      initializeGit: false,
      createInitialCommit: false,
    });
    expect(imported.gitStatus.dirty).toBe(true);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("dirty change\n");
    expect(before).not.toBe(readFileSync(join(repo, "README.md"), "utf8"));
    expect(imported.warnings.join(" ")).toMatch(/uncommitted changes/);
    ctx.db.close();
  });

  it("rejects importing Git metadata directories", async () => {
    const ctx = setup();
    const repo = join(ctx.dir, "metadata-repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "README.md"), "repo\n");
    await ctx.git.initializeRepository(repo, true);
    await expect(
      ctx.projects.importProject({
        path: join(repo, ".git"),
        initializeGit: false,
        createInitialCommit: false,
      }),
    ).rejects.toThrow(/repository metadata/);
    ctx.db.close();
  });

  it("rejects a subdirectory of an existing repository", async () => {
    const ctx = setup();
    const repo = join(ctx.dir, "outer");
    mkdirSync(repo);
    writeFileSync(join(repo, "README.md"), "outer\n");
    await ctx.git.initializeRepository(repo, true);
    const nested = join(repo, "nested");
    mkdirSync(nested);
    await expect(
      ctx.projects.importProject({
        path: nested,
        initializeGit: false,
        createInitialCommit: false,
      }),
    ).rejects.toThrow(/inside another Git repository/);
    ctx.db.close();
  });
});

describe("worktrees", () => {
  it("isolates two tasks and leaves the original checkout untouched", async () => {
    const ctx = setup();
    const repo = join(ctx.dir, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "file.txt"), "original\n");
    await ctx.git.initializeRepository(repo, true);
    const imported = await ctx.projects.importProject({
      path: repo,
      initializeGit: false,
      createInitialCommit: false,
    });
    const selection = {
      runtime: "codex" as const,
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    };
    const branch = await ctx.git.currentBranch(repo);
    const taskA = ctx.repos.createTask({
      projectId: imported.project.id,
      title: "Task A",
      prompt: "A",
      acceptanceCriteria: null,
      baseRef: branch,
      selection,
      priority: 1,
    });
    const taskB = ctx.repos.createTask({
      projectId: imported.project.id,
      title: "Task B",
      prompt: "B",
      acceptanceCriteria: null,
      baseRef: branch,
      selection,
      priority: 1,
    });
    const wtA = await ctx.worktrees.createForTask(imported.project, taskA);
    const wtB = await ctx.worktrees.createForTask(imported.project, taskB);
    expect(wtA.path).not.toBe(wtB.path);
    expect(wtA.branch).not.toBe(wtB.branch);
    writeFileSync(join(wtA.path, "file.txt"), "from A\n");
    writeFileSync(join(wtB.path, "file.txt"), "from B\n");
    expect(readFileSync(join(wtA.path, "file.txt"), "utf8")).toBe("from A\n");
    expect(readFileSync(join(wtB.path, "file.txt"), "utf8")).toBe("from B\n");
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("original\n");
    ctx.db.close();
  });

  it("runs lifecycle scripts, reports disk usage and reclaims, deleting a branch with nothing unmerged", async () => {
    const ctx = setup();
    const repo = join(ctx.dir, "repo-lifecycle");
    mkdirSync(repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    await ctx.git.initializeRepository(repo, true);
    const imported = await ctx.projects.importProject({
      path: repo,
      initializeGit: false,
      createInitialCommit: false,
    });
    ctx.repos.updateProject(imported.project.id, {
      worktreeSetupScript: 'printf setup > "$KITH_PROJECT_PATH/setup-marker.txt"',
      worktreeCleanupScript: 'printf cleanup > "$KITH_PROJECT_PATH/cleanup-marker.txt"',
      worktreeRetention: 0,
    });
    const project = ctx.repos.getProject(imported.project.id)!;
    const task = ctx.repos.createTask({
      projectId: project.id,
      title: "Reclaim me",
      prompt: "P",
      acceptanceCriteria: null,
      baseRef: null,
      selection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      priority: 2,
    });
    const worktree = await ctx.worktrees.createForTask(project, task);
    expect(readFileSync(join(repo, "setup-marker.txt"), "utf8")).toBe("setup");
    const active = await ctx.worktrees.listDetails(project.id);
    expect(active.worktrees[0]).toMatchObject({
      taskStatus: "draft",
      protected: true,
      reclaimable: false,
    });
    ctx.repos.transitionTask(task.id, ["draft"], "done");
    const finished = await ctx.worktrees.listDetails(project.id);
    expect(finished.summary.total).toBe(1);
    expect(finished.summary.totalBytes).toBeGreaterThan(0);
    expect(finished.worktrees[0]).toMatchObject({ protected: false, reclaimable: true });
    // Standalone manager fixtures supply the same snapshot callback as ReviewService.
    ctx.worktrees.captureHistory = async (id) => {
      ctx.repos.saveChangeSnapshot(id, {
        baseSha: worktree.baseSha,
        headSha: worktree.baseSha,
        branch: worktree.branch,
        files: [],
        commits: [],
        patch: "",
        hasChanges: false,
        warnings: [],
      });
    };
    const result = await ctx.worktrees.reclaim(project.id, 0);
    expect(result.removed).toEqual([worktree.id]);
    expect(existsSync(worktree.path)).toBe(false);
    expect(readFileSync(join(repo, "cleanup-marker.txt"), "utf8")).toBe("cleanup");
    // Nothing on the branch that isn't merged: it goes with the folder.
    const branches = await ctx.git.run(repo, ["branch", "--list", worktree.branch]);
    expect(branches.stdout).toBe("");
    ctx.db.close();
  });

  it("persists worktree retention and lifecycle scripts", async () => {
    const ctx = setup();
    const created = await ctx.projects.createProject({
      name: "Worktree settings",
      parentDir: join(ctx.dir, "projects"),
      slug: "worktree-settings",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const updated = await ctx.projects.updateProject(created.project.id, {
      worktreeRetention: 11,
      worktreeSetupScript: "echo setup",
      worktreeCleanupScript: "echo cleanup",
    });
    expect(updated.worktreeRetention).toBe(11);
    expect(updated.worktreeSetupScript).toBe("echo setup");
    expect(updated.worktreeCleanupScript).toBe("echo cleanup");
    expect(ctx.repos.getProject(created.project.id)).toMatchObject({
      worktreeRetention: 11,
      worktreeSetupScript: "echo setup",
      worktreeCleanupScript: "echo cleanup",
    });
    ctx.db.close();
  });

  it("defaults secret-file hiding off and persists project changes", async () => {
    const ctx = setup();
    try {
      const { project } = await ctx.projects.createProject({
        name: "Secret file settings",
        parentDir: join(ctx.dir, "projects"),
        slug: "secret-file-settings",
        initializeGit: false,
        createReadme: false,
        createInitialCommit: false,
      });
      expect(project.hideSecretFiles).toBe(false);
      for (const hideSecretFiles of [true, false]) {
        await ctx.projects.updateProject(project.id, { hideSecretFiles });
        expect(ctx.repos.getProject(project.id)?.hideSecretFiles).toBe(hideSecretFiles);
      }
    } finally {
      ctx.db.close();
    }
  });

  it("reconciles a partially created worktree and refuses unsafe cleanup", async () => {
    const ctx = setup();
    const repo = join(ctx.dir, "repo2");
    mkdirSync(repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    await ctx.git.initializeRepository(repo, true);
    const imported = await ctx.projects.importProject({
      path: repo,
      initializeGit: false,
      createInitialCommit: false,
    });
    const task = ctx.repos.createTask({
      projectId: imported.project.id,
      title: "Task",
      prompt: "P",
      acceptanceCriteria: null,
      baseRef: null,
      selection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      priority: 2,
    });
    const worktree = await ctx.worktrees.createForTask(imported.project, task);
    ctx.repos.updateWorktreeState(worktree.id, "creating");
    const reconciled = await ctx.worktrees.reconcileOne(ctx.repos.getWorktree(worktree.id)!);
    expect(reconciled.state).toBe("ready");
    writeFileSync(join(worktree.path, "b.txt"), "b\n");
    await ctx.git.runOrThrow(worktree.path, ["add", "b.txt"]);
    await ctx.git.runOrThrow(worktree.path, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-m",
      "task change",
      "--no-gpg-sign",
    ]);
    await expect(ctx.worktrees.remove(imported.project, worktree, true)).rejects.toThrow(
      /not merged/,
    );
    expect(existsSync(worktree.path)).toBe(true);
    ctx.db.close();
  });
});

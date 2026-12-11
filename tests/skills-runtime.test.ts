import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { JsonRpcClient } from "../apps/server/src/adapters/codex/rpc-client.js";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { ProjectService } from "../apps/server/src/services/project-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { SkillsService } from "../apps/server/src/services/skills-service.js";
import { WorktreeManager } from "../apps/server/src/services/worktree-manager.js";

const enabled = process.env.KITH_REAL_RUNTIME_TESTS === "1";
const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

async function waitForServer(url: string): Promise<void> {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const response = await fetch(`${url}/global/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      /* retry */
    }
    if (Date.now() > deadline) throw new Error("OpenCode server did not start");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!enabled)("Skills V1 real runtime provisioning", () => {
  it("Codex and OpenCode find none of Kith's skill copies in the task's folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-skills-real-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const db = new Database(config.dbPath, logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const git = new GitService();
    const runtimes = new RuntimeRegistry(config, repos, logger);
    const projects = new ProjectService(config, repos, events, git, runtimes, logger);
    const worktrees = new WorktreeManager(config, repos, events, git, logger);
    const skills = new SkillsService(config, new SkillRepository(db), repos, events);

    const repo = join(dir, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "README.md"), "skills runtime test\n");
    await git.initializeRepository(repo, true);
    const imported = await projects.importProject({
      path: repo,
      initializeGit: false,
      createInitialCommit: false,
    });
    const marker = `kith-skill-${Date.now()}`;
    const skill = skills.create(null, {
      name: marker,
      description: "Unique real-runtime provisioning marker",
      body: "If asked to test skills, reply with SKILL_PROVISIONED_OK.",
    });
    const unselected = skills.create(null, {
      name: `${marker}-unselected`,
      description: "Must not be provisioned",
      body: "Unselected marker.",
    });
    const task = repos.createTask({
      projectId: imported.project.id,
      title: "Real skill provisioning",
      prompt: "test skills",
      acceptanceCriteria: null,
      baseRef: imported.project.baseRef,
      selection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      mode: "direct",
      selectedSkillIds: [skill.id],
      selectedSkills: [],
      priority: 2,
    });
    const worktree = await worktrees.createForTask(imported.project, task);
    skills.snapshotTask(task.id, imported.project.id, [skill.id]);
    // Kith's copies are in its data folder; the agent learns them from its prompt.
    const copies = skills.provisionTask(task.id, "worker");
    expect(copies.manifest).toContain(marker);

    const status = await git.run(worktree.path, ["status", "--porcelain", "--ignored"]);
    expect(status.stdout.trim()).toBe("");
    const mainStatus = await git.run(imported.project.canonicalPath, ["status", "--porcelain"]);
    expect(mainStatus.stdout.trim()).toBe("");

    const executable = runtimes ? "codex" : "codex";
    const client = new JsonRpcClient({
      executable,
      args: ["app-server"],
      cwd: worktree.path,
      requestTimeoutMs: 20000,
    });
    try {
      client.start();
      await client.request("initialize", {
        clientInfo: { name: "kith-skills-test", title: "Kith Skills Test", version: "0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      const listing = await client.request<{
        data: Array<{ cwd: string; skills: Array<{ name: string }> }>;
      }>("skills/list", { cwds: [worktree.path], forceReload: true });
      const names = listing.data.flatMap((entry) =>
        entry.skills.map((entrySkill) => entrySkill.name),
      );
      expect(names).not.toContain(marker);
      expect(names).not.toContain(unselected.name);
    } finally {
      await client.stop();
    }

    const child = spawn("opencode", ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
      cwd: worktree.path,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("OpenCode server timeout")), 20000);
        const stdout = createInterface({ input: child.stdout });
        stdout.on("line", (line) => {
          const match = line.match(/listening on (http:\/\/[^\s]+)/);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]!);
          }
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      await waitForServer(url);
      const response = await fetch(`${url}/skill?directory=${encodeURIComponent(worktree.path)}`);
      const payload = (await response.json()) as Array<{ name: string }>;
      const names = payload.map((entry) => entry.name);
      expect(names).not.toContain(marker);
      expect(names).not.toContain(unselected.name);
    } finally {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        /* ignore */
      }
      db.close();
    }
  }, 60000);
});

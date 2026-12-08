import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { AgentConfigService } from "../apps/server/src/services/agent-config-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { FAKE_SELECTION, fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-agent-config-"));
  dirs.push(dir);
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const codexRoot = join(dir, "codex-home");
  const opencodeRoot = join(dir, "opencode-home");
  const projectRoot = join(dir, "project");
  mkdirSync(codexRoot);
  mkdirSync(opencodeRoot);
  mkdirSync(projectRoot);
  const runtimes = new RuntimeRegistry(config, repos, logger);
  runtimes.prime({
    runtimes: [
      { ...fakeInstallation("codex"), configRoot: codexRoot },
      { ...fakeInstallation("opencode"), configRoot: opencodeRoot },
    ],
    refreshedAt: new Date().toISOString(),
  });
  const project = repos.createProject({
    name: "Config",
    canonicalPath: projectRoot,
    gitCommonDir: null,
    isGitRepo: true,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const service = new AgentConfigService(repos, runtimes);
  return { db, project, projectRoot, codexRoot, opencodeRoot, service };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("agent config", () => {
  it("lists the Codex and OpenCode user/project settings and memory files", async () => {
    const ctx = setup();
    const listing = await ctx.service.list(ctx.project.id);
    expect(listing.files).toHaveLength(25);
    expect(listing.files.map((file) => file.id)).toEqual(
      expect.arrayContaining([
        "codex.user.config",
        "codex.project.config",
        "opencode.user.config",
        "claude.user.settings",
        "cursor.project.settings",
        "pi.user.memory",
        "copilot.project.memory",
      ]),
    );
    expect(listing.files.find((file) => file.id === "codex.user.config")?.path).toBe(
      join(ctx.codexRoot, "config.toml"),
    );
    expect(listing.files.find((file) => file.id === "codex.project.config")?.path).toBe(
      join(ctx.projectRoot, ".codex", "config.toml"),
    );
    expect(listing.files.find((file) => file.id === "opencode.user.config")?.path).toBe(
      join(ctx.opencodeRoot, "opencode.json"),
    );
    // Claude Code is not installed here: its personal files are still where Claude keeps them.
    expect(listing.files.find((file) => file.id === "claude.user.settings")?.path).toBe(
      join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "settings.json"),
    );
    ctx.db.close();
  });

  it("reads, writes, creates and rejects stale config writes", async () => {
    const ctx = setup();
    const empty = await ctx.service.read(ctx.project.id, "codex.user.config");
    expect(empty.exists).toBe(false);
    expect(empty.version).toBeNull();
    const saved = await ctx.service.write(ctx.project.id, "codex.user.config", {
      content: 'model = "gpt-5"\n',
      version: null,
    });
    expect(saved.exists).toBe(true);
    expect(saved.content).toBe('model = "gpt-5"\n');
    expect(saved.version).toBeTruthy();
    const reloaded = await ctx.service.read(ctx.project.id, "codex.user.config");
    expect(reloaded.content).toBe('model = "gpt-5"\n');
    await expect(
      ctx.service.write(ctx.project.id, "codex.user.config", {
        content: 'model = "other"\n',
        version: null,
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(ctx.service.read(ctx.project.id, "not-a-file")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    ctx.db.close();
  });

  it("creates missing project directories", async () => {
    const ctx = setup();
    const saved = await ctx.service.write(ctx.project.id, "codex.project.config", {
      content: 'model = "gpt-5-codex"\n',
      version: null,
    });
    expect(saved.exists).toBe(true);
    expect(saved.path).toBe(join(ctx.projectRoot, ".codex", "config.toml"));
    ctx.db.close();
  });

  it("lists, reads and writes your personal files without a project, and only those", async () => {
    const ctx = setup();
    const listing = await ctx.service.listPersonal();
    expect(listing.files.length).toBeGreaterThan(0);
    expect(listing.files.every((file) => file.scope === "user")).toBe(true);
    expect(listing.files.find((file) => file.id === "codex.user.config")?.path).toBe(
      join(ctx.codexRoot, "config.toml"),
    );
    const saved = await ctx.service.writePersonal("codex.user.config", {
      content: 'model = "gpt-5"\n',
      version: null,
    });
    expect(saved.content).toBe('model = "gpt-5"\n');
    // The same file through a project reads the same content.
    expect((await ctx.service.read(ctx.project.id, "codex.user.config")).content).toBe(
      'model = "gpt-5"\n',
    );
    // A project's file has no meaning without a project: refused, nothing written.
    await expect(ctx.service.readPersonal("codex.project.config")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      ctx.service.writePersonal("codex.project.config", { content: "x", version: null }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    ctx.db.close();
  });
});

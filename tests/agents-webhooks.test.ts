import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelAccessKey } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { AgentRepository } from "../apps/server/src/db/agent-repository.js";
import { ConversationRepository } from "../apps/server/src/db/conversation-repository.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { WebhookRepository } from "../apps/server/src/db/webhook-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { AgentService } from "../apps/server/src/services/agent-service.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { ProjectService } from "../apps/server/src/services/project-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { SecretBox } from "../apps/server/src/services/secret-box.js";
import { SettingsService } from "../apps/server/src/services/settings-service.js";
import { SkillsService } from "../apps/server/src/services/skills-service.js";
import { TaskService } from "../apps/server/src/services/task-service.js";
import { TranscriptService } from "../apps/server/src/services/transcript-service.js";
import { WebhookService } from "../apps/server/src/services/webhook-service.js";
import {
  FAKE_SELECTION,
  FakeAdapter,
  type FakeAdapterOptions,
  fakeInstallation,
} from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

async function setup(options: FakeAdapterOptions = {}) {
  FakeAdapter.reset();
  const dir = mkdtempSync(join(tmpdir(), "kith-agents-"));
  dirs.push(dir);
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  repos.saveRuntimeInstallation("codex", fakeInstallation("codex"));
  repos.saveRuntimeInstallation("opencode", fakeInstallation("opencode"));
  const events = new EventStore(db);
  const conversations = new ConversationRepository(db);
  const transcript = new TranscriptService(conversations, repos, events, logger);
  const git = new GitService();
  const runtimes = new RuntimeRegistry(config, repos, logger);
  const agentRepository = new AgentRepository(db);
  const settings = new SettingsService(config, repos);
  settings.updateProviders({ enabled: ["codex", "opencode"] });
  const agents = new AgentService(agentRepository, repos, runtimes, events, settings);
  const projects = new ProjectService(config, repos, events, git, runtimes, logger);
  const skills = new SkillsService(config, new SkillRepository(db), repos, events);
  const optionsState = { ...options };
  const tasks = new TaskService(repos, events, runtimes, skills, transcript, agents);

  const repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "README.md"), "agents\n");
  await git.initializeRepository(repo, true);
  const imported = await projects.importProject({
    path: repo,
    initializeGit: false,
    createInitialCommit: false,
    defaultSelection: FAKE_SELECTION,
  });
  const defaultAgent = agents.ensureProjectDefault(imported.project.id)!;
  return {
    dir,
    config,
    db,
    repos,
    events,
    agents,
    agentRepository,
    settings,
    runtimes,
    tasks,
    project: imported.project,
    defaultAgent,
    options: optionsState,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("reports the detected Codex identity only for the account folder that was probed", async () => {
  const { runtimes, repos } = await setup();
  const configRoot = "/tmp/codex-home";
  const native = runtimes.createProfile({
    runtime: "codex",
    label: "Personal",
    nativeConfigRoot: configRoot,
    configProfile: null,
    displayIdentity: "apiKey",
    validationStatus: "verified",
    isDefault: true,
  });
  const alternate = runtimes.createProfile({
    runtime: "codex",
    label: "API",
    nativeConfigRoot: "/tmp/codex-api",
    configProfile: null,
    displayIdentity: "API account",
    validationStatus: "verified",
  });
  const installation = { ...fakeInstallation("codex"), configRoot };
  const discover = (identity: string) =>
    runtimes.prime({
      refreshedAt: installation.discoveredAt,
      runtimes: [{ ...installation, account: { ...installation.account, identity } }],
    });
  discover("apiKey");
  discover("personal@example.invalid · plus");

  expect(runtimes.listProfiles().find(({ id }) => id === native.id)).toMatchObject({
    detectedIdentity: "personal@example.invalid · plus",
    isDefault: true,
  });
  expect(runtimes.listProfiles().find(({ id }) => id === alternate.id)).not.toHaveProperty(
    "detectedIdentity",
  );
  expect(repos.getRuntimeProfile(native.id)?.displayIdentity).toBe("apiKey");
  expect(repos.getRuntimeProfile(alternate.id)?.displayIdentity).toBe("API account");
});

it("refreshes pi's detected identity without replacing the saved identity", async () => {
  const { db, runtimes, repos } = await setup();
  try {
    const installation = fakeInstallation("pi");
    const discover = (identity: string) =>
      runtimes.prime({
        refreshedAt: installation.discoveredAt,
        runtimes: [{ ...installation, account: { ...installation.account, identity } }],
      });
    discover("openrouter, local-provider");
    const profile = runtimes.listProfiles().find(({ runtime }) => runtime === "pi")!;
    expect(profile.detectedIdentity).toBe("openrouter, local-provider");
    runtimes.updateProfile(profile.id, { displayIdentity: "Work account" });

    discover("openrouter");
    expect(runtimes.listProfiles().find(({ id }) => id === profile.id)).toMatchObject({
      detectedIdentity: "openrouter",
      displayIdentity: "Work account",
    });
    expect(repos.getRuntimeProfile(profile.id)?.displayIdentity).toBe("Work account");
  } finally {
    db.close();
  }
});

describe("project agents", () => {
  it("links project agents to global accounts", async () => {
    const ctx = await setup();
    const profile = ctx.runtimes.createProfile({
      runtime: "codex",
      label: "Codex work",
      nativeConfigRoot: "/tmp/codex-work",
      configProfile: null,
      displayIdentity: "work@example.com",
      validationStatus: "configured-but-unverified",
    });
    const agent = await ctx.agents.create(ctx.project.id, {
      name: "Codex work",
      runtime: "codex",
      profileId: profile.id,
      provider: "fake",
      model: "fake-model",
      reasoningEffort: null,
      enabled: true,
      isDefault: false,
      color: "#5cd07d",
    });
    expect(agent.profileId).toBe(profile.id);
    const opencodeProfile = ctx.runtimes.createProfile({
      runtime: "opencode",
      label: "OpenCode work",
      nativeConfigRoot: "/tmp/opencode-work",
      configProfile: null,
      displayIdentity: null,
      validationStatus: "configured-but-unverified",
    });
    await expect(
      ctx.agents.create(ctx.project.id, {
        name: "Wrong account",
        runtime: "codex",
        profileId: opencodeProfile.id,
        provider: "fake",
        model: "fake-model",
        reasoningEffort: null,
        enabled: true,
        isDefault: false,
        color: "#5cd07d",
      }),
    ).rejects.toMatchObject({ code: "MODEL_NOT_AVAILABLE" });
    ctx.db.close();
  });

  it("marks a default account without deleting profiles", async () => {
    const ctx = await setup();
    await ctx.runtimes.getInventory();
    const defaultProfile = ctx.runtimes
      .listProfiles()
      .find((profile) => profile.runtime === "codex" && profile.isDefault);
    expect(defaultProfile).toBeTruthy();
    const second = ctx.runtimes.createProfile({
      runtime: "codex",
      label: "Codex work",
      nativeConfigRoot: "/tmp/codex-work-2",
      configProfile: null,
      displayIdentity: "work@example.com",
      validationStatus: "configured-but-unverified",
    });
    expect(second.isDefault).toBe(false);
    const marked = ctx.runtimes.setDefaultProfile(second.id);
    expect(marked.isDefault).toBe(true);
    const codexProfiles = ctx.runtimes
      .listProfiles()
      .filter((profile) => profile.runtime === "codex");
    expect(codexProfiles.filter((profile) => profile.isDefault)).toHaveLength(1);
    expect(codexProfiles).toHaveLength(2);
    ctx.db.close();
  });

  it("filters project agents and account creation by enabled providers", async () => {
    const ctx = await setup();
    ctx.repos.updateProject(ctx.project.id, { enabledRuntimes: ["codex"] });
    await expect(
      ctx.agents.create(ctx.project.id, {
        name: "OpenCode",
        runtime: "opencode",
        profileId: null,
        provider: "fake",
        model: "fake-model",
        reasoningEffort: null,
        enabled: true,
        isDefault: false,
        color: "#5cd07d",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(ctx.agents.enabled(ctx.project.id)).toHaveLength(1);
    expect(ctx.agents.enabled(ctx.project.id)[0]?.runtime).toBe("codex");
    ctx.repos.updateProject(ctx.project.id, { enabledRuntimes: ["codex", "opencode"] });
    const opencode = await ctx.agents.create(ctx.project.id, {
      name: "OpenCode",
      runtime: "opencode",
      profileId: null,
      provider: "fake",
      model: "fake-model",
      reasoningEffort: null,
      enabled: true,
      isDefault: false,
      color: "#5cd07d",
    });
    expect(opencode.runtime).toBe("opencode");
    ctx.db.close();
  });

  it("treats globally disabled providers as unavailable for existing projects", async () => {
    const ctx = await setup();
    const opencode = await ctx.agents.create(ctx.project.id, {
      name: "OpenCode",
      runtime: "opencode",
      profileId: null,
      provider: "fake",
      model: "fake-model",
      reasoningEffort: null,
      enabled: true,
      isDefault: false,
      color: "#5cd07d",
    });
    ctx.settings.updateProviders({ enabled: ["opencode"] });
    const enabled = ctx.agents.enabled(ctx.project.id);
    expect(enabled.map((agent) => agent.runtime)).toEqual(["opencode"]);
    expect(ctx.agents.defaultAgent(ctx.project.id)?.id).toBe(opencode.id);
    await expect(
      ctx.agents.create(ctx.project.id, {
        name: "Codex rejected",
        runtime: "codex",
        profileId: null,
        provider: "fake",
        model: "fake-model",
        reasoningEffort: null,
        enabled: true,
        isDefault: false,
        color: "#5cd07d",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    ctx.db.close();
  });

  it("keeps an explicit custom selection when no project agent is chosen", async () => {
    const ctx = await setup();
    expect(ctx.agents.defaultAgent(ctx.project.id)?.runtime).toBe("codex");
    const task = ctx.tasks.createTask({
      projectId: ctx.project.id,
      title: "Custom OpenCode selection",
      prompt: "Use the selected runtime.",
      acceptanceCriteria: null,
      baseRef: ctx.project.baseRef,
      selection: {
        runtime: "opencode",
        profileId: null,
        provider: "fake",
        model: "fake-model",
        reasoningEffort: null,
      },
      mode: "direct",
      agentId: null,
      selectedSkills: [],
      priority: 2,
    });
    expect(task.agentId).toBeNull();
    expect(task.selection.runtime).toBe("opencode");
    expect(task.selection.model).toBe("fake-model");
    ctx.db.close();
  });

  it("derives task runtime selection from the chosen agent", async () => {
    const ctx = await setup();
    const second = await ctx.agents.create(ctx.project.id, {
      name: "OpenCode worker",
      runtime: "opencode",
      profileId: null,
      provider: "fake",
      model: "custom-model",
      reasoningEffort: null,
      enabled: true,
      isDefault: false,
      color: "#5cd07d",
    });
    const task = ctx.tasks.createTask({
      projectId: ctx.project.id,
      title: "Chosen agent",
      prompt: "P",
      baseRef: ctx.project.baseRef,
      selection: FAKE_SELECTION,
      mode: "direct",
      agentId: second.id,
      selectedSkills: [],
      priority: 2,
    });
    expect(task.agentId).toBe(second.id);
    expect(task.selection.runtime).toBe("opencode");
    expect(task.selection.model).toBe("custom-model");
    ctx.db.close();
  });
});

describe("webhooks", () => {
  it("encrypts the URL and delivers selected task events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-webhooks-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const db = new Database(config.dbPath, logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const project = repos.createProject({
      name: "Webhook Project",
      canonicalPath: join(dir, "project"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const task = repos.createTask({
      projectId: project.id,
      title: "Webhook task",
      prompt: "Do the thing",
      acceptanceCriteria: "It works",
      baseRef: "main",
      selection: FAKE_SELECTION,
      priority: 2,
    });
    const service = new WebhookService(
      new WebhookRepository(db),
      repos,
      events,
      new SecretBox(config.dataDir),
    );
    const webhook = service.create(project.id, {
      name: "Slack",
      kind: "slack.v1",
      url: "https://hooks.slack.com/services/TEST/TEST/TEST",
      secret: "shh",
      profile: "minimal",
      preset: "custom",
      events: ["task.awaiting_review"],
      graceSeconds: 0,
      enabled: true,
    });
    expect(webhook.urlHost).toBe("hooks.slack.com");
    expect(() =>
      service.create("no-such-project", {
        name: "Nowhere",
        kind: "slack.v1",
        url: "https://hooks.slack.com/services/TEST/TEST/TEST",
        secret: null,
        profile: "minimal",
        preset: "attention",
        events: [],
        graceSeconds: 0,
        enabled: false,
      }),
    ).toThrow("Project not found.");
    expect(webhook.hasSecret).toBe(true);
    expect(JSON.stringify(webhook)).not.toContain("hooks.slack.com/services");
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      service.start();
      events.append("task.awaiting_review", { taskId: task.id, projectId: project.id });
      const deliveries = await waitFor(
        () => service.deliveries(project.id, webhook.id),
        (items) => items.some((item) => item.status === "delivered"),
      );
      expect(deliveries[0]?.status).toBe("delivered");
      expect(calls[0]?.body).toContain("Webhook task");
      expect(calls[0]?.body).toContain("Ready for review");
      expect(calls[0]?.body).not.toContain("Do the thing");
      expect(calls[0]?.body).not.toContain("It works");
    } finally {
      service.stop();
      globalThis.fetch = originalFetch;
      db.close();
    }
  });

  it("supports Discord destinations and cezar-style event presets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-webhooks-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const db = new Database(config.dbPath, logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const project = repos.createProject({
      name: "Discord Project",
      canonicalPath: join(dir, "project"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const task = repos.createTask({
      projectId: project.id,
      title: "Discord task",
      prompt: "Secret prompt text",
      acceptanceCriteria: "Secret acceptance text",
      baseRef: "main",
      selection: FAKE_SELECTION,
      priority: 2,
    });
    const service = new WebhookService(
      new WebhookRepository(db),
      repos,
      events,
      new SecretBox(config.dataDir),
    );
    const attention = service.create(project.id, {
      name: "Attention",
      kind: "discord.v1",
      url: "https://discord.com/api/webhooks/123456/abcdef",
      secret: null,
      profile: "minimal",
      preset: "attention",
      events: [],
      graceSeconds: 0,
      enabled: true,
    });
    const all = service.create(project.id, {
      name: "Everything",
      kind: "discord.v1",
      url: "https://canary.discord.com/api/webhooks/123456/abcdef",
      secret: null,
      profile: "standard",
      preset: "all",
      events: [],
      graceSeconds: 0,
      enabled: true,
    });
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(init?.body ?? ""));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      service.start();
      events.append("task.merged", { taskId: task.id, projectId: project.id });
      await waitFor(
        () => service.deliveries(project.id, all.id),
        (items) => items.length === 1 && items[0]?.status === "delivered",
      );
      events.append("task.cancelled", { taskId: task.id, projectId: project.id });
      await waitFor(
        () => service.deliveries(project.id, all.id),
        (items) => items.length === 2 && items.every((item) => item.status === "delivered"),
      );
      expect(service.deliveries(project.id, attention.id)).toHaveLength(1);
      expect(service.deliveries(project.id, all.id)).toHaveLength(2);
      expect(service.list(project.id).map((item) => item.kind)).toEqual([
        "discord.v1",
        "discord.v1",
      ]);
      expect(calls[0]).toContain('"embeds"');
      expect(calls[0]).toContain("Task finished");
      expect(calls[0]).toContain("Discord task");
      expect(calls[0]).not.toContain("Secret prompt text");
      expect(calls[0]).not.toContain("Secret acceptance text");
    } finally {
      service.stop();
      globalThis.fetch = originalFetch;
      db.close();
    }
  });

  it("requires a passing test before activating a receiver", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-webhooks-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const db = new Database(config.dbPath, logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const project = repos.createProject({
      name: "Activation",
      canonicalPath: join(dir, "project"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const service = new WebhookService(
      new WebhookRepository(db),
      repos,
      events,
      new SecretBox(config.dataDir),
    );
    const webhook = service.create(project.id, {
      name: "Slack",
      kind: "slack.v1",
      url: "https://hooks.slack.com/services/TEST/TEST/TEST",
      secret: null,
      profile: "minimal",
      preset: "attention",
      events: [],
      graceSeconds: 0,
      enabled: false,
    });
    expect(() => service.update(project.id, webhook.id, { enabled: true })).toThrow(
      /successful test/,
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    try {
      const delivery = await service.test(project.id, webhook.id);
      expect(delivery.status).toBe("delivered");
      expect(service.list(project.id)[0]?.lastTest).toBe("success");
      expect(service.update(project.id, webhook.id, { enabled: true }).enabled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
    }
  });

  it("rejects non-Slack HTTPS destinations", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-webhooks-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const db = new Database(config.dbPath, logger);
    const repos = new Repositories(db);
    const events = new EventStore(db);
    const project = repos.createProject({
      name: "P",
      canonicalPath: join(dir, "p"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const service = new WebhookService(
      new WebhookRepository(db),
      repos,
      events,
      new SecretBox(config.dataDir),
    );
    expect(() =>
      service.create(project.id, {
        name: "Bad",
        kind: "slack.v1",
        url: "https://evil.example/hook",
        secret: null,
        profile: "minimal",
        preset: "custom",
        events: ["task.awaiting_review"],
        graceSeconds: 0,
        enabled: true,
      }),
    ).toThrow(/hooks.slack.com/);
    db.close();
  });
});

it("inherits workspace models, allows a project subset, and rejects disallowed task selections", async () => {
  const { agents, runtimes, project, settings, tasks, defaultAgent } = await setup();
  const installation = fakeInstallation("codex");
  const base = installation.models[0]!;
  const second = { ...base, id: "second-model" };
  const third = { ...base, id: "third-model" };
  runtimes.prime({
    runtimes: [{ ...installation, models: [base, second, third] }],
    refreshedAt: installation.discoveredAt,
  });
  const key = (id: string) => modelAccessKey(id, "fake");

  expect(agents.modelAccess.snapshot(project.id)[0]?.available).toHaveLength(3);
  agents.modelAccess.update("codex", null, [key(base.id), key(second.id)]);
  expect(agents.modelAccess.snapshot(project.id)[0]?.available.map((model) => model.id)).toEqual([
    base.id,
    second.id,
  ]);
  expect(() =>
    agents.modelAccess.update("codex", project.id, [key(base.id), key(third.id)]),
  ).toThrow("allowed by the workspace");
  agents.modelAccess.update("codex", project.id, [key(base.id)]);
  expect(() => agents.update(defaultAgent.id, { model: second.id })).toThrow(
    "outside this provider",
  );
  expect(() =>
    tasks.createTask({
      projectId: project.id,
      title: "Restricted model",
      prompt: "Check access",
      selection: { ...FAKE_SELECTION, model: second.id },
      selectedSkills: [],
      mode: "direct",
      supervisionEnabled: false,
      priority: 2,
    }),
  ).toThrow("outside this provider");
  settings.updateProviders({
    defaultModels: [{ runtime: "codex", provider: "fake", model: base.id, reasoningEffort: null }],
  });
  // A project's last model can't be removed globally.
  expect(() => agents.modelAccess.update("codex", null, [key(second.id)])).toThrow(
    "last available model",
  );
  agents.modelAccess.update("codex", project.id, null);
  // Leaving the default out moves it to the first allowed model instead of refusing.
  agents.modelAccess.update("codex", null, [key(second.id)]);
  expect(settings.providers().defaultModels.find((e) => e.runtime === "codex")?.model).toBe(
    second.id,
  );
  agents.modelAccess.update("codex", null, [key(base.id), key(second.id)]);
  expect(agents.modelAccess.snapshot(project.id)[0]?.available.map((model) => model.id)).toEqual([
    base.id,
    second.id,
  ]);
});

it("never guesses a model for Runtime default under an allowed list", async () => {
  const { agents, runtimes, project } = await setup();
  const installation = fakeInstallation("codex");
  const base = installation.models[0]!;
  const second = { ...base, id: "second-model" };
  runtimes.prime({
    runtimes: [{ ...installation, models: [base, second] }],
    refreshedAt: installation.discoveredAt,
  });
  const runtimeDefault = { ...FAKE_SELECTION, model: null, provider: null };
  // No list saved: the runtime chooses its own default.
  expect(agents.modelAccess.pin(runtimeDefault, project.id).model).toBeNull();
  agents.modelAccess.update("codex", null, [modelAccessKey(base.id, "fake")]);
  // With a list, Runtime default is held with a reason rather than mapped by list order.
  expect(agents.modelAccess.pin(runtimeDefault, project.id).model).toBeNull();
  expect(() => agents.modelAccess.resolve(runtimeDefault, project.id)).toThrow(
    "Choose a default model",
  );
  expect(agents.modelAccess.pin({ ...FAKE_SELECTION, model: base.id }, project.id)).toMatchObject({
    model: base.id,
    provider: "fake",
  });
  // A disallowed explicit model is left for the turn gate to hold with its reason.
  expect(agents.modelAccess.pin({ ...FAKE_SELECTION, model: second.id }, project.id).model).toBe(
    second.id,
  );
  expect(() =>
    agents.modelAccess.resolve({ ...FAKE_SELECTION, model: second.id }, project.id),
  ).toThrow("outside this provider");
});

it("makes the first allowed model the default when a list is saved without one", async () => {
  const { agents, runtimes, settings } = await setup();
  const installation = fakeInstallation("codex");
  const base = installation.models[0]!;
  const second = { ...base, id: "second-model" };
  const third = { ...base, id: "third-model" };
  runtimes.prime({
    runtimes: [{ ...installation, models: [base, second, third] }],
    refreshedAt: installation.discoveredAt,
  });
  const key = (id: string) => modelAccessKey(id, "fake");
  // Chosen in a different order: the first in Kith's listed order wins.
  agents.modelAccess.update("codex", null, [key(third.id), key(base.id)]);
  expect(settings.providers().defaultModels.find((e) => e.runtime === "codex")).toMatchObject({
    provider: "fake",
    model: base.id,
  });
  // A default you chose is kept.
  agents.modelAccess.update("codex", null, [key(second.id), key(base.id)]);
  expect(settings.providers().defaultModels.find((e) => e.runtime === "codex")?.model).toBe(
    base.id,
  );
});

it("moves a project's defaults onto its allowed list, in Kith's order", async () => {
  const { agents, agentRepository, runtimes, project, settings, defaultAgent } = await setup();
  const installation = fakeInstallation("codex");
  const base = installation.models[0]!;
  const second = { ...base, id: "second-model" };
  const third = { ...base, id: "third-model" };
  runtimes.prime({
    runtimes: [{ ...installation, models: [base, second, third] }],
    refreshedAt: installation.discoveredAt,
  });
  const key = (id: string) => modelAccessKey(id, "fake");
  settings.updateProviders({
    defaultModels: [{ runtime: "codex", provider: "fake", model: base.id, reasoningEffort: null }],
  });
  // An agent that inherits the global default, which this project's list leaves out.
  agentRepository.update(defaultAgent.id, { model: null, provider: null });
  agents.modelAccess.update("codex", project.id, [key(third.id), key(second.id)]);
  expect(agentRepository.get(defaultAgent.id)).toMatchObject({
    model: second.id,
    provider: "fake",
  });
  // The global default is untouched: other projects still use it.
  expect(settings.providers().defaultModels.find((e) => e.runtime === "codex")?.model).toBe(
    base.id,
  );
  // An agent's own model still on the list is kept; one left out moves.
  agents.modelAccess.update("codex", project.id, [key(second.id), key(third.id)]);
  expect(agentRepository.get(defaultAgent.id)?.model).toBe(second.id);
  agents.modelAccess.update("codex", project.id, [key(third.id)]);
  expect(agentRepository.get(defaultAgent.id)?.model).toBe(third.id);
  // Narrowing globally moves project agents too.
  agents.modelAccess.update("codex", project.id, null);
  agents.modelAccess.update("codex", null, [key(base.id)]);
  expect(agentRepository.get(defaultAgent.id)?.model).toBe(base.id);
});

it("moves an OpenCode installation's default onto the global list", async () => {
  const { agents, repos } = await setup();
  const managedInstall = fakeInstallation("opencode");
  const first = { ...managedInstall.models[0]!, id: "go/first", provider: "opencode" };
  const later = { ...first, id: "go/later" };
  const profile = repos.createRuntimeProfile({
    runtime: "opencode",
    label: "OpenCode v2",
    nativeConfigRoot: null,
    configProfile: null,
    displayIdentity: null,
    validationStatus: "configured-but-unverified",
    openCode: {
      executable: "/opt/opencode2",
      installation: { ...managedInstall, models: [first, later] },
      defaultModel: first.id,
    },
  });
  agents.modelAccess.update("opencode", null, [modelAccessKey(later.id, "opencode")]);
  expect(repos.getRuntimeProfile(profile.id)?.openCode?.defaultModel).toBe(later.id);
});

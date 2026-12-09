/**
 * Page agents follow Settings → Providers the way task agents do: only turned-on providers and
 * allowed models, the provider's default model, the account Kith picks (its login linked into
 * the page home and written back there), the executable from settings, the account's usage hold,
 * and the session slots tasks are admitted by. A real `createApp` on a temp data folder; every
 * provider folder is a temporary stand-in, never the user's own.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  NativeSession,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
  SandboxBinding,
  SessionStartInput,
} from "@kith/adapter-contract";
import type { Page, RuntimeName } from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FAKE_SELECTION, fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const apps: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.shutdown().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Turn = (scope: { emit(event: NormalizedRuntimeEvent): void; home: string }) => Promise<void>;

const reply: Turn = async ({ emit }) => {
  emit({ type: "message.delta", text: "Done.", itemId: null });
  emit({ type: "turn.completed", nativeTurnId: null, status: "completed" });
};

/** A page agent that runs one scripted turn and records where and on which account it ran. */
class ScriptedAdapter implements AgentRuntimeAdapter {
  readonly supportsCommandTool = true;
  constructor(
    readonly runtime: RuntimeName,
    private readonly home: string,
    private readonly turn: Turn,
  ) {}
  async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    const session: NativeSession = {
      nativeSessionId: "native",
      nativeThreadId: null,
      cwd: input.cwd,
    };
    context.emit({ type: "session.created", nativeSessionId: "native", nativeThreadId: null });
    return session;
  }
  async startTurn(_input: unknown, context: RuntimeAdapterContext) {
    void this.turn({ emit: (event) => context.emit(event), home: this.home }).catch(
      (error: unknown) => context.emit({ type: "turn.failed", message: String(error) }),
    );
  }
  async interrupt(context?: RuntimeAdapterContext) {
    context?.emit({ type: "turn.completed", nativeTurnId: null, status: "interrupted" });
  }
  async resume(session: NativeSession) {
    return { resumed: true, session, messages: [] };
  }
  async dispose() {}
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function codexInstallation() {
  const codex = fakeInstallation("codex");
  return {
    ...codex,
    models: [
      ...codex.models,
      {
        ...codex.models[0]!,
        id: "reasoner",
        displayName: "Reasoner",
        reasoningEfforts: ["low", "high"],
      },
    ],
  };
}

interface Options {
  /** Run the app's own adapter (no scripted one): the executable from settings is spawned. */
  realAdapter?: boolean;
  codexExecutable?: string;
  opencodeExecutable?: string;
}

const OPENCODE_MODEL = "opencode-go/deepseek-v4.1-flash";
function opencodeInstallation() {
  const opencode = fakeInstallation("opencode");
  return {
    ...opencode,
    models: [
      { ...opencode.models[0]!, provider: "opencode", id: OPENCODE_MODEL, displayName: "Flash" },
    ],
  };
}

const PI_MODEL = "opencode-go/deepseek-v4.1-flash";
const PI_LOCAL = "intuition/unsloth/Qwen3.8-27B-GGUF";
/** pi lists its models by provider and the provider's own id, as discovery stores them. */
function piInstallation() {
  const pi = fakeInstallation("pi");
  const model = (provider: string, id: string, displayName: string) => ({
    ...pi.models[0]!,
    provider,
    id,
    displayName,
  });
  return {
    ...pi,
    models: [
      model("opencode-go", "deepseek-v4.1-flash", "Flash"),
      model("anthropic", "claude-x", "Claude X"),
      { ...model("intuition", "unsloth/Qwen3.8-27B-GGUF", "Qwen"), contextWindow: 32768 },
    ],
  };
}

async function setup(options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kith-pages-providers-"));
  dirs.push(dir);
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  const turns: Turn[] = [];
  const adapters: Array<{ runtime: RuntimeName; home: string; profileId: string | null }> = [];
  const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  // The CLIs' usual folders are stand-ins too: nothing here reaches the user's own.
  const usual = join(dir, "usual");
  mkdirSync(usual, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", usual);
  // OpenCode's XDG folders (its default account) are stand-ins as well.
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"])
    vi.stubEnv(name, join(usual, name.toLowerCase()));
  // pi's folder (its default account) too.
  vi.stubEnv("PI_CODING_AGENT_DIR", join(usual, "pi-agent"));
  const app = await createApp(
    {
      dataDir: join(dir, "data"),
      codexConfigRoot: usual,
      port: 0,
      projectsRoot: join(dir, "projects"),
      ...(options.codexExecutable ? { codexExecutable: options.codexExecutable } : {}),
      ...(options.opencodeExecutable ? { opencodeExecutable: options.opencodeExecutable } : {}),
    },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [
          codexInstallation(),
          fakeInstallation("claude"),
          opencodeInstallation(),
          piInstallation(),
        ],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      pageSessions: {
        ...(options.realAdapter
          ? {}
          : {
              createAdapter: (runtime: RuntimeName, home: string, profileId: string | null) => {
                adapters.push({ runtime, home, profileId });
                return new ScriptedAdapter(runtime, home, turns.shift() ?? reply);
              },
            }),
        createSandbox: (sandbox: { providerHome: { root: string } }): SandboxBinding => ({
          providerRoot: sandbox.providerHome.root,
          spawn: (command, args, spawnOptions) => {
            spawned.push({ command, args, env: spawnOptions.env });
            throw new Error("no process in tests");
          },
        }),
      },
    },
  );
  apps.push(app);
  app.settings.updateProviders({ enabled: ["codex", "claude"] });
  // Each provider's default account: a stand-in folder with a login.
  const account = (
    runtime: "codex" | "claude",
    name: string,
    configProfile: string | null = null,
  ) => {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    const file = join(root, runtime === "codex" ? "auth.json" : ".credentials.json");
    writeFileSync(file, JSON.stringify({ tokens: { account_id: "acct-1" }, who: name }));
    const profile = app.runtimes.createProfile({
      runtime,
      label: name,
      nativeConfigRoot: root,
      configProfile,
      displayIdentity: null,
      validationStatus: "verified",
      isDefault: true,
    });
    return { root, file, profile };
  };
  const projectRow = app.repos.createProject({
    name: "P",
    canonicalPath: project,
    gitCommonDir: null,
    isGitRepo: false,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const base = `http://127.0.0.1:${app.server.port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : null) as any };
  };
  const create = (overrides: Record<string, unknown> = {}) =>
    call("POST", "/api/pages", {
      request: "Make a plan.",
      projectId: null,
      folders: [],
      pointAt: [],
      runtime: "codex",
      model: "fake-model",
      ...overrides,
    });
  const idle = (pageId: string) =>
    until(() => {
      const page = app.pages.get(pageId);
      return (
        page !== null &&
        page.status !== "working" &&
        app.pages.repository.nextQueued(pageId) === null &&
        !app.pageSessions.running(pageId)
      );
    }, "the page to finish");
  const systemTexts = (pageId: string) =>
    app.pages.repository
      .messages(pageId, { limit: 200 })
      .filter((message) => message.role === "system")
      .map((message) => message.text);
  const pageHome = (pageId: string, runtime: string) =>
    join(app.config.dataDir, "page-homes", pageId, runtime);
  return {
    dir,
    app,
    call,
    create,
    idle,
    turns,
    adapters,
    spawned,
    account,
    projectRow,
    systemTexts,
    pageHome,
    usual,
  };
}

describe("page agents follow the global provider settings", () => {
  it("offers only the providers turned on, and refuses one turned off", async () => {
    const t = await setup();
    t.account("codex", "codex-a");
    t.app.settings.updateProviders({ enabled: ["codex"] });
    const options = await t.call("GET", "/api/pages/options");
    expect(options.json.agents.map((agent: { runtime: string }) => agent.runtime)).toEqual([
      "codex",
    ]);

    const refused = await t.create({ runtime: "claude" });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("Claude Code is turned off");
    expect(t.app.pages.list()).toEqual([]);

    const made = await t.create();
    expect(made.status).toBe(201);
    await t.idle(made.json.id);
    const switched = await t.call("POST", `/api/pages/${made.json.id}/agent`, {
      runtime: "claude",
      model: "fake-model",
    });
    expect(switched.status).toBe(400);
    expect(t.app.pages.get(made.json.id)).toMatchObject({ runtime: "codex" });
  });

  it("refuses a provider turned off for the page's project", async () => {
    const t = await setup();
    t.account("codex", "codex-a");
    t.app.repos.updateProject(t.projectRow.id, { enabledRuntimes: ["claude"] });
    const refused = await t.create({ projectId: t.projectRow.id });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("Codex is turned off");
    // The options for a page of that project offer only what the project turns on.
    const scoped = await t.call("GET", `/api/pages/options?projectId=${t.projectRow.id}`);
    expect(scoped.json.agents.map((agent: { runtime: string }) => agent.runtime)).toEqual([
      "claude",
    ]);
    const all = await t.call("GET", "/api/pages/options");
    expect(all.json.agents.map((agent: { runtime: string }) => agent.runtime)).toEqual([
      "codex",
      "claude",
    ]);
    expect((await t.call("GET", "/api/pages/options?projectId=nope")).status).toBe(404);
  });

  it("scopes the offered models to the project's model access list", async () => {
    const t = await setup();
    t.app.repos.updateProject(t.projectRow.id, { enabledRuntimes: ["codex", "claude"] });
    t.app.agents.modelAccess.update("codex", t.projectRow.id, [
      JSON.stringify(["fake", "reasoner"]),
    ]);
    const scoped = await t.call("GET", `/api/pages/options?projectId=${t.projectRow.id}`);
    expect(scoped.json.agents[0].models.map((model: { id: string }) => model.id)).toEqual([
      "reasoner",
    ]);
    expect(scoped.json.agents[0].defaultModel).toBe("reasoner");
    const all = await t.call("GET", "/api/pages/options");
    expect(all.json.agents[0].models).toHaveLength(2);
  });

  it("names the provider's default model, and offers only the models the access list allows", async () => {
    const t = await setup();
    t.app.settings.updateProviders({
      defaultModels: [
        { runtime: "codex", provider: "fake", model: "reasoner", reasoningEffort: null },
      ],
    });
    let options = await t.call("GET", "/api/pages/options");
    expect(options.json.agents[0]).toMatchObject({ runtime: "codex", defaultModel: "reasoner" });
    // No default model set: the first model offered.
    expect(options.json.agents[1]).toMatchObject({ runtime: "claude", defaultModel: "fake-model" });

    t.app.agents.modelAccess.update("codex", null, [JSON.stringify(["fake", "reasoner"])]);
    options = await t.call("GET", "/api/pages/options");
    expect(options.json.agents[0].models.map((model: { id: string }) => model.id)).toEqual([
      "reasoner",
    ]);
    const refused = await t.create({ model: "fake-model" });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("has no model fake-model");
  });

  it("runs on the default account: the page home links its login, and a refreshed login goes back there", async () => {
    const t = await setup();
    t.account("codex", "codex-a");
    const b = t.account("codex", "codex-b");
    const a = join(t.dir, "codex-a", "auth.json");
    const fresh = JSON.stringify({ tokens: { account_id: "acct-1" }, refreshed: true });
    t.turns.push(async (scope) => {
      // The CLI refreshes its token by rename: a regular file where the link was.
      const entry = join(scope.home, "auth.json");
      unlinkSync(entry);
      writeFileSync(entry, fresh);
      const later = new Date(Date.now() + 60_000);
      utimesSync(entry, later, later);
      await reply(scope);
    });
    const made = await t.create();
    expect(made.status).toBe(201);
    const page = made.json as Page;
    await t.idle(page.id);
    expect(t.adapters).toEqual([
      { runtime: "codex", home: t.pageHome(page.id, "codex"), profileId: b.profile.id },
    ]);
    expect(readlinkSync(join(t.pageHome(page.id, "codex"), "auth.json"))).toBe(b.file);
    expect(readFileSync(b.file, "utf8")).toBe(fresh);
    expect(readFileSync(a, "utf8")).not.toBe(fresh);
  });

  it("runs Claude Code on its default account's config folder", async () => {
    const t = await setup();
    const c = t.account("claude", "claude-b");
    const made = await t.create({ runtime: "claude" });
    await t.idle(made.json.id);
    expect(t.adapters[0]).toMatchObject({ runtime: "claude", profileId: c.profile.id });
    expect(readlinkSync(join(t.pageHome(made.json.id, "claude"), ".credentials.json"))).toBe(
      c.file,
    );
  });

  // Codex's executable is set by KITH_CODEX_EXECUTABLE (config), not in Settings, and the old page
  // code read the same config: this checks the app's own adapter (the task factory) runs in the
  // page home on the account's login without the account's config profile, not a new setting.
  it("runs the app's own Codex adapter in the page home, on the account's login, without its config profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-exe-"));
    dirs.push(dir);
    const executable = join(dir, "my-codex");
    writeFileSync(executable, "#!/bin/sh\nexit 1\n");
    chmodSync(executable, 0o755);
    const t = await setup({ realAdapter: true, codexExecutable: executable });
    const b = t.account("codex", "codex-b", "work");
    const made = await t.create();
    await t.idle(made.json.id);
    expect(t.spawned.length).toBeGreaterThan(0);
    const run = t.spawned[0]!;
    expect(run.command).toBe(realpathSync(executable));
    expect(run.env.CODEX_HOME).toBe(t.pageHome(made.json.id, "codex"));
    // The account's config profile lives in its own config.toml, which the page home lacks.
    expect(run.args.join(" ")).not.toContain("profile=work");
    // Commands in a plain shell: a login shell's profile reorders PATH (macOS) past Kith's git.
    expect(run.args).toEqual(expect.arrayContaining(["-c", "allow_login_shell=false"]));
    expect(readlinkSync(join(t.pageHome(made.json.id, "codex"), "auth.json"))).toBe(b.file);
  });

  it("holds the page while its account's login is on hold, and does not start the agent", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    t.app.repos.setLoginHold({
      accountKey: `codex:${b.profile.id}`,
      until: resetsAt,
      reason: "usage limit",
      createdAt: new Date().toISOString(),
    });
    const made = await t.create();
    const page = made.json as Page;
    await until(() => t.app.pages.get(page.id)?.status === "needs_you", "the hold");
    expect(t.app.pages.repository.get(page.id)!.usageHoldUntil).toBe(resetsAt);
    expect(t.systemTexts(page.id).at(-1)).toMatch(
      /^Codex ran out of usage until .+\. Continue with Claude Code\?$/,
    );
    expect(t.adapters).toEqual([]);
    expect(t.app.pages.repository.nextQueued(page.id)).not.toBeNull();
  });

  it("a page session's usage limit holds the account for tasks too", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    t.turns.push(async ({ emit }) => {
      emit({
        type: "turn.failed",
        message: "You've hit your usage limit.",
        payload: { usageLimit: { resetsAt } },
      });
    });
    const made = await t.create();
    await until(() => t.app.pages.get(made.json.id)?.status === "needs_you", "the hold");
    expect(t.app.repos.listLoginHolds()).toMatchObject([
      { accountKey: `codex:${b.profile.id}`, until: resetsAt },
    ]);
  });

  it("counts toward Max agents per account: waits while the account is full, then runs", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    t.app.runtimes.updateProfile(b.profile.id, { maxSessions: 1 });
    const accountKey = `codex:${b.profile.id}`;
    const limits = t.app.coordinator.slotLimits();
    expect(
      t.app.coordinator.workflows.claimSlot(
        "task-1",
        "exec-1",
        { accountKey, kind: "agent" },
        limits,
      ).ok,
    ).toBe(true);
    const made = await t.create();
    const page = made.json as Page;
    await until(
      () => t.systemTexts(page.id).some((text) => text.includes("account full")),
      "waiting",
    );
    expect(t.systemTexts(page.id).filter((text) => text.includes("account full"))).toHaveLength(1);
    expect(t.adapters).toEqual([]);
    expect(t.app.pages.repository.nextQueued(page.id)).not.toBeNull();

    // While the page runs, its session holds the account's slot: a task waits for it.
    let finish = () => {};
    t.turns.push(
      (scope) =>
        new Promise<void>((resolve) => {
          finish = () => {
            void reply(scope).then(resolve);
          };
        }),
    );
    t.app.coordinator.workflows.release("exec-1");
    await until(() => t.adapters.length === 1, "the page to start", 5000);
    await until(() => t.app.pageSessions.running(page.id), "the page to run");
    expect(t.app.coordinator.workflows.runningSessions()).toMatchObject([
      { taskId: page.id, accountKey, kind: "lead" },
    ]);
    expect(
      t.app.coordinator.workflows.claimSlot(
        "task-1",
        "exec-2",
        { accountKey, kind: "agent" },
        limits,
      ),
    ).toMatchObject({ ok: false, reason: "login" });
    finish();
    await t.idle(page.id);
    expect(t.app.coordinator.workflows.runningSessions()).toEqual([]);
  });

  it("a page waiting for a slot can be stopped: its message is not sent", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    t.app.runtimes.updateProfile(b.profile.id, { maxSessions: 1 });
    const accountKey = `codex:${b.profile.id}`;
    t.app.coordinator.workflows.claimSlot(
      "task-1",
      "exec-1",
      { accountKey, kind: "agent" },
      t.app.coordinator.slotLimits(),
    );
    const page = (await t.create()).json as Page;
    await until(() => t.app.pageSessions.waitingFor(page.id) !== null, "waiting");
    const detail = await t.call("GET", `/api/pages/${page.id}`);
    expect(detail.json.waiting).toContain("account full");
    expect((await t.call("POST", `/api/pages/${page.id}/stop`)).status).toBe(204);
    expect(t.app.pageSessions.waitingFor(page.id)).toBeNull();
    expect((await t.call("GET", `/api/pages/${page.id}`)).json.waiting).toBeNull();
    expect(t.app.pages.get(page.id)!.status).toBe("interrupted");
    expect(t.app.pages.repository.nextQueued(page.id)).toBeNull();
    const user = t.app.pages.repository
      .messages(page.id, { limit: 50 })
      .filter((m) => m.role === "user");
    expect(user.map((m) => m.status)).toEqual(["interrupted"]);
    expect(t.systemTexts(page.id).at(-1)).toContain("your message was not sent");
    // The account frees up: nothing starts.
    t.app.coordinator.workflows.release("exec-1");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(t.adapters).toEqual([]);
  });

  it("a login held until Resume now: says so once, then starts quietly once resumed", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    const accountKey = `codex:${b.profile.id}`;
    t.app.repos.setLoginHold({
      accountKey,
      until: null,
      reason: "usage limit",
      createdAt: new Date().toISOString(),
    });
    const page = (await t.create()).json as Page;
    await until(() => t.app.pages.get(page.id)?.status === "needs_you", "the hold");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(t.systemTexts(page.id).filter((text) => text.includes("ran out of usage"))).toEqual([
      "Codex ran out of usage. Continue with Claude Code?",
    ]);
    expect(t.adapters).toEqual([]);
    t.app.coordinator.resumeLogin(accountKey);
    await until(() => t.adapters.length === 1, "the page to start after Resume now");
    await t.idle(page.id);
    expect(t.systemTexts(page.id).filter((text) => text.includes("ran out of usage"))).toHaveLength(
      1,
    );
  });

  it("looks for a slot every 250 ms", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    t.app.runtimes.updateProfile(b.profile.id, { maxSessions: 1 });
    const accountKey = `codex:${b.profile.id}`;
    t.app.coordinator.workflows.claimSlot(
      "task-1",
      "exec-1",
      { accountKey, kind: "agent" },
      t.app.coordinator.slotLimits(),
    );
    const page = (await t.create()).json as Page;
    await until(() => t.app.pageSessions.waitingFor(page.id) !== null, "waiting");
    t.app.coordinator.workflows.release("exec-1");
    const released = Date.now();
    await until(() => t.adapters.length === 1, "the page to start");
    expect(Date.now() - released).toBeLessThan(600);
    await t.idle(page.id);
  });

  it("a retry that fails is logged and tried again later", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    t.app.runtimes.updateProfile(b.profile.id, { maxSessions: 1 });
    const accountKey = `codex:${b.profile.id}`;
    const limits = t.app.coordinator.slotLimits;
    t.app.coordinator.workflows.claimSlot(
      "task-1",
      "exec-1",
      { accountKey, kind: "agent" },
      limits(),
    );
    const page = (await t.create()).json as Page;
    await until(() => t.app.pageSessions.waitingFor(page.id) !== null, "waiting");
    let failures = 0;
    t.app.coordinator.slotLimits = () => {
      if (failures++ < 2) throw new Error("database is locked");
      return limits();
    };
    t.app.coordinator.workflows.release("exec-1");
    await until(() => t.adapters.length === 1, "the page to start after the failed retries");
    expect(failures).toBeGreaterThan(2);
    await t.idle(page.id);
  });

  it("switching the agent while the page waits keeps the message and starts it on the new agent", async () => {
    const t = await setup();
    const b = t.account("codex", "codex-b");
    t.account("claude", "claude-b");
    t.app.runtimes.updateProfile(b.profile.id, { maxSessions: 1 });
    t.app.coordinator.workflows.claimSlot(
      "task-1",
      "exec-1",
      { accountKey: `codex:${b.profile.id}`, kind: "agent" },
      t.app.coordinator.slotLimits(),
    );
    const page = (await t.create()).json as Page;
    await until(() => t.app.pageSessions.waitingFor(page.id) !== null, "waiting");
    const switched = await t.call("POST", `/api/pages/${page.id}/agent`, {
      runtime: "claude",
      model: "fake-model",
    });
    expect(switched.status).toBe(200);
    await until(() => t.adapters.length === 1, "the page to start on Claude Code");
    await t.idle(page.id);
    expect(t.adapters[0]!.runtime).toBe("claude");
    const user = t.app.pages.repository
      .messages(page.id, { limit: 50 })
      .filter((m) => m.role === "user");
    expect(user.map((m) => [m.text, m.status])).toEqual([["Make a plan.", "done"]]);
    expect(t.systemTexts(page.id).some((text) => text.includes("not sent"))).toBe(false);
  });

  it("offers OpenCode when it is turned on, and refuses it when it is off", async () => {
    const t = await setup();
    const off = await t.call("GET", "/api/pages/options");
    expect(off.json.agents.map((agent: { runtime: string }) => agent.runtime)).toEqual([
      "codex",
      "claude",
    ]);
    const refused = await t.create({ runtime: "opencode", model: OPENCODE_MODEL });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("OpenCode is turned off");

    t.app.settings.updateProviders({ enabled: ["codex", "claude", "opencode"] });
    const on = await t.call("GET", "/api/pages/options");
    expect(
      on.json.agents.find((agent: { runtime: string }) => agent.runtime === "opencode"),
    ).toMatchObject({ label: "OpenCode", models: [{ id: OPENCODE_MODEL, label: "Flash" }] });
    t.account("codex", "codex-a");
    const made = await t.create();
    await t.idle(made.json.id);
    const switched = await t.call("POST", `/api/pages/${made.json.id}/agent`, {
      runtime: "opencode",
      model: OPENCODE_MODEL,
    });
    expect(switched.status).toBe(200);
    expect(t.app.pages.get(made.json.id)).toMatchObject({ runtime: "opencode" });
  });

  it("runs the app's own OpenCode adapter in the page's OpenCode home, with only the model's provider login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-exe-"));
    dirs.push(dir);
    const executable = join(dir, "my-opencode");
    writeFileSync(executable, "#!/bin/sh\nexit 1\n");
    chmodSync(executable, 0o755);
    const t = await setup({ realAdapter: true, opencodeExecutable: executable });
    t.app.settings.updateProviders({ enabled: ["codex", "claude", "opencode"] });
    // The default account: OpenCode's own XDG folders (stand-ins), its login file holding two providers.
    const data = join(t.usual, "xdg_data_home", "opencode");
    mkdirSync(data, { recursive: true });
    writeFileSync(
      join(data, "auth.json"),
      JSON.stringify({
        "opencode-go": { type: "api", key: "go" },
        openrouter: { type: "api", key: "other" },
      }),
    );
    const made = await t.create({ runtime: "opencode", model: OPENCODE_MODEL });
    expect(made.status).toBe(201);
    await t.idle(made.json.id);
    expect(t.spawned.length).toBeGreaterThan(0);
    const run = t.spawned[0]!;
    expect(run.command).toBe(realpathSync(executable));
    expect(run.args).toEqual(["acp"]);
    const home = t.pageHome(made.json.id, "opencode");
    expect(run.env).toMatchObject({
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      // OpenCode reads no Claude Code settings, skills or CLAUDE.md of the user in a page session.
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    });
    expect(JSON.parse(readFileSync(join(home, "data", "opencode", "auth.json"), "utf8"))).toEqual({
      "opencode-go": { type: "api", key: "go" },
    });
  });

  /** pi's default account: its own folder, with a model server of your own in models.json. */
  const piAccount = (t: Awaited<ReturnType<typeof setup>>) => {
    const account = join(t.dir, "pi-a");
    mkdirSync(account, { recursive: true });
    writeFileSync(
      join(account, "models.json"),
      JSON.stringify({
        providers: {
          intuition: { baseUrl: "http://intuition.local:1234/v1", models: [] },
          anthropic: { modelOverrides: {} },
        },
      }),
    );
    t.app.runtimes.createProfile({
      runtime: "pi",
      label: "pi-a",
      nativeConfigRoot: account,
      configProfile: null,
      displayIdentity: null,
      validationStatus: "verified",
      isDefault: true,
    });
    return account;
  };

  it("offers Pi when it is turned on, and refuses it when it is off", async () => {
    const t = await setup();
    piAccount(t);
    const refused = await t.create({ runtime: "pi", model: PI_MODEL });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("pi is turned off");
    t.app.settings.updateProviders({ enabled: ["codex", "claude", "pi"] });
    const on = await t.call("GET", "/api/pages/options");
    // Each model by its provider and id; only those whose model servers a page can reach:
    // OpenCode's service, and the servers in pi's models.json.
    expect(
      on.json.agents.find((agent: { runtime: string }) => agent.runtime === "pi"),
    ).toMatchObject({
      label: "pi",
      models: [
        { id: PI_MODEL, label: "Flash" },
        { id: PI_LOCAL, label: "Qwen", contextWindow: 32768 },
      ],
    });
    const unreachable = await t.create({ runtime: "pi", model: "anthropic/claude-x" });
    expect(unreachable.status).toBe(400);
    expect(unreachable.json.error.message).toBe(
      "A page made by pi reaches only OpenCode's service and the model servers in pi's models.json, not anthropic. Pick another model.",
    );
    const made = await t.create({ runtime: "pi", model: PI_MODEL });
    expect(made.status).toBe(201);
    await t.idle(made.json.id);
    expect(t.adapters.map((adapter) => adapter.runtime)).toEqual(["pi"]);
    expect(t.adapters[0]!.home).toBe(t.pageHome(made.json.id, "pi"));
  });

  it("runs the app's own pi adapter in the page's pi folder, with only the model's provider login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-exe-"));
    dirs.push(dir);
    const executable = join(dir, "my-pi");
    writeFileSync(executable, "#!/bin/sh\nexit 1\n");
    chmodSync(executable, 0o755);
    vi.stubEnv("KITH_PI_EXECUTABLE", executable);
    const t = await setup({ realAdapter: true });
    t.app.settings.updateProviders({ enabled: ["codex", "claude", "pi"] });
    // The default account: its own pi folder, its login file holding two providers.
    const account = piAccount(t);
    writeFileSync(
      join(account, "auth.json"),
      JSON.stringify({
        "opencode-go": { type: "api_key", key: "go" },
        openrouter: { type: "api_key", key: "other" },
      }),
    );
    writeFileSync(join(account, "AGENTS.md"), "the user's own\n");
    const made = await t.create({ runtime: "pi", model: PI_MODEL });
    expect(made.status).toBe(201);
    await t.idle(made.json.id);
    expect(t.spawned.length).toBeGreaterThan(0);
    const run = t.spawned[0]!;
    expect(run.command).toBe(realpathSync(executable));
    const home = t.pageHome(made.json.id, "pi");
    expect(run.args.slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(run.args[run.args.indexOf("--session-dir") + 1]).toBe(join(home, "kith-sessions"));
    expect(run.args[run.args.indexOf("--model") + 1]).toBe(PI_MODEL);
    expect(run.args[run.args.indexOf("--tools") + 1]).toBe(
      "+submit_page,+preview_page,+request_library,+request_folder",
    );
    expect(run.env.PI_CODING_AGENT_DIR).toBe(home);
    expect(run.env.KITH_BRIDGE_TOKEN).toBeTruthy();
    expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))).toEqual({
      "opencode-go": { type: "api_key", key: "go" },
    });
    expect(existsSync(join(home, "AGENTS.md"))).toBe(false);
  });
});

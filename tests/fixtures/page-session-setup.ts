import { spawn as spawnProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  NativeSession,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
  SandboxBinding,
  SessionStartInput,
  TurnInput,
} from "@kith/adapter-contract";
import type { CreatePageInput, EventEnvelope, RuntimeName } from "@kith/contracts";
import { loadConfig } from "../../apps/server/src/config.js";
import { Database } from "../../apps/server/src/db/database.js";
import { EventStore } from "../../apps/server/src/db/event-store.js";
import { PageRepository } from "../../apps/server/src/db/page-repository.js";
import { Repositories } from "../../apps/server/src/db/repositories.js";
import { SkillRepository } from "../../apps/server/src/db/skill-repository.js";
import { createLogger, type Logger } from "../../apps/server/src/logger.js";
import type { PageRenderer } from "../../apps/server/src/pages/page-renderer.js";
import { PageService } from "../../apps/server/src/pages/page-service.js";
import { PageSessionService } from "../../apps/server/src/pages/page-session.js";
import type { SandboxSessionOptions } from "../../apps/server/src/sandbox/sandbox-manager.js";
import { SkillsService } from "../../apps/server/src/services/skills-service.js";
import { FAKE_SELECTION } from "./fake-adapter.js";
import { scaled } from "./time-scale.js";

/**
 * A page service and page sessions on a temp data folder, with scripted agents: what the page
 * session tests (and the page upgrade tests) run on. Call `cleanUp` after each test.
 */
const quietLogger = createLogger({ toStdout: false, level: "error" });
/** Temp folders removed by `cleanUp`. */
export const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

/** Ends the sessions and removes the folders of the tests so far. */
export async function cleanUp(): Promise<void> {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** What a scripted turn can do: emit events and call the session's command tool. */
export interface TurnScope {
  input: TurnInput;
  start: SessionStartInput;
  emit(event: NormalizedRuntimeEvent): void;
  submit(command: unknown): Promise<{ ok: boolean; text: string }>;
  /** The page's work folder. */
  work: string;
}
export type Script = (scope: TurnScope) => Promise<void>;

/** What a test can make the next adapters do. */
interface Control {
  /** createAdapter throws this. */
  adapterError: Error | null;
  /** createSession refuses to resume. */
  failResume: boolean;
  /** Runs when an adapter is disposed (its session's process ends). */
  onDispose: ((adapter: ScriptedAdapter) => void) | null;
  /** createSession reports this as an error event (the agent opens anyway). */
  openError: string | null;
  /** createSession starts its CLI through the sandbox, with Kith's environment. */
  spawn: boolean;
}

/** A setting each runtime's adapter sets for its session itself (the fake sets them all). */
export const ADAPTER_SETTINGS = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
  KITH_COMMAND_TOOLS: "[]",
};
/** A fake agent: records what it was opened with and runs one script per turn. */
export class ScriptedAdapter implements AgentRuntimeAdapter {
  readonly supportsCommandTool = true;
  start: SessionStartInput | null = null;
  prompts: string[] = [];
  disposed = false;
  private context: RuntimeAdapterContext | null = null;
  constructor(
    readonly runtime: RuntimeName,
    readonly profileConfigRoot: string,
    private readonly next: () => Script,
    private readonly sessionNumber: number,
    private readonly control: Control,
  ) {}

  async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.start = input;
    this.context = context;
    if (this.control.spawn)
      try {
        // Kith's environment, plus a setting the adapter itself sets for this session.
        input.sandbox?.spawn("agent", [], {
          cwd: input.cwd,
          env: { ...process.env, ...ADAPTER_SETTINGS },
        });
      } catch {
        // no process in tests
      }
    if (input.resumeSession && this.control.failResume) throw new Error("no such session");
    if (this.control.openError) context.emit({ type: "error", message: this.control.openError });
    const session: NativeSession = input.resumeSession ?? {
      nativeSessionId: `native-${this.sessionNumber}`,
      nativeThreadId: null,
      cwd: input.cwd,
    };
    context.emit({
      type: "session.created",
      nativeSessionId: session.nativeSessionId,
      nativeThreadId: session.nativeThreadId,
    });
    return session;
  }

  async startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    this.prompts.push(input.text);
    const script = this.next();
    const start = this.start!;
    void script({
      input,
      start,
      emit: (event) => context.emit(event),
      submit: (command) => start.commandTool!.call(command),
      work: start.cwd,
    }).catch((error: unknown) => context.emit({ type: "turn.failed", message: String(error) }));
  }

  async interrupt(context?: RuntimeAdapterContext): Promise<void> {
    (context ?? this.context)?.emit({
      type: "turn.completed",
      nativeTurnId: null,
      status: "interrupted",
    });
  }

  async resume(session: NativeSession) {
    return { resumed: true, session, messages: [] };
  }

  async dispose(): Promise<void> {
    if (!this.disposed) this.control.onDispose?.(this);
    this.disposed = true;
  }
}

export const done = (emit: TurnScope["emit"]) =>
  emit({ type: "turn.completed", nativeTurnId: null, status: "completed" });

/** Replies with `text` and ends the turn. */
export const reply =
  (text: string): Script =>
  async ({ emit }) => {
    emit({ type: "message.delta", text, itemId: null });
    done(emit);
  };

export async function until(check: () => boolean, what = "condition"): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > scaled(5000)) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const SECRET = "kith-test-secret-value-1234";

export function setup(
  options: {
    dir?: string;
    opencodeExecutable?: string;
    realAdapters?: boolean;
    /** The model's context size, as the runtime's inventory gives it. */
    contextWindow?: (runtime: string, model: string) => number | null;
    /** The page renderer (default: none). */
    renderer?: PageRenderer;
    /** In place of a quiet logger (a test that reads what Kith logged). */
    logger?: Logger;
  } = {},
) {
  const logger = options.logger ?? quietLogger;
  const real = Boolean(options.opencodeExecutable || options.realAdapters);
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "kith-pages-session-"));
  if (!options.dir) dirs.push(dir);
  const dataDir = join(dir, "data");
  const config = loadConfig({
    dataDir,
    port: 0,
    pagesPort: 0,
    ...(options.opencodeExecutable ? { opencodeExecutable: options.opencodeExecutable } : {}),
  });
  // A stand-in for the user's real provider folder: the page home links its login.
  const realRoot = join(dir, "real");
  mkdirSync(realRoot, { recursive: true });
  writeFileSync(join(realRoot, "auth.json"), "{}");
  writeFileSync(join(realRoot, ".credentials.json"), "{}");
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "notes.md"), "notes\n");
  writeFileSync(join(project, ".env"), `API_TOKEN=${SECRET}\n`);
  const added = join(dir, "added");
  mkdirSync(added, { recursive: true });

  const db = new Database(join(dir, "kith.db"), logger);
  const repository = new PageRepository(db);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const seen: EventEnvelope[] = [];
  events.subscribe((event) => seen.push(event));
  const scripts: Script[] = [];
  const adapters: ScriptedAdapter[] = [];
  const control: Control = {
    adapterError: null,
    failResume: false,
    onDispose: null,
    openError: null,
    spawn: false,
  };
  const sandboxes: SandboxSessionOptions[] = [];
  /** The environment each started CLI got. */
  const spawnedEnvs: NodeJS.ProcessEnv[] = [];
  const skills = new SkillsService(config, new SkillRepository(db), repos, events);
  skills.installBundled();
  const service = new PageService({
    config,
    pages: repository,
    repos,
    events,
    skills,
    logger,
    ...(options.renderer ? { renderer: options.renderer } : {}),
  });
  const sessions = new PageSessionService({
    config,
    pages: service,
    logger,
    realProviderRoot: realRoot,
    ...(options.contextWindow ? { contextWindow: options.contextWindow } : {}),
    // With an executable: the app's own adapters, started for real (unsandboxed in tests).
    ...(real ? {} : { createAdapter: scriptedAdapter }),
    createSandbox: (sandbox): SandboxBinding => {
      sandboxes.push(sandbox);
      return {
        providerRoot: sandbox.providerHome.root,
        spawn: (command, args, spawnOptions) => {
          spawnedEnvs.push(spawnOptions.env);
          if (!real) throw new Error("no process in tests");
          return spawnProcess(command, args, {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            stdio: ["pipe", "pipe", "pipe"],
          });
        },
      };
    },
  });
  function scriptedAdapter(runtime: RuntimeName, profileConfigRoot: string): ScriptedAdapter {
    if (control.adapterError) throw control.adapterError;
    const adapter = new ScriptedAdapter(
      runtime,
      profileConfigRoot,
      () => scripts.shift() ?? reply("Done."),
      adapters.length + 1,
      control,
    );
    adapters.push(adapter);
    return adapter;
  }
  closers.push(() => sessions.shutdown());
  const projectRow =
    repos.findProjectByPath(project) ??
    repos.createProject({
      name: "P",
      canonicalPath: project,
      gitCommonDir: null,
      isGitRepo: false,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
  const input = (overrides: Partial<CreatePageInput> = {}): CreatePageInput => ({
    request: "Make a plan for two fine-tuning trials.",
    projectId: projectRow.id,
    folders: [added],
    pointAt: ["notes.md"],
    runtime: "codex",
    model: "gpt-6-luna",
    reasoning: "low",
    ...overrides,
  });
  const idle = (pageId: string) =>
    until(
      () =>
        service.get(pageId)?.status !== "working" &&
        repository.nextQueued(pageId) === null &&
        !sessions.running(pageId),
      "the page to finish",
    );
  const settled = (pageId: string) => until(() => !sessions.running(pageId), "the turn to end");
  return {
    dir,
    dataDir,
    config,
    realRoot,
    project,
    added,
    db,
    repository,
    repos,
    events,
    seen,
    scripts,
    adapters,
    control,
    sandboxes,
    spawnedEnvs,
    service,
    sessions,
    skills,
    projectId: projectRow.id,
    input,
    idle,
    settled,
  };
}

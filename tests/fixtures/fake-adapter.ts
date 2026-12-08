import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  NativeSession,
  ResumeResult,
  RuntimeAdapterContext,
  SessionStartInput,
  TurnInput,
} from "@kith/adapter-contract";
import type { RuntimeName, RuntimeSelection } from "@kith/contracts";

export interface FakeAdapterOptions {
  runtime?: RuntimeName;
  hang?: boolean;
  writeFile?: string;
}

export class FakeAdapter implements AgentRuntimeAdapter {
  readonly runtime: RuntimeName;
  sessions: NativeSession[] = [];
  selections: RuntimeSelection[] = [];
  turns = 0;
  turnPrompts: string[] = [];
  private options: FakeAdapterOptions;
  private context: RuntimeAdapterContext | null = null;
  private sessionCounter = 0;
  static activeSessions = 0;
  static maxActiveSessions = 0;
  static instances: FakeAdapter[] = [];

  constructor(options: FakeAdapterOptions = {}) {
    this.options = options;
    this.runtime = options.runtime ?? "codex";
    FakeAdapter.instances.push(this);
  }

  async createSession(
    input: SessionStartInput,
    context: RuntimeAdapterContext,
  ): Promise<NativeSession> {
    this.context = context;
    this.sessionCounter += 1;
    FakeAdapter.activeSessions += 1;
    FakeAdapter.maxActiveSessions = Math.max(
      FakeAdapter.maxActiveSessions,
      FakeAdapter.activeSessions,
    );
    const session: NativeSession = {
      nativeSessionId: `fake-session-${this.sessionCounter}`,
      nativeThreadId: `fake-thread-${this.sessionCounter}`,
      cwd: input.cwd,
    };
    this.sessions.push(session);
    this.selections.push(input.selection);
    context.emit({
      type: "session.created",
      nativeSessionId: session.nativeSessionId,
      nativeThreadId: session.nativeThreadId,
    });
    return session;
  }

  async startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    this.turns += 1;
    this.turnPrompts.push(input.text);
    context.emit({ type: "turn.started", nativeTurnId: `turn-${this.turns}` });
    void (async () => {
      if (this.options.hang) return;
      if (this.options.writeFile) {
        const target = join(this.sessions.at(-1)!.cwd, this.options.writeFile);
        try {
          writeFileSync(target, `written by fake adapter at turn ${this.turns}\n`);
        } catch {
          return;
        }
      }
      context.emit({
        type: "message.delta",
        text: `echo:${input.text.slice(0, 40)}`,
        itemId: null,
      });
      context.emit({
        type: "turn.completed",
        nativeTurnId: `turn-${this.turns}`,
        status: "completed",
      });
      FakeAdapter.activeSessions = Math.max(0, FakeAdapter.activeSessions - 1);
    })();
  }

  async interrupt(): Promise<void> {
    this.context?.emit({ type: "turn.completed", nativeTurnId: null, status: "interrupted" });
  }

  async resume(session: NativeSession, context: RuntimeAdapterContext): Promise<ResumeResult> {
    this.context = context;
    this.sessions.push(session);
    return { resumed: true, session, messages: [] };
  }

  async dispose(): Promise<void> {
    FakeAdapter.activeSessions = Math.max(0, FakeAdapter.activeSessions - 1);
  }

  static reset(): void {
    FakeAdapter.activeSessions = 0;
    FakeAdapter.maxActiveSessions = 0;
    FakeAdapter.instances = [];
  }
}

export function fakeInstallation(runtime: RuntimeName) {
  return {
    runtime,
    available: true,
    executablePath: "/usr/bin/true",
    version: "fake-1.0",
    configRoot: "/tmp/fake",
    status: "verified" as const,
    capabilities: {
      streaming: true,
      interactivePermissions: true,
      interactiveQuestions: true,
      followUpTurns: true,
      resumeSession: true,
      modelDiscovery: true,
      accountIdentityDiscovery: false,
      resourceUsageEvents: false,
    },
    models: [
      {
        runtime,
        provider: "fake",
        id: "fake-model",
        displayName: "Fake Model",
        description: null,
        reasoningEfforts: [],
        supportsImages: false,
        status: "verified" as const,
      },
    ],
    account: { state: "signed-in" as const, identity: null, detail: null, logins: [] },
    diagnostics: [],
    discoveredAt: new Date().toISOString(),
  };
}

export const FAKE_SELECTION: RuntimeSelection = {
  runtime: "codex",
  profileId: null,
  provider: "fake",
  model: "fake-model",
  reasoningEffort: null,
};

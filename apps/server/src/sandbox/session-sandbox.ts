import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { AgentProcess, SandboxBinding } from "@kith/adapter-contract";
import type { RuntimeName } from "@kith/contracts";
import type { DeviceGrant } from "./devices.js";
import type { ProviderHome } from "./provider-access.js";
import {
  hiddenSecretFiles,
  newSandboxBaseDir,
  type SandboxAnswer,
  type SandboxDenial,
  type SandboxRequest,
  type SandboxSession,
  sandboxTmpDir,
  startSandboxed,
  wallReads,
  withSessionGit,
} from "./sandbox-manager.js";

/**
 * A CLI started in the sandbox, usable at once like a ChildProcess: the sandbox starts
 * asynchronously (callers such as the Claude Agent SDK need a process synchronously), stdio is
 * buffered until then. "spawn" fires when the CLI runs; a sandbox that cannot start emits
 * "error" with its HarnessError. kill() ends the CLI and everything it started.
 */
export class SandboxedProcess extends EventEmitter implements AgentProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private session: SandboxSession | null = null;

  constructor(start: () => Promise<SandboxSession>) {
    super();
    start().then(
      (session) => {
        this.session = session;
        const child = session.child;
        session.stdin.on("error", () => {});
        this.stdin.pipe(session.stdin);
        session.stdout.pipe(this.stdout);
        session.stderr.pipe(this.stderr);
        // The CLI's process group, so recovery can end the whole sandboxed tree.
        this.pid = session.pid;
        child.once("exit", (code, signal) => {
          this.exitCode = code;
          this.signalCode = signal;
          this.emit("exit", code, signal);
        });
        if (this.killed) void session.stop();
        else this.emit("spawn");
      },
      (error: unknown) => {
        this.exitCode = 1;
        this.stdout.end();
        this.stderr.end();
        this.emit("error", error instanceof Error ? error : new Error(String(error)));
        this.emit("exit", 1, null);
      },
    );
  }

  kill(): boolean {
    this.killed = true;
    if (this.session) void this.session.stop();
    return true;
  }
}

export interface SessionSandboxOptions {
  runtime: RuntimeName | null;
  /** The user's own provider folders (see providerHome). */
  providerHome: ProviderHome;
  worktree: string;
  hideSecretFiles?: boolean;
  /** Project allow rules, task grants and Kith's command channel. */
  allowedDomains: string[];
  /** Project deny rules. */
  deniedDomains: string[];
  /** Kith servers' ports, refused on local addresses. */
  kithPorts?: number[];
  ask: (request: SandboxRequest) => Promise<SandboxAnswer>;
  onDenied?: (denial: SandboxDenial) => void;
  readOnlyPaths?: string[];
  /** Folders outside the worktree opened for writing by the project's folder rules. */
  writablePaths?: string[];
  /** Folders you allowed the session to read. */
  readablePaths?: string[];
  /** A writing session's own Git folder (see `orchestration/session-git.ts`). */
  sessionGit?: string;
  /** Folders kept hidden inside the readable parts of your home (Kith's own data folder). */
  hiddenPaths?: string[];
  /** The session only reads its worktree. */
  readOnly?: boolean;
  /** "Keep agents' reads to this project": the home folder is hidden but for the project. */
  projectOnlyReads?: boolean;
  /** "Allow local sockets": programs may use local (Unix) sockets. */
  localSockets?: boolean;
  /** "No local services": local addresses ask like the internet. */
  noLocalServices?: boolean;
  /** Device files bound in. */
  devices?: DeviceGrant;
}

/**
 * The adapter-facing sandbox for one agent session. Every adapter starts its CLI once per session
 * (a restart is a new session with a new binding), so the session's private folder, and so its
 * temp folder, is known before it starts; a second process started while the first still runs
 * fails rather than share it (the folder is created exclusively).
 */
export function sessionSandbox(input: SessionSandboxOptions): SandboxBinding {
  const options = withSessionGit(input);
  const baseDir = newSandboxBaseDir();
  const tmpDir = sandboxTmpDir(baseDir);
  /** The program the session runs (its install folder is readable), once started. */
  let argv: string[] = [];
  return {
    providerRoot: options.providerHome.root,
    tmpDir,
    hiddenFiles: () => hiddenSecretFiles(options),
    reads: () => wallReads({ ...options, argv }, tmpDir),
    spawn: (command, args, { cwd, env }) => {
      argv = [command, ...args];
      return new SandboxedProcess(() =>
        startSandboxed({
          ...options,
          baseDir,
          // srt leaves placeholders for missing read-only paths; pass only existing ones.
          readOnlyPaths: (options.readOnlyPaths ?? []).filter((entry) => existsSync(entry)),
          argv: [command, ...args],
          cwd,
          env,
        }),
      );
    },
  };
}

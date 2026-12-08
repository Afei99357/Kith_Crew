import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AgentProcess, SandboxBinding } from "@kith/adapter-contract";
import type { VerificationCommand, VerificationRun } from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { VerificationRepository } from "../db/verification-repository.js";
import { type Logger, redactText } from "../logger.js";
import { taskChecks } from "../orchestration/project-checks.js";
import { SCAN_INCOMPLETE } from "../orchestration/task-paths.js";

const MAX_CAPTURE = 256 * 1024;
const EXCERPT = 8 * 1024;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface CommandOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  captureTruncated?: boolean;
}

/** Runs one command (in the sandbox when given one); never throws for a failing command. */
export function executeCommand(
  command: VerificationCommand,
  cwd: string,
  signal?: AbortSignal,
  sandbox?: SandboxBinding,
): Promise<CommandOutcome> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const [executable, ...args] = command.argv;
    if (!executable) {
      resolvePromise({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "Empty command",
        timedOut: false,
        durationMs: 0,
      });
      return;
    }
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
    // At Ask and Workspace the checks run code the agent wrote: inside Kith's sandbox.
    const child: AgentProcess = sandbox
      ? sandbox.spawn(executable, args, { cwd, env })
      : spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    child.stdin.on("error", () => {});
    child.stdin.end();
    // Ends the command and everything it started (a sandbox ends its own tree).
    const end = (killSignal: NodeJS.Signals) => {
      if (sandbox) child.kill(killSignal);
      else if (child.pid) process.kill(-child.pid, killSignal);
      else child.kill(killSignal);
    };
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdoutTruncated ||= stdout.length + text.length > MAX_CAPTURE;
      stdout = (stdout + text).slice(0, MAX_CAPTURE);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTruncated ||= stderr.length + text.length > MAX_CAPTURE;
      stderr = (stderr + text).slice(0, MAX_CAPTURE);
    });
    const terminate = () => {
      setTimeout(() => {
        try {
          end("SIGKILL");
        } catch {
          /* exited */
        }
      }, 2000).unref();
      try {
        end("SIGTERM");
      } catch {
        /* exited */
      }
    };
    signal?.addEventListener("abort", terminate, { once: true });
    if (signal?.aborted) terminate();
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        end("SIGTERM");
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          end("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 2000).unref();
    }, command.timeoutMs);
    // Settles once the command has exited and its output has been read.
    let exited: [number | null, NodeJS.Signals | null] | null = null;
    let open = 2;
    const settle = () => {
      if (!exited || open > 0) return;
      const [code, processSignal] = exited;
      clearTimeout(timer);
      signal?.removeEventListener("abort", terminate);
      resolvePromise({
        exitCode: code,
        signal: processSignal,
        stdout:
          redactText(stdout) + (stdoutTruncated ? "\n[stdout truncated at capture limit]" : ""),
        stderr:
          redactText(stderr) + (stderrTruncated ? "\n[stderr truncated at capture limit]" : ""),
        timedOut,
        durationMs: Date.now() - started,
        captureTruncated: stdoutTruncated || stderrTruncated,
      });
    };
    child.stdout.on("end", () => {
      open--;
      settle();
    });
    child.stderr.on("end", () => {
      open--;
      settle();
    });
    child.on("exit", (code, processSignal) => {
      exited = [code, processSignal];
      settle();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", terminate);
      resolvePromise({
        exitCode: null,
        signal: null,
        stdout:
          redactText(stdout) + (stdoutTruncated ? "\n[stdout truncated at capture limit]" : ""),
        stderr: redactText(`${stderr}\n${String(error)}`),
        timedOut,
        durationMs: Date.now() - started,
        captureTruncated: stdoutTruncated || stderrTruncated,
      });
    });
  });
}

function safeCwd(worktreePath: string, requested: string | null): string {
  const target = resolve(worktreePath, requested ?? ".");
  const rel = relative(worktreePath, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new HarnessError(
      "VALIDATION_ERROR",
      "Verification command cwd escapes the task worktree.",
      false,
      {
        requested,
      },
    );
  }
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    throw new HarnessError("VALIDATION_ERROR", `Verification cwd does not exist: ${target}`);
  }
  return target;
}

export interface VerificationOutcome {
  passed: boolean;
  skipped: boolean;
  runs: VerificationRun[];
  output: string;
  failedCommand: string | null;
}

export class VerificationService {
  constructor(
    private readonly repos: Repositories,
    private readonly plans: VerificationRepository,
    private readonly events: EventStore,
    private readonly logger: Logger,
    private readonly logsDir?: string,
  ) {}

  async runParent(input: {
    taskId: string;
    projectId: string;
    worktreePath: string;
    signal?: AbortSignal;
    sandbox?: SandboxBinding;
  }): Promise<VerificationOutcome> {
    const project = this.repos.getProject(input.projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    const commands = taskChecks(project.verificationCommands);
    return this.runCommands(
      input.taskId,
      project.id,
      null,
      input.worktreePath,
      commands,
      input.signal,
      undefined,
      input.sandbox,
    );
  }

  async runAssignment(input: {
    taskId: string;
    projectId: string;
    assignmentId: string;
    worktreePath: string;
    signal?: AbortSignal;
    sandbox?: SandboxBinding;
  }): Promise<VerificationOutcome> {
    const project = this.repos.getProject(input.projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    const commands = taskChecks(project.verificationCommands);
    return this.runCommands(
      input.taskId,
      project.id,
      null,
      input.worktreePath,
      commands,
      input.signal,
      input.assignmentId,
      input.sandbox,
    );
  }
  listRuns(taskId: string, subtaskId?: string | null): VerificationRun[] {
    return this.plans.listVerification(taskId, subtaskId);
  }

  private async runCommands(
    taskId: string,
    projectId: string,
    subtaskId: string | null,
    worktreePath: string,
    commands: VerificationCommand[],
    signal?: AbortSignal,
    assignmentId?: string,
    sandbox?: SandboxBinding,
  ): Promise<VerificationOutcome> {
    if (commands.length === 0) {
      this.events.append("verification.skipped", {
        taskId,
        projectId,
        payload: { subtaskId, reason: "No enabled verification commands configured" },
      });
      return {
        passed: true,
        skipped: true,
        runs: [],
        output: "No enabled verification commands configured; verification skipped.",
        failedCommand: null,
      };
    }
    const runs: VerificationRun[] = [];
    const outputs: string[] = [];
    let failedCommand: string | null = null;
    for (const command of commands) {
      if (signal?.aborted)
        throw new HarnessError("INVALID_STATE_TRANSITION", "Verification interrupted.");
      const startedAt = new Date().toISOString();
      this.events.append("verification.started", {
        taskId,
        projectId,
        payload: {
          subtaskId,
          command: command.name,
          commandDisplay: command.argv.join(" "),
          cwd: command.cwd,
        },
      });
      let outcome: CommandOutcome;
      try {
        outcome = await executeCommand(
          command,
          safeCwd(worktreePath, command.cwd),
          signal,
          sandbox,
        );
      } catch (error) {
        outcome = {
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: redactText(error instanceof Error ? error.message : String(error)),
          timedOut: false,
          durationMs: 0,
        };
      }
      const endedAt = new Date().toISOString();
      const passed = !outcome.timedOut && outcome.exitCode === 0;
      // A failed check may have needed a secret file the sandbox hides: say which.
      const hidden = passed ? undefined : sandbox?.hiddenFiles?.();
      if (hidden?.found.length)
        outcome.stderr += `\nKith's sandbox hid these secret files from the check: ${hidden.found.map((file) => relative(worktreePath, file)).join(", ")}. The user can allow them for the task.`;
      if (hidden && !hidden.complete) {
        outcome.stderr += `\n${SCAN_INCOMPLETE}`;
        this.logger.warn("Secret file scan stopped early", { taskId, worktreePath });
      }
      const result = passed ? "passed" : "failed";
      let artifactPath: string | null = null;
      if (this.logsDir) {
        const dir = join(this.logsDir, "verification", taskId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        artifactPath = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
        writeFileSync(
          artifactPath,
          JSON.stringify({
            command: command.argv,
            startedAt,
            endedAt,
            ...outcome,
            captureLimitCharacters: MAX_CAPTURE,
          }),
          { mode: 0o600 },
        );
      }
      const run = this.plans.recordVerification({
        parentTaskId: taskId,
        assignmentId,
        subtaskId,
        commandRef: command.name,
        commandDisplay: command.argv.join(" "),
        exitCode: outcome.exitCode,
        result,
        startedAt,
        endedAt,
        stdoutDigest: outcome.stdout ? digest(outcome.stdout) : null,
        stdoutExcerpt: outcome.stdout.slice(-EXCERPT),
        stderrDigest: outcome.stderr ? digest(outcome.stderr) : null,
        stderrExcerpt: outcome.stderr.slice(-EXCERPT),
        artifactPath,
      });
      runs.push(run);
      outputs.push(
        `$ ${command.argv.join(" ")}\nexit=${outcome.exitCode ?? "null"}${outcome.timedOut ? " (timeout)" : ""}\n${outcome.stdout.slice(-4000)}\n${outcome.stderr.slice(-4000)}`,
      );
      this.events.append(passed ? "verification.passed" : "verification.failed", {
        taskId,
        projectId,
        payload: {
          subtaskId,
          runId: run.id,
          command: command.name,
          commandDisplay: command.argv.join(" "),
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          durationMs: outcome.durationMs,
          stdoutExcerpt: outcome.stdout.slice(-4000),
          stderrExcerpt: outcome.stderr.slice(-4000),
        },
      });
      this.logger.info("Verification command finished", {
        taskId,
        subtaskId,
        command: command.name,
        exitCode: outcome.exitCode,
        passed,
      });
      if (!passed) {
        failedCommand = command.name;
        break;
      }
    }
    return {
      passed: failedCommand === null,
      skipped: false,
      runs,
      output: outputs.join("\n\n"),
      failedCommand,
    };
  }
}

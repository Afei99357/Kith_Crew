import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { AgentProcess, SandboxBinding } from "@kith/adapter-contract";
import { HarnessError } from "@kith/contracts";
import type { Logger } from "../../logger.js";

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

export type ServerRequestHandler = (
  method: string,
  params: unknown,
  id: number | string,
) => Promise<unknown>;

export interface JsonRpcClientOptions {
  executable: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  requestTimeoutMs?: number;
  /** Add `"jsonrpc": "2.0"` to every message (required by ACP agents). */
  jsonrpc?: boolean;
  /** Start the CLI in Kith's sandbox instead of directly. */
  sandbox?: SandboxBinding;
  /** The CLI is running (its pid is known). */
  onSpawn?: (pid: number) => void;
  /** Where a notification handler that throws is logged. */
  logger?: Logger;
}

export class JsonRpcClient extends EventEmitter {
  private process: AgentProcess | null = null;
  private nextId = 1;
  private pending = new Map<number | string, PendingRequest>();
  private serverRequestHandler: ServerRequestHandler | null = null;
  private notificationListeners = new Set<(method: string, params: unknown) => void>();
  private closing = false;

  constructor(private readonly options: JsonRpcClientOptions) {
    super();
  }

  get pid(): number | null {
    return this.process?.pid ?? null;
  }

  get running(): boolean {
    return Boolean(this.process) && !this.closing;
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  setServerRequestHandler(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  start(): void {
    if (this.process) return;
    const env = this.options.env ?? process.env;
    const child: AgentProcess = this.options.sandbox
      ? this.options.sandbox.spawn(this.options.executable, this.options.args, {
          cwd: this.options.cwd ?? process.cwd(),
          env,
        })
      : spawn(this.options.executable, this.options.args, {
          cwd: this.options.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
    this.process = child;
    child.once("spawn", () => {
      if (child.pid) this.options.onSpawn?.(child.pid);
    });

    const stdout = createInterface({ input: child.stdout });
    const stderr = createInterface({ input: child.stderr });
    stdout.on("line", (line) => this.handleLine(line));
    stderr.on("line", (line) => {
      if (line.trim()) this.options.onStderr?.(line);
    });

    child.on("exit", (code, signal) => {
      this.closing = true;
      this.failPending(
        new HarnessError("INTERNAL_ERROR", "Runtime process exited before responding.", false, {
          code,
          signal,
        }),
      );
      this.options.onExit?.({ code, signal });
      this.emit("exit", { code, signal });
    });
    // A process that exits at once (a missing or stub CLI) closes its input; writing to it
    // then fails. That must fail the pending requests, not crash Kith.
    child.stdin.on("error", (error) => {
      this.failPending(
        new HarnessError("INTERNAL_ERROR", "Runtime process exited before responding.", false, {
          cause: error.message,
        }),
      );
    });
    child.on("error", (error) => {
      this.failPending(
        // A sandbox that cannot start says why (not retried); keep its error as is.
        error instanceof HarnessError
          ? error
          : new HarnessError("INTERNAL_ERROR", `Runtime process failed: ${error.message}`),
      );
      if (this.listenerCount("error") > 0) this.emit("error", error);
    });
  }

  request<T = unknown>(method: string, params: unknown = null, timeoutMs?: number): Promise<T> {
    if (!this.process) throw new HarnessError("INTERNAL_ERROR", "Runtime process is not running.");
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.options.requestTimeoutMs ?? 30000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new HarnessError("INTERNAL_ERROR", `Runtime request timed out: ${method}`, true, {
            method,
            timeout,
          }),
        );
      }, timeout);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown = null): void {
    this.write({ method, params });
  }

  private failPending(error: HarnessError): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private write(message: Record<string, unknown>): void {
    const payload = JSON.stringify(this.options.jsonrpc ? { jsonrpc: "2.0", ...message } : message);
    this.process?.stdin.write(`${payload}\n`);
  }

  respond(id: number | string, result: unknown): void {
    this.write({ id, result: result ?? {} });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: RpcMessage;
    try {
      message = JSON.parse(trimmed) as RpcMessage;
    } catch {
      this.emit("malformed", trimmed);
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new HarnessError("INTERNAL_ERROR", message.error.message, false, {
            rpcCode: message.error.code,
            data: message.error.data,
          }),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && message.method) {
      void this.handleServerRequest(message.id, message.method, message.params);
      return;
    }
    if (message.method) {
      this.emit("notification", message.method, message.params);
      for (const listener of this.notificationListeners) {
        try {
          listener(message.method, message.params);
        } catch (error) {
          // One handler's bug must not stop the others or the client.
          this.options.logger?.warn("Notification handler failed", {
            method: message.method,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.serverRequestHandler) {
      this.respondError(id, -32601, `No handler for ${method}`);
      return;
    }
    try {
      const result = await this.serverRequestHandler(method, params, id);
      this.respond(id, result);
    } catch (error) {
      this.respondError(id, -32000, error instanceof Error ? error.message : String(error));
    }
  }

  async stop(): Promise<void> {
    const child = this.process;
    if (!child) return;
    this.closing = true;
    if (child.exitCode !== null || child.signalCode !== null) {
      this.process = null;
      return;
    }
    stdoutSafe(child);
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          // A sandboxed CLI is ended by its sandbox (kill), not by process group.
          if (child.pid && !this.options.sandbox) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolvePromise();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
    this.process = null;
  }
}

function stdoutSafe(child: AgentProcess): void {
  child.stdout.resume();
}

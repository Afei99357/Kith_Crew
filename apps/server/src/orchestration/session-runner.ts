import { randomUUID } from "node:crypto";
import type {
  AgentRuntimeAdapter,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
  RuntimeTokenUsage,
  SessionStartInput,
  TurnImage,
  UsageIdentity,
} from "@kith/adapter-contract";
import { HarnessError, type InteractionResponse } from "@kith/contracts";

export interface SessionHandle {
  id: string;
  taskId: string;
  attemptId: string;
  generation: number;
  adapter: AgentRuntimeAdapter;
  context: RuntimeAdapterContext;
  closed: boolean;
  /** The close in progress: a second close waits for it instead of returning at once. */
  closing: Promise<void> | null;
  busy: boolean;
  beforeTurn?: ((identity: UsageIdentity | null) => void) | undefined;
  abortOpening: (() => void) | null;
  settle: ((result: "completed" | "failed" | "interrupted") => void) | null;
}

/** Runtime ownership is execution-scoped, never keyed solely by the parent task. */
export class SessionRunner {
  private readonly sessions = new Map<string, SessionHandle>();
  /**
   * How long a close waits for the provider to acknowledge the interrupt before ending the
   * process. A provider whose output is dead never answers (the request would wait 30 s).
   */
  interruptMs = 3000;
  async open(
    input: SessionStartInput,
    generation: number,
    adapter: AgentRuntimeAdapter,
    callbacks: {
      current(): boolean;
      beforeTurn?(identity: UsageIdentity | null): void;
      emit(event: NormalizedRuntimeEvent): void;
      usage?(report: RuntimeTokenUsage): void;
      requestInteraction: RuntimeAdapterContext["requestInteraction"];
      onProcessSpawned?: RuntimeAdapterContext["onProcessSpawned"];
      onProcessExited?: RuntimeAdapterContext["onProcessExited"];
      openingTimeoutMs?: number;
    },
  ): Promise<SessionHandle> {
    const handle: SessionHandle = {
      id: randomUUID(),
      taskId: input.taskId,
      attemptId: input.attemptId,
      generation,
      adapter,
      closed: false,
      closing: null,
      busy: false,
      beforeTurn: callbacks.beforeTurn,
      abortOpening: null,
      settle: null,
      context: null as unknown as RuntimeAdapterContext,
    };
    const current = () => !handle.closed && callbacks.current();
    handle.context = {
      emit: (event) => {
        // Usage can arrive while an interrupted session is closing.
        if (event.type === "tokens.reported") {
          callbacks.usage?.(event.report);
          return;
        }
        if (!current()) return;
        callbacks.emit(event);
        if (event.type === "turn.completed")
          handle.settle?.(
            event.status === "completed"
              ? "completed"
              : event.status === "interrupted"
                ? "interrupted"
                : "failed",
          );
        if (event.type === "turn.failed" || event.type === "error") handle.settle?.("failed");
      },
      requestInteraction: (request) =>
        current()
          ? callbacks.requestInteraction(request)
          : Promise.resolve<InteractionResponse>({ response: "reject" }),
      onProcessSpawned: (pid, startedAt) => {
        // Always record process identity, including a spawn that races interruption.
        callbacks.onProcessSpawned?.(pid, startedAt);
      },
      onProcessExited: (info) => {
        callbacks.onProcessExited?.(info);
        if (current()) handle.settle?.("failed");
      },
    };
    this.sessions.set(handle.id, handle);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      handle.abortOpening = () =>
        reject(new HarnessError("INVALID_STATE_TRANSITION", "Session opening was interrupted."));
      timer = setTimeout(
        () =>
          reject(
            new HarnessError("RECOVERY_REQUIRES_ATTENTION", "Native session opening timed out."),
          ),
        callbacks.openingTimeoutMs ?? 30000,
      );
    });
    const opening = Promise.resolve().then(() => adapter.createSession(input, handle.context));
    void opening
      .then(() => {
        if (handle.closed) void adapter.dispose().catch(() => {});
      })
      .catch(() => {});
    try {
      await Promise.race([opening, aborted]);
      if (!current())
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "Execution was interrupted while opening its session.",
        );
      return handle;
    } catch (error) {
      await this.close(handle);
      // A provider can finish opening after cancellation disposed the first process.
      // Dispose again after its opening promise settles rather than leaking it.
      await adapter.dispose().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
      handle.abortOpening = null;
    }
  }
  async turn(
    handle: SessionHandle,
    text: string,
    timeoutMs: number,
    outputSchema?: Record<string, unknown>,
    images?: readonly TurnImage[],
  ): Promise<"completed" | "failed" | "interrupted"> {
    if (handle.closed || handle.busy)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Session is closed or already executing a turn.",
      );
    handle.beforeTurn?.(handle.adapter.usageIdentity?.() ?? null);
    handle.busy = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<"completed" | "failed" | "interrupted">((resolve) => {
      handle.settle = resolve;
      // An infinite timeout leaves the deadline to the caller (the task's working-time clock).
      if (Number.isFinite(timeoutMs))
        timer = setTimeout(() => {
          resolve("failed");
          void this.close(handle);
        }, timeoutMs);
    });
    // startTurn can stay pending while native questions await a response. Do not
    // await it before observing completion, cancellation, process exit or timeout.
    void Promise.resolve()
      .then(() =>
        handle.adapter.startTurn(
          {
            text,
            ...(outputSchema ? { outputSchema } : {}),
            ...(images?.length ? { images } : {}),
          },
          handle.context,
        ),
      )
      .catch((error) => {
        handle.context.emit({
          type: "turn.failed",
          message: error instanceof Error ? error.message : String(error),
        });
        handle.settle?.("failed");
      });
    try {
      return await outcome;
    } finally {
      clearTimeout(timer);
      handle.busy = false;
      handle.settle = null;
    }
  }
  /**
   * Ends the session's process. Resolves only once it is gone, for every caller: a restart must
   * not resume the provider's conversation while the old process still holds it (Codex refuses:
   * "thread … already has an active writer").
   */
  close(handle: SessionHandle): Promise<void> {
    if (handle.closing) return handle.closing;
    handle.closed = true;
    handle.abortOpening?.();
    handle.settle?.("interrupted");
    handle.closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => handle.adapter.interrupt(handle.context)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.interruptMs);
          }),
        ]);
      } catch {
        /* Dispose is still required if interrupt is unsupported. */
      } finally {
        clearTimeout(timer);
      }
      try {
        await handle.adapter.dispose();
      } finally {
        this.sessions.delete(handle.id);
      }
    })();
    return handle.closing;
  }
  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map((handle) => this.close(handle)));
  }
}

import { useEffect, useRef, useState } from "react";
import { errorMessage } from "./api.js";

export type AutosaveStatus = "idle" | "saving" | "saved" | "error";
export interface AutosaveState {
  status: AutosaveStatus;
  error: string | null;
}

export interface Autosaver<T> {
  /**
   * Report the current form values. The first call is the baseline (initial load, never saved).
   * Later calls with a different key save after the debounce, unless `valid` is false.
   */
  update(key: string, value: T, valid: boolean): void;
  dispose(): void;
}

interface Options<T> {
  delayMs: number;
  /** How long "saved" stays before the status returns to idle. */
  savedMs: number;
  save: (value: T) => Promise<void>;
  onState: (state: AutosaveState) => void;
}

/**
 * Debounced, non-overlapping autosave. Only one request is in flight; changes made meanwhile
 * are saved afterwards (latest wins), and the result of a request that is no longer the
 * latest never overwrites newer input. Failed saves keep the input and retry on the next change.
 */
export function createAutosaver<T>(options: Options<T>): Autosaver<T> {
  const { delayMs, savedMs, save, onState } = options;
  let baselineSet = false;
  let savedKey = "";
  let latestKey = "";
  let latestValue: T | undefined;
  let latestValid = false;
  let inFlight = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;
  let failedKey: string | null = null;

  const emit = (state: AutosaveState) => {
    if (!disposed) onState(state);
  };
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const clearFade = () => {
    if (fadeTimer) clearTimeout(fadeTimer);
    fadeTimer = null;
  };
  /** True when there are unsaved changes that could be saved. */
  const dirty = () => latestValid && latestKey !== savedKey;

  const run = () => {
    if (disposed || inFlight || !dirty()) return;
    const sentKey = latestKey;
    const sentValue = latestValue as T;
    inFlight = true;
    clearFade();
    emit({ status: "saving", error: null });
    save(sentValue).then(
      () => {
        inFlight = false;
        savedKey = sentKey;
        failedKey = null;
        if (disposed) return;
        if (dirty()) {
          // Newer input arrived while saving: keep "Saving…" and save it once it settles.
          if (!timer) run();
          return;
        }
        if (latestKey !== sentKey) {
          // Newer input is invalid or still being typed; do not claim a fresh save.
          emit({ status: "idle", error: null });
          return;
        }
        emit({ status: "saved", error: null });
        fadeTimer = setTimeout(() => emit({ status: "idle", error: null }), savedMs);
      },
      (caught: unknown) => {
        inFlight = false;
        if (disposed) return;
        failedKey = sentKey;
        if (latestKey !== sentKey) {
          // Superseded by newer input; that input gets its own save attempt.
          if (dirty() && !timer) run();
          else if (!dirty()) emit({ status: "idle", error: null });
          return;
        }
        emit({
          status: "error",
          error: errorMessage(caught),
        });
      },
    );
  };

  return {
    update(key, value, valid) {
      if (disposed) return;
      latestKey = key;
      latestValue = value;
      latestValid = valid;
      if (!baselineSet) {
        baselineSet = true;
        savedKey = key;
        return;
      }
      clearTimer();
      if (!dirty()) {
        if (!inFlight && failedKey !== null && key === savedKey) {
          failedKey = null;
          emit({ status: "idle", error: null });
        }
        return;
      }
      if (!inFlight) {
        clearFade();
        emit({ status: "idle", error: null });
      }
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delayMs);
    },
    dispose() {
      disposed = true;
      clearTimer();
      clearFade();
    },
  };
}

/**
 * Autosave `value` whenever it changes (JSON-compared). Nothing is saved until `ready`,
 * and the first ready value is the baseline. `valid` false holds saving until it turns true.
 */
export function useAutosave<T>({
  enabled,
  ready,
  valid,
  value,
  save,
  delayMs = 500,
  savedMs = 3000,
}: {
  enabled: boolean;
  ready: boolean;
  valid: boolean;
  value: T;
  save: (value: T) => Promise<void>;
  delayMs?: number;
  savedMs?: number;
}): AutosaveState {
  const [state, setState] = useState<AutosaveState>({ status: "idle", error: null });
  const saveRef = useRef(save);
  saveRef.current = save;
  const saverRef = useRef<Autosaver<T> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const saver = createAutosaver<T>({
      delayMs,
      savedMs,
      save: (next) => saveRef.current(next),
      onState: setState,
    });
    saverRef.current = saver;
    return () => {
      saver.dispose();
      saverRef.current = null;
    };
  }, [enabled, delayMs, savedMs]);

  const key = JSON.stringify(value);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `value`
  useEffect(() => {
    if (ready) saverRef.current?.update(key, value, valid);
  }, [key, ready, valid]);

  return state;
}

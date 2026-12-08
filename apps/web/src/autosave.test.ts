import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AutosaveState, createAutosaver } from "./autosave.js";

function setup(save: (value: string) => Promise<void>) {
  const states: AutosaveState[] = [];
  const saver = createAutosaver<string>({
    delayMs: 500,
    savedMs: 3000,
    save,
    onState: (state) => states.push(state),
  });
  return { saver, states, last: () => states[states.length - 1] as AutosaveState };
}

describe("createAutosaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does not save the initial value", async () => {
    const save = vi.fn(async () => {});
    const { saver } = setup(save);
    saver.update("a", "a", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).not.toHaveBeenCalled();
  });

  it("debounces changes and saves only the latest", async () => {
    const save = vi.fn(async () => {});
    const { saver, last } = setup(save);
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    await vi.advanceTimersByTimeAsync(300);
    saver.update("c", "c", true);
    await vi.advanceTimersByTimeAsync(499);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("c");
    expect(last()).toEqual({ status: "saved", error: null });
  });

  it("fades Saved back to idle", async () => {
    const { saver, last } = setup(async () => {});
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(last().status).toBe("saved");
    await vi.advanceTimersByTimeAsync(3000);
    expect(last().status).toBe("idle");
  });

  it("holds saving while invalid and saves once valid", async () => {
    const save = vi.fn(async () => {});
    const { saver } = setup(save);
    saver.update("a", "a", true);
    saver.update("", "", false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).not.toHaveBeenCalled();
    saver.update("b", "b", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledWith("b");
  });

  it("does not save when a change is reverted to the saved value", async () => {
    const save = vi.fn(async () => {});
    const { saver } = setup(save);
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    saver.update("a", "a", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).not.toHaveBeenCalled();
  });

  it("never overlaps requests; changes made while saving are saved afterwards", async () => {
    const resolvers: Array<() => void> = [];
    const save = vi.fn(
      (_: string) =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const { saver, last } = setup(save);
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);
    saver.update("c", "c", true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledTimes(1);
    resolvers[0]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith("c");
    expect(last().status).toBe("saving");
    resolvers[1]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(last().status).toBe("saved");
  });

  it("does not report Saved for a stale response when newer input is pending", async () => {
    let resolve: () => void = () => {};
    const save = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    const { saver, last } = setup(save);
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    await vi.advanceTimersByTimeAsync(500);
    saver.update("c", "c", true);
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(last().status).not.toBe("saved");
  });

  it("shows the error, keeps going, and retries on the next change", async () => {
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Title is too long"))
      .mockResolvedValue(undefined);
    const { saver, last } = setup(save);
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(last()).toEqual({ status: "error", error: "Title is too long" });
    saver.update("bc", "bc", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenLastCalledWith("bc");
    expect(last()).toEqual({ status: "saved", error: null });
  });

  it("ignores everything after dispose", async () => {
    const save = vi.fn(async () => {});
    const { saver } = setup(save);
    saver.update("a", "a", true);
    saver.update("b", "b", true);
    saver.dispose();
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).not.toHaveBeenCalled();
  });
});

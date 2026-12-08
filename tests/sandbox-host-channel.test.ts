/**
 * The sandbox host's IPC channel: a host that dies while Kith is busy must never become an
 * uncaught exception in Kith (Kith_Harness-eib).
 */
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { postToHost, watchHost } from "../apps/server/src/sandbox/sandbox-manager.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A child that says hello and exits at once. */
function shortLivedChild() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "kith-host-channel-"));
  dirs.push(dir);
  const entry = path.join(dir, "child.cjs");
  writeFileSync(entry, "process.send({ type: 'hello' }, () => process.exit(0));\n");
  return fork(entry, [], { stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "json" });
}

describe("the sandbox host's channel", () => {
  it("a send after the host died while Kith was busy is dropped, not thrown", async () => {
    const child = shortLivedChild();
    const gone = watchHost(child);
    await new Promise<void>((resolve) =>
      child.once("message", () => {
        // The host exits while Kith's event loop is busy: `connected` is still true.
        const end = Date.now() + 300;
        while (Date.now() < end) {}
        postToHost(child, { type: "stop", padding: "x".repeat(1000) });
        resolve();
      }),
    );
    await gone;
    // Give a late 'error' a turn to surface as an uncaught exception (vitest fails the run).
    await new Promise((resolve) => setTimeout(resolve, 300));
    postToHost(child, { type: "stop" });
    expect(child.connected).toBe(false);
  });

  it("a fork that never started counts as gone", async () => {
    const child = fork(path.join(os.tmpdir(), "kith-missing-cwd-entry.cjs"), [], {
      cwd: path.join(os.tmpdir(), "kith-no-such-folder-for-fork"),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    await expect(watchHost(child)).resolves.toBeUndefined();
  });
});

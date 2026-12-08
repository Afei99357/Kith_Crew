/**
 * "Allow local sockets": the sandbox blocks local (Unix) sockets unless the task allows them, so
 * multiprocessing (PyTorch data loading with workers, `datasets` with num_proc) fails or hangs
 * by default and works when allowed. The task's choice wins over the project's default; tasks
 * created before the setting follow the project.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOCKER_API_SOCKETS } from "@kith/contracts";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  buildConfig,
  type SandboxSession,
  type SandboxSessionOptions,
  startSandboxed,
} from "../apps/server/src/sandbox/sandbox-manager.js";
import { accessOptions, taskAccess } from "../apps/server/src/sandbox/session-preparation.js";
import { realSandbox } from "./fixtures/real-sandbox.js";

const cwd = mkdtempSync(path.join(os.tmpdir(), "kith-sockets-"));
const fakeHome = mkdtempSync(path.join(os.tmpdir(), "kith-sockets-home-"));
afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
  rmSync(`${fakeHome}-provider`, { recursive: true, force: true });
});

const options = (extra: Partial<SandboxSessionOptions> = {}): SandboxSessionOptions => ({
  runtime: null,
  worktree: cwd,
  argv: [],
  cwd,
  env: {},
  providerHome: { root: "" },
  allowedDomains: [],
  deniedDomains: [],
  ask: async () => ({ allow: false }),
  ...extra,
});

describe("the task's choice and the project's default", () => {
  const project = { projectOnlyReads: false, noDevices: true, noLocalServices: true };
  it("a task without its own choice follows the project", () => {
    expect(taskAccess({ ...project, localSockets: true }, {})?.localSockets).toBe(true);
    expect(taskAccess(project, {})?.localSockets).toBeUndefined();
  });
  it("the task's choice wins, and the project's other switches stay", () => {
    expect(taskAccess({ ...project, localSockets: true }, { allowLocalSockets: false })).toEqual({
      ...project,
      localSockets: false,
    });
    expect(taskAccess(project, { allowLocalSockets: true })).toEqual({
      ...project,
      localSockets: true,
    });
  });
  it("only an allowed task's sandbox gets the option", () => {
    expect(accessOptions({ agentAccess: { ...project, localSockets: true } })).toMatchObject({
      localSockets: true,
    });
    expect(accessOptions({ agentAccess: project })).not.toHaveProperty("localSockets");
  });
});

describe("the sandbox's settings", () => {
  it("local sockets are blocked unless allowed", () => {
    expect(buildConfig(options(), path.join(cwd, ".tmp")).network.allowAllUnixSockets).toBe(
      undefined,
    );
    expect(
      buildConfig(options({ localSockets: true }), path.join(cwd, ".tmp")).network
        .allowAllUnixSockets,
    ).toBe(true);
  });
  it("on a Mac, programs may ask trustd to check HTTPS certificates; Linux is unchanged", () => {
    // Without it Codex (and Go/Swift tools) can't make any HTTPS connection in the Mac sandbox.
    const tmp = path.join(cwd, ".tmp");
    expect(buildConfig(options(), tmp, undefined, "darwin").enableWeakerNetworkIsolation).toBe(
      true,
    );
    expect(buildConfig(options(), tmp, undefined, "linux")).not.toHaveProperty(
      "enableWeakerNetworkIsolation",
    );
  });
  it("Docker's API sockets are the ones kept hidden when sockets are allowed", () => {
    expect(DOCKER_API_SOCKETS).toEqual(["/var/run/docker.sock", "/run/docker.sock"]);
  });
});

const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

describe.runIf(realSandbox && hasPython)("in the real sandbox", () => {
  const sessions: SandboxSession[] = [];
  afterEach(async () => {
    for (const session of sessions.splice(0)) await session.stop();
  });
  const run = async (argv: string[], extra: Partial<SandboxSessionOptions> = {}) => {
    const session = await startSandboxed({
      ...options(extra),
      runtime: "codex",
      argv,
      env: { PATH: process.env.PATH, HOME: fakeHome },
      providerHome: { root: `${fakeHome}-provider` },
    });
    sessions.push(session);
    let output = "";
    session.stdout.on("data", (data) => (output += data));
    session.stderr.on("data", (data) => (output += data));
    const code = await new Promise<number | null>((resolve) =>
      session.child.once("exit", (exit) => resolve(exit)),
    );
    return { code, output };
  };
  // A multiprocessing Manager listens on a local socket: what `datasets` with num_proc uses.
  const manager = [
    "python3",
    "-c",
    "import multiprocessing as mp\nwith mp.Manager() as m:\n  d = m.dict(); d['a'] = 1; print('manager', d['a'])",
  ];
  it("by default a multiprocessing Manager is refused its socket", async () => {
    const { code, output } = await run(manager);
    expect(code).not.toBe(0);
    expect(output).toContain("PermissionError");
  });
  it("with local sockets allowed it works", async () => {
    const { code, output } = await run(manager, { localSockets: true });
    expect(output).toContain("manager 1");
    expect(code).toBe(0);
  });
});

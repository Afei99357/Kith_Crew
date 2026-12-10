/**
 * OpenCode on macOS: OpenCode 2 starts its own server on a local port, which the macOS sandbox can
 * only allow by opening every local address. Only OpenCode's sessions on macOS get that, and its
 * provider card says what it means.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildConfig,
  opensLocalPorts,
  type SandboxSessionOptions,
} from "../apps/server/src/sandbox/sandbox-manager.js";
import { OPENCODE_MACOS_WARNING } from "../apps/server/src/services/runtime-discovery.js";

const cwd = mkdtempSync(path.join(os.tmpdir(), "kith-oc-ports-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const options = (runtime: SandboxSessionOptions["runtime"]): SandboxSessionOptions => ({
  runtime,
  worktree: cwd,
  argv: [],
  cwd,
  env: {},
  providerHome: { root: path.join(cwd, "home") },
  allowedDomains: [],
  deniedDomains: [],
  ask: async () => ({ allow: false }),
});

describe("local ports for OpenCode on macOS", () => {
  it("only OpenCode's sessions on macOS may open local ports", () => {
    const binding = (runtime: SandboxSessionOptions["runtime"], platform: NodeJS.Platform) =>
      buildConfig(options(runtime), cwd, undefined, platform).network.allowLocalBinding ?? false;
    expect(binding("opencode", "darwin")).toBe(true);
    expect(binding("opencode", "linux")).toBe(false);
    for (const runtime of ["codex", "claude", "pi", null] as const) {
      expect(binding(runtime, "darwin")).toBe(false);
      expect(binding(runtime, "linux")).toBe(false);
    }
    expect(opensLocalPorts("opencode", "darwin")).toBe(true);
  });

  it("the warning names what its agents can then reach", () => {
    expect(OPENCODE_MACOS_WARNING).toMatch(/Kith's own server/);
    expect(OPENCODE_MACOS_WARNING).toMatch(/No local services/);
  });
});

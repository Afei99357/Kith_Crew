// A page's own model server on the local network (an OpenCode or Pi provider whose baseURL is a
// machine on your LAN) stays reachable in every websites mode, exactly at its address and port,
// while every other local address stays refused.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createResolvedAddressGuard } from "@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  modelServerAllows,
  namesLocalPlace,
  PAGE_DENIED_RESOLVED_ADDRESSES,
  pageWebsites,
} from "../apps/server/src/pages/page-access.js";
import { withModelServers } from "../apps/server/src/pages/page-sandbox.js";
import { modelServerUrls } from "../apps/server/src/sandbox/provider-access.js";
import {
  buildConfig,
  type SandboxSessionOptions,
} from "../apps/server/src/sandbox/sandbox-manager.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A resolver seam: names to addresses. */
const resolver =
  (table: Record<string, string[]>) =>
  async (name: string): Promise<string[]> =>
    table[name] ?? [];

describe("the page's own model server on the local network", () => {
  it("allows exactly the model server's resolved private address at its port", async () => {
    const resolve = resolver({
      "intuition.local": ["192.168.1.50"],
      "llm.lan": ["fd00::5"],
      "api.example.com": ["93.184.216.34"],
    });
    expect(await modelServerAllows(["http://intuition.local:1234/v1"], resolve)).toEqual([
      "192.168.1.50:1234",
    ]);
    expect(await modelServerAllows(["https://llm.lan/v1"], resolve)).toEqual(["[fd00::5]:443"]);
    expect(await modelServerAllows(["http://llm.lan/v1"], resolve)).toEqual(["[fd00::5]:80"]);
    // A public server needs no exception; a literal address is listed by name already.
    expect(await modelServerAllows(["https://api.example.com/v1"], resolve)).toEqual([]);
    expect(await modelServerAllows(["http://192.168.1.60:8080/v1"], resolve)).toEqual([]);
    expect(await modelServerAllows(["not a url"], resolve)).toEqual([]);
  });

  it("srt then reaches the model server by its name, and still refuses every other local address", () => {
    const guard = createResolvedAddressGuard({
      allowedDomains: ["intuition.local", "192.168.1.50:1234"],
      deniedResolvedAddresses: PAGE_DENIED_RESOLVED_ADDRESSES,
      localAddresses: () => [],
    });
    expect(guard.permits("intuition.local", "192.168.1.50", 1234)).toBe(true);
    // The same machine on another port, another LAN machine, a rebinding name: refused.
    expect(guard.permits("intuition.local", "192.168.1.50", 22)).toBe(false);
    expect(guard.permits("intuition.local", "192.168.1.51", 1234)).toBe(false);
    expect(guard.permits("evil.example.com", "10.0.0.5", 1234)).toBe(false);
  });

  it("an OpenCode page home's provider baseURL becomes that exception in the sandbox config", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-model-host-"));
    dirs.push(dir);
    const config = path.join(dir, "config");
    mkdirSync(config, { recursive: true });
    writeFileSync(
      path.join(config, "opencode.json"),
      JSON.stringify({
        provider: { intuition: { options: { baseURL: "http://intuition.local:1234/v1" } } },
      }),
    );
    const home = {
      root: config,
      opencode: {
        data: path.join(dir, "data"),
        config,
        cache: path.join(dir, "cache"),
        state: path.join(dir, "state"),
      },
    };
    expect(modelServerUrls("opencode", home)).toEqual(["http://intuition.local:1234/v1"]);
    const options = {
      runtime: "opencode",
      providerHome: home,
      worktree: dir,
      cwd: dir,
      argv: ["true"],
      env: {},
      allowedDomains: [],
      deniedDomains: [],
      deniedResolvedAddresses: PAGE_DENIED_RESOLVED_ADDRESSES,
      ask: async () => ({ allow: false }),
    } satisfies SandboxSessionOptions;
    const withServers = await withModelServers(
      options,
      resolver({ "intuition.local": ["192.168.1.50"] }),
    );
    expect(withServers.modelServerAddresses).toEqual(["192.168.1.50:1234"]);
    const network = buildConfig(withServers, path.join(dir, "tmp")).network;
    expect(network.allowedDomains).toEqual(
      expect.arrayContaining(["intuition.local", "192.168.1.50:1234"]),
    );
    expect(network.deniedResolvedAddresses).toEqual(PAGE_DENIED_RESOLVED_ADDRESSES);
    // Pi: models.json's baseUrl.
    const pi = path.join(dir, "pi");
    mkdirSync(pi);
    writeFileSync(
      path.join(pi, "models.json"),
      JSON.stringify({ providers: { lan: { baseUrl: "http://llm.lan:8080/v1" } } }),
    );
    expect(modelServerUrls("pi", { root: pi })).toEqual(["http://llm.lan:8080/v1"]);
    expect(modelServerUrls("codex", { root: pi })).toEqual([]);
  });

  it("a user's rule naming a local place is still dropped from the page's list", () => {
    const websites = pageWebsites({
      page: { id: "p1", websitesMode: "ask" },
      runtime: "opencode",
      lists: () => ({
        access: {
          websitesMode: "ask",
          anySiteOff: null,
          sitesAllowed: [],
          sitesDenied: [],
          foldersDenied: [],
        },
        rules: [
          { kind: "site", value: "intuition.local", action: "allow" },
          { kind: "site", value: "192.168.1.50:1234", action: "allow" },
          { kind: "site", value: "pypi.org", action: "allow" },
        ],
      }),
      requestInteraction: async () => ({ response: "deny" }),
      allowForPage: () => {},
      denyForPage: () => {},
      saveRule: () => {},
      refusal: "no local",
    });
    expect(websites?.allowedDomains).toEqual(["pypi.org"]);
    expect(namesLocalPlace("192.168.1.50:1234")).toBe(true);
  });
});

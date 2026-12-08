/**
 * Behind a proxy srt forwards by name and the proxy dials it, so srt's connect-time address check
 * never runs (Kith_Harness-d5j). Kith looks the name up itself first, and a proxy on this machine
 * (which can reach Kith's own server) turns a task's "internet" into a question for each site.
 */
import { networkInterfaces } from "node:os";
import { canonicalHost, isLocalService } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { localProxy } from "../apps/server/src/sandbox/proxy.js";
import { localAddressOf } from "../apps/server/src/sandbox/proxy-lookup.js";
import { networkAsk } from "../apps/server/src/sandbox/session-preparation.js";

const ownAddress = Object.values(networkInterfaces())
  .flatMap((entries) => entries ?? [])
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;

describe("a proxy on this machine", () => {
  it("is one at a loopback address, localhost or this machine's own address; a remote one is not", () => {
    expect(localProxy({ HTTP_PROXY: "http://127.0.0.1:7890" })).toBe("HTTP_PROXY");
    expect(localProxy({ https_proxy: "http://localhost:7890" })).toBe("https_proxy");
    expect(localProxy({ ALL_PROXY: "socks5://[::1]:7891" })).toBe("ALL_PROXY");
    expect(localProxy({ HTTP_PROXY: "proxy.example.com:8080" })).toBeNull();
    expect(localProxy({ HTTP_PROXY: "http://10.1.2.3:3128" })).toBeNull();
    expect(localProxy({})).toBeNull();
    if (ownAddress)
      expect(localProxy({ HTTP_PROXY: `http://${ownAddress}:7890` })).toBe("HTTP_PROXY");
  });
});

describe("a site's address behind a proxy", () => {
  const lookup = (answers: Record<string, string[]>) => async (name: string) =>
    (answers[name] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  const proxied = { HTTP_PROXY: "http://127.0.0.1:7890" };
  const isLocal = (address: string) => isLocalService(canonicalHost(address));

  it("is looked up: a name that points at this machine or the local network decides as that address", async () => {
    const answers = lookup({
      "127.0.0.1.nip.io": ["127.0.0.1"],
      "router.example": ["192.168.1.1"],
      "mixed.example": ["93.184.216.34", "127.0.0.1"],
      "example.org": ["93.184.216.34"],
    });
    expect(await localAddressOf("127.0.0.1.nip.io", proxied, isLocal, answers)).toBe("127.0.0.1");
    expect(await localAddressOf("router.example", proxied, isLocal, answers)).toBe("192.168.1.1");
    expect(await localAddressOf("mixed.example", proxied, isLocal, answers)).toBe("127.0.0.1");
    expect(await localAddressOf("example.org", proxied, isLocal, answers)).toBeNull();
    // A name it can't look up goes on as a name; without a proxy srt checks at connect time.
    expect(await localAddressOf("nowhere.example", proxied, isLocal, answers)).toBeNull();
    expect(await localAddressOf("127.0.0.1.nip.io", {}, isLocal, answers)).toBeNull();
  });
});

describe("a task's internet behind a proxy on this machine", () => {
  const session = (env: NodeJS.ProcessEnv) => {
    const asked: Array<{ resource: string; internet: unknown }> = [];
    const granted: string[] = [];
    const ask = networkAsk({
      runtime: "codex",
      env,
      requestInteraction: async (request) => {
        asked.push({ resource: request.resource ?? "", internet: request.details?.internet });
        return { response: "task" };
      },
      grantForTask: (grant) => granted.push(grant),
      saveRule: () => {},
      internetAllowed: () => true,
    });
    return { ask, asked, granted };
  };

  it("asks about each site, and 'for this task' allows that site only", async () => {
    const { ask, asked, granted } = session({ HTTP_PROXY: "http://127.0.0.1:7890" });
    expect(await ask({ id: "1", kind: "network", host: "example.org", port: 443 })).toMatchObject({
      allow: true,
    });
    expect(asked).toEqual([{ resource: "example.org", internet: undefined }]);
    expect(granted).toEqual(["example.org"]);
  });

  it("is open as before behind a remote proxy or none", async () => {
    for (const env of [{ HTTP_PROXY: "http://proxy.example.com:8080" }, {}]) {
      const { ask, asked } = session(env);
      expect(await ask({ id: "1", kind: "network", host: "example.org", port: 443 })).toMatchObject(
        { allow: true },
      );
      expect(asked).toEqual([]);
    }
  });
});

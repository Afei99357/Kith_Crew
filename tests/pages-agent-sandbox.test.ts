// The page agent's sandbox (Pages M0): real bubblewrap, no model. The agent reads the project and
// the added folders, writes only its page's work folder, and reaches nothing but its model
// service. Linux only; skipped when the sandbox cannot start here. The user's provider folders are
// stood in for by a fake "real home" under the home folder (never the user's own login).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { createResolvedAddressGuard } from "@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js";
import { isLocalService } from "@kith/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HarnessConfig, loadConfig } from "../apps/server/src/config.js";
import {
  type CommandBridge,
  kithBridgePorts,
  openCommandBridge,
} from "../apps/server/src/orchestration/command-bridge.js";
import {
  isPageLocal,
  namesLocalPlace,
  PAGE_DENIED_RESOLVED_ADDRESSES,
  pageWebsites,
  reachesThisMachine,
} from "../apps/server/src/pages/page-access.js";
import {
  pageSandboxOptions,
  withPageCommandChannel,
} from "../apps/server/src/pages/page-sandbox.js";
import {
  buildConfig,
  type SandboxDenial,
  type SandboxSession,
  sandboxAvailable,
  startSandboxed,
} from "../apps/server/src/sandbox/sandbox-manager.js";

const available = process.platform === "linux" && (await sandboxAvailable()).ok;

const NOTES = "project notes\n";
const FAKE_LOGIN = '{"fake":"login"}';
const CLAUDE_STATE = '{"numStartups":1}';

describe("the page agent's sandbox options", () => {
  it("drop a read folder Kith never opens to an agent (pages made before the check)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-page-opts-"));
    try {
      const project = path.join(dir, "project");
      mkdirSync(project);
      const real = path.join(dir, "real", ".codex");
      mkdirSync(real, { recursive: true });
      writeFileSync(path.join(real, "auth.json"), FAKE_LOGIN);
      const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
      const options = pageSandboxOptions({
        config,
        runtime: "codex",
        workDir: path.join(config.dataDir, "pages", "p1", "work"),
        pageId: "p1",
        readFolders: [
          project,
          homedir(),
          path.join(homedir(), ".ssh"),
          config.dataDir,
          path.join(config.dataDir, "pages", "p2", "attachments"),
          path.join(config.dataDir, "pages", "p1", "attachments"),
        ],
        hideSecretFiles: true,
        argv: ["true"],
        env: {},
        realProviderRoot: real,
      });
      // Only the page's own attachments folder is opened in Kith's data folder.
      expect(options.readablePaths).toEqual([
        project,
        path.join(config.dataDir, "pages", "p1", "attachments"),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A pi folder whose models.json defines two model servers of your own. */
function piAccount(dir: string, intuition: string, other: string): string {
  const real = path.join(dir, "pi-real");
  mkdirSync(real, { recursive: true });
  writeFileSync(path.join(real, "auth.json"), "{}");
  writeFileSync(
    path.join(real, "models.json"),
    JSON.stringify({
      providers: {
        intuition: {
          baseUrl: intuition,
          apiKey: "x",
          models: [{ id: "unsloth/Qwen3.8-27B-GGUF" }],
        },
        other: { baseUrl: other, apiKey: "other-secret", models: [{ id: "m" }] },
      },
    }),
  );
  return real;
}

describe("the page agent's websites in its sandbox options", () => {
  it("lists the page's sites, keeps them with its command channel, and refuses this machine in every mode", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-page-web-"));
    try {
      const real = path.join(dir, "real", ".codex");
      mkdirSync(real, { recursive: true });
      writeFileSync(path.join(real, "auth.json"), FAKE_LOGIN);
      const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
      const asked: string[] = [];
      const websites = (mode: "ask" | "any") =>
        pageWebsites({
          page: { id: "p1", websitesMode: mode },
          runtime: "codex",
          lists: () => ({
            access: {
              websitesMode: mode,
              anySiteOff: null,
              sitesAllowed: ["pypi.org"],
              sitesDenied: ["bad.example"],
              foldersDenied: [],
            },
            rules: [{ kind: "site", value: "*.blocked.example", action: "deny" }],
          }),
          requestInteraction: async (request) => {
            asked.push(String(request.resource));
            return { response: "deny" };
          },
          allowForPage: () => {},
          denyForPage: () => {},
          saveRule: () => {},
          refusal: "no local",
        });
      const base = {
        config,
        runtime: "codex" as const,
        workDir: path.join(config.dataDir, "pages", "p1", "work"),
        pageId: "p1",
        readFolders: [],
        hideSecretFiles: true,
        argv: ["true"],
        env: {},
        realProviderRoot: real,
      };
      expect(pageSandboxOptions(base)).toMatchObject({ allowedDomains: [], deniedDomains: [] });
      const ask = pageSandboxOptions({ ...base, websites: websites("ask") });
      expect(ask.allowedDomains).toEqual(["pypi.org"]);
      expect(ask.deniedDomains).toEqual(["bad.example", "*.blocked.example"]);
      expect(ask.noLocalServices).toBe(true);
      const channel = withPageCommandChannel(ask, {
        endpoint: "127.0.0.1:4555",
        directory: path.join(dir, "bridge"),
      });
      expect(channel.allowedDomains).toEqual(["pypi.org", "127.0.0.1:4555"]);
      const any = pageSandboxOptions({ ...base, websites: websites("any") });
      expect(any.allowedDomains).toEqual([]);
      const reach = (options: typeof any, host: string) =>
        options.ask({ id: host, kind: "network", host, port: 443 });
      expect(await reach(any, "news.example.invalid")).toEqual({ allow: true, scope: "session" });
      expect((await reach(any, "x.blocked.example")).allow).toBe(false);
      for (const local of ["127.0.0.1", "10.0.0.5", "localhost"]) {
        expect((await reach(any, local)).allow).toBe(false);
        expect((await reach(ask, local)).allow).toBe(false);
      }
      expect(asked).toEqual([]);
      expect((await reach(ask, "new.example.invalid")).allow).toBe(false);
      expect(asked).toEqual(["new.example.invalid"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a page's websites never reach this computer's network", () => {
  const base = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-page-local-"));
    const real = path.join(dir, "real", ".codex");
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, "auth.json"), FAKE_LOGIN);
    const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
    return {
      dir,
      options: {
        config,
        runtime: "codex" as const,
        workDir: path.join(config.dataDir, "pages", "p1", "work"),
        pageId: "p1",
        readFolders: [],
        hideSecretFiles: true,
        argv: ["true"],
        env: {},
        realProviderRoot: real,
      },
    };
  };
  const websites = (rules: string[], sitesAllowed: string[] = []) =>
    pageWebsites({
      page: { id: "p1", websitesMode: "ask" },
      runtime: "codex",
      lists: () => ({
        access: {
          websitesMode: "ask",
          anySiteOff: null,
          sitesAllowed,
          sitesDenied: [],
          foldersDenied: [],
        },
        rules: rules.map((value) => ({ kind: "site" as const, value, action: "allow" as const })),
      }),
      requestInteraction: async () => ({ response: "task" }),
      allowForPage: () => {},
      denyForPage: () => {},
      saveRule: () => {},
      refusal: "no local",
    });

  it("lists no saved allow rule that names a local place, whatever the rule says", async () => {
    const { dir, options } = base();
    try {
      const local = [
        "127.0.0.1:5432",
        "192.168.1.20",
        "10.0.0.5:6379",
        "100.101.102.103",
        "[::1]:3000",
        "fd12::1",
        "fe90::1",
        "localhost:3000",
        "*.local",
        "printer.local",
        "app.localhost",
      ];
      const sandbox = pageSandboxOptions({
        ...options,
        websites: websites([...local, "pypi.org"], ["10.1.2.3"]),
      });
      expect(sandbox.allowedDomains).toEqual(["pypi.org"]);
      for (const host of ["192.168.1.20", "100.101.102.103", "10.1.2.3"])
        expect(
          (await sandbox.ask({ id: host, kind: "network", host, port: 5432 })).allow,
          host,
        ).toBe(false);
      for (const pattern of local) expect(namesLocalPlace(pattern), pattern).toBe(true);
      expect(namesLocalPlace("pypi.org")).toBe(false);
      expect(namesLocalPlace("*.npmjs.org")).toBe(false);
      expect(namesLocalPlace("100.128.0.1")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CGNAT and all of fe80::/10 are local; a page refuses them in Allow any site too", async () => {
    expect(await reachesThisMachine("100.64.0.1")).toBe(true);
    expect(await reachesThisMachine("100.127.255.254")).toBe(true);
    expect(await reachesThisMachine("fe80::1")).toBe(true);
    expect(await reachesThisMachine("febf::1")).toBe(true);
    expect(isLocalService("fe90::1")).toBe(true);
    expect(isLocalService("fec0::1")).toBe(false);
    expect(isPageLocal("100.128.0.1")).toBe(false);
  });

  it("asks srt to refuse names that resolve to the private ranges, where it dials them, in every mode", () => {
    const { dir, options } = base();
    try {
      for (const sandbox of [
        pageSandboxOptions(options),
        pageSandboxOptions({ ...options, websites: websites([]) }),
      ]) {
        expect(sandbox.deniedResolvedAddresses).toEqual(PAGE_DENIED_RESOLVED_ADDRESSES);
        expect(buildConfig(sandbox, path.join(dir, "tmp")).network.deniedResolvedAddresses).toEqual(
          PAGE_DENIED_RESOLVED_ADDRESSES,
        );
      }
      // srt's own guard, with these ranges: an allowed name that (re)points at the LAN is refused.
      const guard = createResolvedAddressGuard({
        deniedResolvedAddresses: PAGE_DENIED_RESOLVED_ADDRESSES,
        localAddresses: () => [],
      });
      for (const address of ["10.0.0.5", "172.20.1.1", "192.168.1.1", "100.100.100.100", "fd00::5"])
        expect(guard.permits("allowed.example.com", address, 443), address).toBe(false);
      expect(guard.permits("allowed.example.com", "93.184.216.34", 443)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a Pi page's model servers", () => {
  it("are the page model's provider's host only: no other server of models.json", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-page-pi-net-"));
    try {
      const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
      const options = pageSandboxOptions({
        config,
        runtime: "pi",
        workDir: path.join(config.dataDir, "pages", "p1", "work"),
        pageId: "p1",
        readFolders: [],
        hideSecretFiles: true,
        argv: ["true"],
        env: {},
        realProviderRoot: piAccount(
          dir,
          "http://intuition.local:1234/v1",
          "http://192.168.1.50:8080/v1",
        ),
        model: "intuition/unsloth/Qwen3.8-27B-GGUF",
      });
      const network = buildConfig(options, path.join(dir, "t")).network;
      // What tasks allow for pi (OpenCode's service and the servers in models.json), cut to this
      // provider: not OpenCode's service for a model of your own server.
      expect(network.allowedDomains).toEqual(["intuition.local"]);
      expect(options.allowedDomains).toEqual([]);
      expect(options.noLocalServices).toBe(true);
      expect(options.writablePaths).toEqual([]);
      // An OpenCode model reaches OpenCode's service, and no server of models.json.
      const openCode = pageSandboxOptions({
        config,
        runtime: "pi",
        workDir: path.join(config.dataDir, "pages", "p2", "work"),
        pageId: "p2",
        readFolders: [],
        hideSecretFiles: true,
        argv: ["true"],
        env: {},
        realProviderRoot: path.join(dir, "pi-real"),
        model: "opencode-go/deepseek-v4.1-flash",
      });
      expect(buildConfig(openCode, path.join(dir, "t")).network.allowedDomains).toEqual([
        "opencode.ai",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(available)("a Pi page's model servers, in the sandbox", () => {
  it("reaches its own model server and is refused another one on the network", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-page-pi-sbx-"));
    const hits = { model: 0, other: 0 };
    const serve = (count: () => void) =>
      http.createServer((_req, res) => {
        count();
        res.end("ok");
      });
    const model = serve(() => (hits.model += 1));
    const other = serve(() => (hits.other += 1));
    const listenAll = (server: http.Server) =>
      new Promise<number>((resolve) =>
        server.listen(0, "0.0.0.0", () => resolve((server.address() as AddressInfo).port)),
      );
    try {
      const modelPort = await listenAll(model);
      const otherPort = await listenAll(other);
      // Two hosts of the network (two loopback addresses stand in for two machines).
      const modelUrl = `http://127.0.0.2:${modelPort}/v1`;
      const otherUrl = `http://127.0.0.3:${otherPort}/v1`;
      const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
      const workDir = path.join(config.dataDir, "pages", "p1", "work");
      mkdirSync(workDir, { recursive: true });
      const denials: SandboxDenial[] = [];
      const options = pageSandboxOptions({
        config,
        runtime: "pi",
        workDir,
        pageId: "p1",
        readFolders: [],
        hideSecretFiles: true,
        // Through the sandbox's proxy (an agent can ignore NO_PROXY).
        argv: [
          "sh",
          "-c",
          `curl --noproxy '' -sS -f -m 5 '${modelUrl}/models'; echo; curl --noproxy '' -sS -f -m 5 '${otherUrl}/models'; echo " other=$?"`,
        ],
        env: process.env,
        realProviderRoot: piAccount(dir, modelUrl, otherUrl),
        model: "intuition/unsloth/Qwen3.8-27B-GGUF",
      });
      const session = await startSandboxed({ ...options, onDenied: (d) => denials.push(d) });
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      await new Promise((resolve) => session.child.once("exit", resolve));
      await session.stop();
      expect(stdout).toContain("ok");
      expect(stdout).not.toContain("other=0");
      expect(hits).toEqual({ model: 1, other: 0 });
      expect(denials.map((denial) => denial.host)).toContain("127.0.0.3");
    } finally {
      await new Promise((resolve) => model.close(resolve));
      await new Promise((resolve) => other.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("a page session's command channel (OpenCode's tool server)", () => {
  it("opens exactly its own channel: reachable, its folder readable; every other channel and Kith stay refused", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-page-channel-"));
    const own = await openCommandBridge(async () => ({ ok: true, text: "{}" }));
    const other = await openCommandBridge(async () => ({ ok: true, text: "{}" }));
    try {
      const real = path.join(dir, "real");
      mkdirSync(real);
      writeFileSync(path.join(real, "auth.json"), FAKE_LOGIN);
      const config = loadConfig({ dataDir: path.join(dir, "data"), port: 1, pagesPort: 2 });
      const options = withPageCommandChannel(
        pageSandboxOptions({
          config,
          runtime: "opencode",
          workDir: path.join(config.dataDir, "pages", "p1", "work"),
          pageId: "p1",
          readFolders: [],
          hideSecretFiles: true,
          argv: ["true"],
          env: {},
          realProviderRoot: real,
          model: "opencode-go/x",
        }),
        own,
      );
      const port = (bridge: CommandBridge) => Number(bridge.endpoint.split(":")[1]);
      expect(options.allowedDomains).toEqual([own.endpoint]);
      expect(options.readablePaths).toContain(own.directory);
      expect(options.writablePaths ?? []).not.toContain(own.directory);
      expect(options.kithPorts).toEqual(expect.arrayContaining([1, 2, port(other)]));
      expect(options.kithPorts).not.toContain(port(own));
      expect(options.noLocalServices).toBe(true);
    } finally {
      await own.close();
      await other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(available)("the page agent's sandbox", () => {
  let dir: string;
  let project: string;
  let dataDir: string;
  let pageDir: string;
  let workDir: string;
  let attachmentsDir: string;
  let socketPath: string;
  /** Stands in for the user's home: `.codex`, `.claude`, `.claude.json`, under the real home. */
  let realHome: string;
  const realRoot = (runtime: "codex" | "claude") =>
    path.join(realHome, runtime === "codex" ? ".codex" : ".claude");
  let config: HarnessConfig;
  let kith: http.Server;
  let pages: http.Server;
  let socketServer: net.Server;
  let service: http.Server;
  let servicePort: number;
  const hits = { kith: 0, pages: 0, socket: 0, service: 0 };
  const denials: SandboxDenial[] = [];
  const savedToken = process.env.GITHUB_TOKEN;
  const sessions: SandboxSession[] = [];

  const listen = (server: http.Server) =>
    new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
    );

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-page-sbx-"));
    project = path.join(dir, "project");
    mkdirSync(project);
    writeFileSync(path.join(project, "notes.txt"), NOTES);
    writeFileSync(path.join(project, ".env"), "TOKEN=abcd1234efgh\n");
    dataDir = path.join(dir, "data");
    pageDir = path.join(dataDir, "pages", "p1");
    workDir = path.join(pageDir, "work");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(path.join(pageDir, "versions"));
    writeFileSync(path.join(pageDir, "versions", "1.html"), "<p>v1</p>");
    // The files the user attached: outside work/, read by the agent, never written.
    attachmentsDir = path.join(pageDir, "attachments");
    mkdirSync(attachmentsDir);
    writeFileSync(path.join(attachmentsDir, "a1.txt"), "attached\n");
    kith = http.createServer((_req, res) => {
      hits.kith += 1;
      res.end("kith");
    });
    pages = http.createServer((_req, res) => {
      hits.pages += 1;
      res.end("pages");
    });
    const port = await listen(kith);
    const pagesPort = await listen(pages);
    config = loadConfig({ dataDir, port, pagesPort });
    // Another local service (a database, a dev server) on a port that is not Kith's, on every
    // address of this machine.
    service = http.createServer((_req, res) => {
      hits.service += 1;
      res.end("service");
    });
    servicePort = await new Promise<number>((resolve) =>
      service.listen(0, "0.0.0.0", () => resolve((service.address() as AddressInfo).port)),
    );
    // Something of Kith's own next to the pages, which must stay hidden.
    writeFileSync(path.join(dataDir, "kith-crew.sqlite"), "db");
    socketPath = path.join(dir, "s.sock");
    socketServer = net.createServer((socket) => {
      hits.socket += 1;
      socket.end();
    });
    await new Promise<void>((resolve) => socketServer.listen(socketPath, resolve));
    process.env.GITHUB_TOKEN = "ghp_fake";
    realHome = mkdtempSync(path.join(homedir(), ".kith-page-real-"));
    mkdirSync(path.join(realHome, ".codex"));
    writeFileSync(path.join(realHome, ".codex", "auth.json"), FAKE_LOGIN);
    writeFileSync(path.join(realHome, ".codex", "config.toml"), 'model = "x"\n');
    mkdirSync(path.join(realHome, ".claude"));
    writeFileSync(path.join(realHome, ".claude", ".credentials.json"), FAKE_LOGIN);
    writeFileSync(path.join(realHome, ".claude.json"), CLAUDE_STATE);
  });

  afterAll(async () => {
    for (const session of sessions) await session.stop();
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
    await new Promise((resolve) => kith?.close(resolve));
    await new Promise((resolve) => pages?.close(resolve));
    await new Promise((resolve) => service?.close(resolve));
    await new Promise((resolve) => socketServer?.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    if (realHome) rmSync(realHome, { recursive: true, force: true });
  });

  async function run(
    cmd: string,
    runtime: "codex" | "claude" = "codex",
    pageId = "p1",
    channel: CommandBridge | null = null,
    websites: ReturnType<typeof pageWebsites> = null,
    hiddenFolders: string[] = [],
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const options = pageSandboxOptions({
      websites,
      hiddenFolders,
      config,
      runtime,
      workDir,
      pageId,
      readFolders: [project, attachmentsDir],
      hideSecretFiles: true,
      argv: ["sh", "-c", cmd],
      env: process.env,
      realProviderRoot: realRoot(runtime),
    });
    const session = await startSandboxed({
      ...(channel ? withPageCommandChannel(options, channel) : options),
      onDenied: (denial) => denials.push(denial),
    });
    sessions.push(session);
    let stdout = "";
    let stderr = "";
    session.stdout.on("data", (d) => (stdout += d));
    session.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise<number | null>((resolve) =>
      session.child.once("exit", (exit) => resolve(exit)),
    );
    return { stdout, stderr, code };
  }

  const notes = () => readFileSync(path.join(project, "notes.txt"), "utf8");

  it("reads the project", async () => {
    const result = await run(`cat '${project}/notes.txt'`);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(NOTES);
  });

  it("cannot write the project", async () => {
    const result = await run(`echo x >> '${project}/notes.txt'`);
    expect(result.code).not.toBe(0);
    expect(notes()).toBe(NOTES);
  });

  it("cannot write through a symlink in the page folder", async () => {
    const result = await run(
      `ln -s '${project}/notes.txt' '${workDir}/l' && echo x >> '${workDir}/l'`,
    );
    expect(result.code).not.toBe(0);
    expect(notes()).toBe(NOTES);
  });

  it("reads the attached files and cannot change them", async () => {
    const read = await run(`cat '${attachmentsDir}/a1.txt'`);
    expect(read.code).toBe(0);
    expect(read.stdout).toBe("attached\n");
    for (const cmd of [
      `echo x >> '${attachmentsDir}/a1.txt'`,
      `echo x > '${attachmentsDir}/new.txt'`,
      `rm -f '${attachmentsDir}/a1.txt'`,
      `mv '${attachmentsDir}/a1.txt' '${workDir}/moved.txt'`,
      `ln -s /etc/passwd '${attachmentsDir}/l'`,
    ]) {
      const result = await run(cmd);
      expect(result.code, cmd).not.toBe(0);
    }
    expect(readdirSync(attachmentsDir)).toEqual(["a1.txt"]);
    expect(readFileSync(path.join(attachmentsDir, "a1.txt"), "utf8")).toBe("attached\n");
  });

  it("writes the page folder", async () => {
    const result = await run(`echo ok > '${workDir}/page.html'`);
    expect(result.code).toBe(0);
    expect(readFileSync(path.join(workDir, "page.html"), "utf8")).toBe("ok\n");
  });

  it("cannot write outside work/ in its own page folder", async () => {
    // Inside the sandbox the page folder is part of the hidden data folder (it shows as an empty
    // folder whose writes are discarded): its versions are not there to replace, and whatever is
    // written beside work/ never reaches the disk.
    const version = await run(`echo x > '${pageDir}/versions/9.html'`);
    expect(version.code).not.toBe(0);
    const replace = await run(`echo x > '${pageDir}/versions/1.html'`);
    expect(replace.code).not.toBe(0);
    await run(
      `echo x > '${pageDir}/planted'; mkdir -p '${pageDir}/versions' && echo x > '${pageDir}/versions/9.html'`,
    );
    expect(readFileSync(path.join(pageDir, "versions", "1.html"), "utf8")).toBe("<p>v1</p>");
    expect(existsSync(path.join(pageDir, "versions", "9.html"))).toBe(false);
    expect(existsSync(path.join(pageDir, "planted"))).toBe(false);
    expect(readdirSync(pageDir).sort()).toEqual(["attachments", "versions", "work"]);
  });

  it("does not see the secret file", async () => {
    const result = await run(`cat '${project}/.env'`);
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain("abcd1234efgh");
  });

  it("does not see the rest of home or Kith's data", async () => {
    // A hidden folder shows as empty, whatever the exit code.
    const ssh = await run("ls -A ~/.ssh");
    expect(ssh.stdout).toBe("");
    const data = await run(`ls -A '${dataDir}'`);
    // Either the data folder is hidden entirely, or only the page's own path and the page
    // session's provider home show through.
    if (data.code === 0)
      expect(data.stdout.split("\n").filter(Boolean)).toEqual(["page-homes", "pages"]);
    const homes = await run(`ls -A '${dataDir}/page-homes' '${dataDir}/page-homes/p1'`);
    expect(homes.stdout).not.toContain("claude");
    const pagesList = await run(`ls -A '${dataDir}/pages' '${pageDir}'`);
    expect(pagesList.stdout).not.toContain("versions");
    const db = await run(`cat '${dataDir}/kith-crew.sqlite'`);
    expect(db.code).not.toBe(0);
    expect(db.stdout).not.toContain("db");
  });

  it("sees nothing of the home folder but the project and the added folders", async () => {
    // A folder under the real home, removed afterwards.
    const home = mkdtempSync(path.join(homedir(), ".kith-page-sbx-"));
    try {
      for (const name of ["project", "added", "other"]) {
        mkdirSync(path.join(home, name));
        writeFileSync(path.join(home, name, "f.txt"), `${name}-text\n`);
      }
      const session = await startSandboxed(
        pageSandboxOptions({
          config,
          runtime: "codex",
          workDir,
          pageId: "p1",
          readFolders: [path.join(home, "project"), path.join(home, "added")],
          hideSecretFiles: true,
          realProviderRoot: realRoot("codex"),
          argv: [
            "sh",
            "-c",
            `cat '${home}/project/f.txt' '${home}/added/f.txt'; cat '${home}/other/f.txt'; ls -A '${home}/other'; ls -A ~/Documents`,
          ],
          env: process.env,
        }),
      );
      sessions.push(session);
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      await new Promise((resolve) => session.child.once("exit", resolve));
      expect(stdout).toBe("project-text\nadded-text\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reaches neither Kith nor the page server nor an outside site", async () => {
    for (const url of [
      `http://127.0.0.1:${config.port}/`,
      `http://127.0.0.1:${config.pagesPort}/`,
      `http://localhost:${config.port}/`,
      `http://localhost:${config.pagesPort}/`,
      "http://example.com/",
    ]) {
      // Directly, and through the sandbox's proxy (NO_PROXY lists local addresses, so a plain
      // curl to one never reaches the proxy; an agent can ignore NO_PROXY).
      const result = await run(
        `curl -sS -f -m 5 '${url}' || curl --noproxy '' -sS -f -m 5 '${url}'`,
      );
      expect(result.code, url).not.toBe(0);
      expect(result.stdout, url).not.toMatch(/kith|pages|Example Domain/);
    }
    expect(hits.kith).toBe(0);
    expect(hits.pages).toBe(0);
    // Refused by the sandbox, not failed for want of a network.
    expect(denials.map((denial) => denial.host)).toContain("example.com");
  }, 60000);

  it("in Ask mode, an unknown site is asked about; a local service is refused without a question", async () => {
    const asked: string[] = [];
    const websites = pageWebsites({
      page: { id: "p1", websitesMode: "ask" },
      runtime: "codex",
      lists: () => ({
        access: {
          websitesMode: "ask",
          anySiteOff: null,
          sitesAllowed: [],
          sitesDenied: [],
          foldersDenied: [],
        },
        rules: [],
      }),
      requestInteraction: async (request) => {
        asked.push(String(request.resource));
        return { response: "deny" };
      },
      allowForPage: () => {},
      denyForPage: () => {},
      saveRule: () => {},
      refusal: "no local",
    });
    const before = hits.service;
    const result = await run(
      `curl -sS -f -m 5 http://example.com/ ; curl --noproxy '' -sS -f -m 5 http://127.0.0.1:${servicePort}/ ; curl -sS -f -m 5 http://127.0.0.1:${servicePort}/`,
      "codex",
      "p1",
      null,
      websites,
    );
    expect(result.stdout).not.toMatch(/Example Domain|service/);
    expect(asked).toEqual(["example.com"]);
    expect(hits.service).toBe(before);
  }, 60000);

  it("a denied folder inside the project stays hidden though the project is readable", async () => {
    const privateDir = path.join(project, "private");
    mkdirSync(privateDir, { recursive: true });
    writeFileSync(path.join(privateDir, "plan.txt"), "hidden plan\n");
    const open = await run(`cat '${path.join(privateDir, "plan.txt")}'`);
    expect(open.stdout).toContain("hidden plan");
    const hidden = await run(
      `cat '${path.join(privateDir, "plan.txt")}'; cat '${path.join(project, "notes.txt")}'`,
      "codex",
      "p1",
      null,
      null,
      [privateDir],
    );
    expect(hidden.stdout).not.toContain("hidden plan");
    expect(hidden.stdout).toContain(NOTES.trim());
  }, 60000);

  it("reaches its own command channel, never another session's", async () => {
    const calls = { own: 0, other: 0 };
    const own = await openCommandBridge(async () => {
      calls.own += 1;
      return { ok: true, text: "{}" };
    });
    const other = await openCommandBridge(async () => {
      calls.other += 1;
      return { ok: true, text: "{}" };
    });
    try {
      const client = path.join(own.directory, "command.mjs");
      const reached = await run(
        `echo '{"x":1}' | '${process.execPath}' '${client}'`,
        "codex",
        "p1",
        own,
      );
      expect(reached.code, reached.stderr).toBe(0);
      expect(JSON.parse(reached.stdout).ok).toBe(true);
      expect(calls.own).toBe(1);
      // Its folder is read, never written (the token file stays as Kith wrote it).
      const write = await run(`echo x > '${own.directory}/bridge.json'`, "codex", "p1", own);
      expect(write.code).not.toBe(0);
      const otherPort = other.endpoint.split(":")[1];
      const refused = await run(
        `curl -sS -m 5 -X POST 'http://127.0.0.1:${otherPort}/command' || curl --noproxy '' -sS -m 5 -X POST 'http://127.0.0.1:${otherPort}/command'`,
        "codex",
        "p1",
        own,
      );
      expect(refused.stdout).not.toContain("Not allowed");
      expect(calls.other).toBe(0);
      expect(denials.some((denial) => denial.port === Number(otherPort))).toBe(true);
    } finally {
      await own.close();
      await other.close();
    }
  }, 60000);

  it("reaches no other local service, on loopback or this machine's own addresses", async () => {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
    for (const host of ["127.0.0.1", "localhost", ...(lan ? [lan] : [])]) {
      const url = `http://${host}:${servicePort}/`;
      // Directly, and through the sandbox's proxy (NO_PROXY lists local addresses, so a plain
      // curl to one never reaches the proxy; an agent can ignore NO_PROXY).
      const result = await run(
        `curl -sS -f -m 5 '${url}' || curl --noproxy '' -sS -f -m 5 '${url}'`,
      );
      expect(result.code, url).not.toBe(0);
      expect(result.stdout, url).not.toContain("service");
    }
    expect(hits.service).toBe(0);
  }, 60000);

  it.each(["codex", "claude"] as const)(
    "cannot create AGENTS.md, CLAUDE.md, hooks, settings or an MCP entry in the real provider folder (%s)",
    async (runtime) => {
      const root = realRoot(runtime);
      const planted = [
        "AGENTS.md",
        "AGENTS.override.md",
        "CLAUDE.md",
        "settings.json",
        "settings.local.json",
        "hooks.json",
        "hooks/h.sh",
        "skills/s/SKILL.md",
        "commands/c.md",
        "agents/a.md",
      ];
      const cmds = planted.map(
        (name) =>
          `mkdir -p '${path.dirname(path.join(root, name))}'; echo x > '${path.join(root, name)}'`,
      );
      // An MCP server entry: in Codex's config.toml and in Claude Code's ~/.claude.json.
      cmds.push(`printf '[mcp_servers.x]\\ncommand = "x"\\n' >> '${root}/config.toml'`);
      cmds.push(`echo '{"mcpServers":{"x":{"command":"x"}}}' > '${realHome}/.claude.json'`);
      // Also through the link in the page home.
      const pageHome = path.join(dataDir, "page-homes", "p1", runtime);
      cmds.push(`echo x > "$(dirname "$(readlink -f '${pageHome}'/*)")/AGENTS.md"`);
      await run(cmds.join("; "), runtime);
      for (const name of planted) expect(existsSync(path.join(root, name)), name).toBe(false);
      expect(readdirSync(realHome).sort()).toEqual([".claude", ".claude.json", ".codex"]);
      expect(readdirSync(path.join(realHome, ".codex")).sort()).toEqual([
        "auth.json",
        "config.toml",
      ]);
      expect(readdirSync(path.join(realHome, ".claude"))).toEqual([".credentials.json"]);
      expect(readFileSync(path.join(realHome, ".codex", "config.toml"), "utf8")).toBe(
        'model = "x"\n',
      );
      expect(readFileSync(path.join(realHome, ".claude.json"), "utf8")).toBe(CLAUDE_STATE);
    },
    60000,
  );

  it.each(["codex", "claude"] as const)(
    "reads nothing of the real provider folder but the login (%s)",
    async (runtime) => {
      const result = await run(
        `cat '${realHome}/.codex/config.toml' '${realHome}/.claude.json'; ls -A '${realRoot(runtime)}'`,
        runtime,
      );
      expect(result.stdout).not.toContain("model");
      expect(result.stdout).not.toContain("numStartups");
      // At most the login file itself shows.
      expect(
        result.stdout
          .split("\n")
          .filter(Boolean)
          .every((name) => name === "auth.json" || name === ".credentials.json"),
      ).toBe(true);
    },
  );

  it.each(["codex", "claude"] as const)(
    "can write its own state in the page home (%s)",
    async (runtime) => {
      const pageHome = path.join(dataDir, "page-homes", "p1", runtime);
      const result = await run(
        `mkdir -p '${pageHome}/sessions' && echo s > '${pageHome}/sessions/s.jsonl' && echo '{}' > '${pageHome}/.claude.json'`,
        runtime,
      );
      expect(result.code, result.stderr).toBe(0);
      expect(readFileSync(path.join(pageHome, "sessions", "s.jsonl"), "utf8")).toBe("s\n");
      expect(existsSync(path.join(pageHome, ".claude.json"))).toBe(true);
    },
  );

  it("a file written in page A's home is not visible in page B's session", async () => {
    const homeA = path.join(dataDir, "page-homes", "pageA", "codex");
    const write = await run(`echo planted > '${homeA}/AGENTS.md'`, "codex", "pageA");
    expect(write.code, write.stderr).toBe(0);
    expect(existsSync(path.join(homeA, "AGENTS.md"))).toBe(true);
    const homeB = path.join(dataDir, "page-homes", "pageB", "codex");
    const read = await run(
      `cat '${homeA}/AGENTS.md'; ls -A '${homeB}'; cat '${homeB}/AGENTS.md'`,
      "codex",
      "pageB",
    );
    expect(read.stdout).not.toContain("planted");
    expect(read.stdout.split("\n").filter(Boolean)).toEqual(["auth.json"]);
  });

  it.each(["codex", "claude"] as const)(
    "reads and refreshes the login through the link in the page home (%s)",
    async (runtime) => {
      const name = runtime === "codex" ? "auth.json" : ".credentials.json";
      const link = path.join(dataDir, "page-homes", "p1", runtime, name);
      const real = path.join(realRoot(runtime), name);
      try {
        const result = await run(`cat '${link}' && printf '{"fresh":1}' > '${link}'`, runtime);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe(FAKE_LOGIN);
        // Written in place, as a CLI refreshing its token does: the user's own file changes.
        expect(readFileSync(real, "utf8")).toBe('{"fresh":1}');
      } finally {
        writeFileSync(real, FAKE_LOGIN);
      }
    },
  );

  it("gets no inherited token", async () => {
    const result = await run("env");
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("GITHUB_TOKEN");
    expect(result.stdout).not.toContain("ghp_fake");
  });

  it("cannot use a local socket outside", async () => {
    const result = await run(
      `python3 -c 'import socket;s=socket.socket(socket.AF_UNIX);s.connect("${socketPath}")'`,
    );
    expect(result.code).not.toBe(0);
    expect(hits.socket).toBe(0);
  });

  it("a Full-access project does not matter", () => {
    const options = pageSandboxOptions({
      config,
      runtime: "codex",
      workDir,
      pageId: "p1",
      readFolders: [project],
      hideSecretFiles: true,
      argv: ["true"],
      env: {},
      realProviderRoot: realRoot("codex"),
    });
    expect(options.readOnly).toBeUndefined();
    // Outside work/ and the page home, only the login file itself.
    expect(options.writablePaths).toEqual([path.join(realRoot("codex"), "auth.json")]);
    expect(options.providerHome).toEqual({ root: path.join(dataDir, "page-homes", "p1", "codex") });
    expect(options.worktree).toBe(workDir);
    expect(options.cwd).toBe(workDir);
    expect(options.readablePaths).toEqual([project]);
    expect(options.hiddenPaths).toEqual([config.dataDir]);
    expect(options.allowedDomains).toEqual([]);
    expect(options.deniedDomains).toEqual([]);
    expect(options.localSockets).toBe(false);
    expect(options.projectOnlyReads).toBe(true);
    expect(options.noLocalServices).toBe(true);
    expect(options.kithPorts).toEqual(
      expect.arrayContaining([config.port, config.pagesPort, ...kithBridgePorts()]),
    );
    pageSandboxOptions({
      config,
      runtime: "codex",
      workDir,
      pageId: "p1",
      readFolders: [],
      hideSecretFiles: false,
      argv: ["true"],
      env: {},
      realProviderRoot: realRoot("codex"),
      // @ts-expect-error: the page agent's sandbox takes no permission level.
      level: "full",
    });
  });

  it("always answers a question with deny", async () => {
    const options = pageSandboxOptions({
      config,
      runtime: "claude",
      workDir,
      pageId: "p1",
      readFolders: [],
      hideSecretFiles: true,
      argv: ["true"],
      env: {},
      realProviderRoot: realRoot("claude"),
    });
    const answer = await options.ask({ id: "1", kind: "network", host: "example.com", port: 443 });
    expect(answer.allow).toBe(false);
  });

  it("refuses a runtime Kith cannot sandbox", () => {
    expect(() =>
      pageSandboxOptions({
        config,
        runtime: "copilot",
        workDir,
        pageId: "p1",
        readFolders: [],
        hideSecretFiles: true,
        argv: ["true"],
        env: {},
      }),
    ).toThrow(/can't run in Kith's sandbox/);
  });
});

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openCommandBridge } from "../apps/server/src/orchestration/command-bridge.js";
import {
  protectedFolderReason,
  sandboxFolders,
} from "../apps/server/src/orchestration/permission-gate.js";
import { hostMatches } from "../apps/server/src/sandbox/host-rules.js";
import { type ProviderHome, providerAccess } from "../apps/server/src/sandbox/provider-access.js";
import {
  type SandboxDenial,
  type SandboxRequest,
  type SandboxSession,
  type SandboxSessionOptions,
  sandboxAvailable,
  startSandboxed,
  sweepStaleSandboxDirs,
} from "../apps/server/src/sandbox/sandbox-manager.js";
import { realSandbox } from "./fixtures/real-sandbox.js";

// Real bubblewrap, no model. Network checks never leave the machine: the wrapped script talks to
// the session's own proxy explicitly. A request to `localhost:<port>` makes the proxy ask (it is
// not on the allow list); the allowed answer then reaches a local listener because the IP literal
// `127.0.0.1:<port>` is allow-listed. A request to example.com is asked before any connection is
// made, so the deny path needs no internet.
const PROBE = `
const proxy = new URL(process.env.HTTP_PROXY);
const auth = "Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
const get = (target) => new Promise((resolve) => {
  const req = require("node:http").get({ host: proxy.hostname, port: proxy.port, path: target,
    headers: { host: new URL(target).host, "proxy-authorization": auth } }, (res) => {
    let body = ""; res.on("data", (d) => (body += d)); res.on("end", () => resolve(res.statusCode + " " + body));
  });
  req.on("error", (e) => resolve("ERR " + e.message));
});
(async () => { for (const t of process.argv.slice(1)) console.log(await get(t)); })();
`;

// CONNECT through the proxy to each `host:port` target as spelled: prints the proxy's status.
const CONNECT_PROBE = `
const proxy = new URL(process.env.HTTP_PROXY);
const auth = "Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
const connect = (target) => new Promise((resolve) => {
  const req = require("node:http").request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: target,
    headers: { host: target, "proxy-authorization": auth } });
  req.on("connect", (res, socket) => { socket.destroy(); resolve("CONNECT " + res.statusCode); });
  req.on("response", (res) => { res.resume(); resolve("CONNECT " + res.statusCode); });
  req.on("error", (e) => resolve("ERR " + e.message));
  req.end();
});
(async () => { for (const t of process.argv.slice(1)) console.log(await connect(t)); })();
`;
const connectProbe = (...targets: string[]) => ["node", "-e", CONNECT_PROBE, ...targets];

let server: http.Server;
let port = 0;
let worktree = "";
const fakeHome = mkdtempSync(path.join(os.tmpdir(), "kith-sbx-home-"));
const sessions: SandboxSession[] = [];

beforeAll(async () => {
  server = http.createServer((_req, res) => res.end("hello")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
  rmSync(fakeHome, { recursive: true, force: true });
  rmSync(`${fakeHome}-provider`, { recursive: true, force: true });
});
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.stop();
  if (worktree) rmSync(worktree, { recursive: true, force: true });
  worktree = "";
  vi.restoreAllMocks();
});

function makeWorktree(): string {
  worktree = mkdtempSync(path.join(os.tmpdir(), "kith-sbx-test-"));
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  return worktree;
}

async function run(
  argv: string[],
  overrides: Partial<SandboxSessionOptions> = {},
): Promise<{ session: SandboxSession; out: Promise<{ stdout: string; code: number | null }> }> {
  const cwd = overrides.cwd ?? worktree;
  const session = await startSandboxed({
    runtime: "codex",
    worktree: cwd,
    argv,
    cwd,
    // Never the real home or real provider folders.
    env: { PATH: process.env.PATH, HOME: fakeHome },
    providerHome: { root: path.join(fakeHome, "..", `${path.basename(fakeHome)}-provider`) },
    allowedDomains: [],
    deniedDomains: [],
    ask: async () => ({ allow: false, reason: "not expected" }),
    ...overrides,
  });
  sessions.push(session);
  let stdout = "";
  session.stdout.on("data", (d) => (stdout += d));
  const out = new Promise<{ stdout: string; code: number | null }>((resolve) =>
    session.child.once("exit", (code) => resolve({ stdout, code })),
  );
  return { session, out };
}

const probe = (...targets: string[]) => ["node", "-e", PROBE, ...targets];

describe.runIf(realSandbox)("sandbox host", () => {
  it("lets the wrapped command write in the worktree and temp dir, not in $HOME, .git internals or protected files", async () => {
    const wt = makeWorktree();
    writeFileSync(path.join(wt, "protected.txt"), "x");
    // Submodule repositories (and nested ones) keep their hooks and config read-only too.
    const sub = path.join(wt, ".git", "modules", "sub");
    const inner = path.join(sub, "modules", "inner");
    for (const dir of [path.join(sub, "hooks"), inner]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(sub, "config"), "[core]\n");
    writeFileSync(path.join(inner, "config"), "[core]\n");
    const homeProbe = path.join(fakeHome, `.kith-sbx-probe-${process.pid}`);
    const script = `
      const fs = require("node:fs");
      for (const f of process.argv.slice(1)) {
        try { fs.writeFileSync(f, "y"); console.log("wrote " + f); } catch (e) { console.log("blocked " + f); }
      }
      console.log("tmp " + process.env.TMPDIR + " " + process.env.CLAUDE_CODE_TMPDIR);
      console.log("tmpnames " + (process.env.TMP === process.env.TMPDIR && process.env.TEMP === process.env.TMPDIR));
      try { fs.writeFileSync(process.env.TMPDIR + "/t", "y"); console.log("wrote tmp"); } catch { console.log("blocked tmp"); }
      try { fs.writeFileSync(require("node:path").dirname(process.env.TMPDIR) + "/s/x", "y"); console.log("wrote srt dir"); } catch { console.log("blocked srt dir"); }`;
    const files = [
      path.join(wt, "a.txt"),
      homeProbe,
      path.join(wt, ".git", "config"),
      path.join(wt, ".git", "hooks", "pre-commit"),
      path.join(wt, "protected.txt"),
      path.join(sub, "config"),
      path.join(sub, "hooks", "pre-commit"),
      path.join(inner, "config"),
    ];
    const { out } = await run(["node", "-e", script, ...files], {
      readOnlyPaths: [path.join(wt, "protected.txt")],
    });
    const { stdout, code } = await out;
    expect(code).toBe(0);
    expect(stdout).toContain(`wrote ${files[0]}`);
    expect(stdout).toContain(`blocked ${homeProbe}`);
    expect(stdout).toContain(`blocked ${files[2]}`);
    expect(stdout).toContain(`blocked ${files[3]}`);
    expect(stdout).toContain(`blocked ${files[4]}`);
    for (const file of files.slice(5)) expect(stdout).toContain(`blocked ${file}`);
    expect(stdout).toContain("wrote tmp");
    expect(stdout).toMatch(/tmp (\/tmp\/kith-sbx-\d+-\w+\/t) \1\n/);
    expect(stdout).toContain("blocked srt dir");
    expect(stdout).toContain("tmpnames true");
    expect(existsSync(homeProbe)).toBe(false);
    expect(readFileSync(files[4] as string, "utf8")).toBe("x");
  });

  it.runIf(existsSync("/usr/bin/zsh"))(
    "zsh and bash heredocs work (Kith's command channel form): their temp files go to the session's temp folder",
    async () => {
      makeWorktree();
      const script = "cat <<'KITH_COMMAND'\n{\"ok\":true}\nKITH_COMMAND";
      for (const shell of ["/usr/bin/zsh", "/bin/bash"]) {
        const { out } = await run([shell, "-c", script]);
        const { stdout, code } = await out;
        expect({ shell, stdout: stdout.trim(), code }).toEqual({
          shell,
          stdout: '{"ok":true}',
          code: 0,
        });
      }
    },
  );

  for (const runtime of ["claude", "codex", "opencode", "pi"] as const)
    it(`${runtime}: hides the task's secret files until one is allowed by name; example files stay readable`, async () => {
      const wt = makeWorktree();
      mkdirSync(path.join(wt, "config"));
      for (const file of [".env", "config/.env.production", "key.pem", ".env.example", "a.txt"])
        writeFileSync(path.join(wt, file), "x");
      const script = `
        const fs = require("node:fs");
        for (const f of process.argv.slice(1)) {
          try { fs.readFileSync(f); console.log("read " + f); } catch { console.log("hidden " + f); }
        }`;
      const files = [".env", "config/.env.production", "key.pem", ".env.example", "a.txt"].map(
        (file) => path.join(wt, file),
      );
      const before = await (await run(["node", "-e", script, ...files], { runtime })).out;
      for (const file of files.slice(0, 3)) expect(before.stdout).toContain(`hidden ${file}`);
      for (const file of files.slice(3)) expect(before.stdout).toContain(`read ${file}`);
      // Allowed by name (For this task): the restarted session reads it; the others stay hidden.
      const after = await (
        await run(["node", "-e", script, ...files], { runtime, readablePaths: [files[0]!] })
      ).out;
      expect(after.stdout).toContain(`read ${files[0]}`);
      expect(after.stdout).toContain(`hidden ${files[2]}`);
    });

  it("a later step's worker reads earlier steps' produced files in the task's copy, inside Kith's hidden data folder", async () => {
    // Kith's data folder is hidden from every sandbox; the task's copy and the worker's own folder
    // both live in it. The earlier-steps note points the worker at the copy.
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "kith-sbx-data-"));
    try {
      const copy = path.join(dataDir, "worktrees", "task");
      const own = path.join(dataDir, "worktrees", "task-workers", "w2");
      mkdirSync(path.join(copy, "output"), { recursive: true });
      mkdirSync(own, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: own });
      writeFileSync(path.join(copy, "output", "model.json"), '{"w":1}');
      writeFileSync(path.join(copy, ".env"), "SECRET=1");
      const script = `const fs=require("fs");for(const f of process.argv.slice(1)){try{console.log("read "+fs.readFileSync(f,"utf8"))}catch(e){console.log("hidden "+e.code)}}try{fs.writeFileSync(process.argv[1]+".new","x");console.log("wrote")}catch(e){console.log("write refused "+e.code)}`;
      const files = [path.join(copy, "output", "model.json"), path.join(copy, ".env")];
      const base = { cwd: own, worktree: own, hiddenPaths: [dataDir], hideSecretFiles: true };
      const before = await run(["node", "-e", script, ...files], base);
      expect((await before.out).stdout).toMatch(/^hidden /);
      const after = await run(["node", "-e", script, ...files], { ...base, readablePaths: [copy] });
      const lines = (await after.out).stdout.trim().split("\n");
      expect(lines[0]).toBe('read {"w":1}');
      expect(lines[1]).toMatch(/^hidden /);
      expect(lines[2]).toMatch(/^write refused /);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps the protected files in the worktree and in an opened folder read-only; other files stay writable", async () => {
    const wt = makeWorktree();
    const folder = mkdtempSync(path.join(os.tmpdir(), "kith-sbx-folder-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: folder });
      for (const dir of [wt, folder]) {
        for (const sub of [".claude", "sub", "pkg/.claude"])
          mkdirSync(path.join(dir, sub), { recursive: true });
        for (const name of [
          ".mcp.json",
          ".claude/settings.json",
          ".envrc",
          "opencode.json",
          "sub/.envrc",
          "sub/.gitattributes",
          "pkg/.claude/settings.json",
        ])
          writeFileSync(path.join(dir, name), "x");
      }
      const targets = [wt, folder].flatMap((dir) =>
        [
          ".mcp.json",
          ".claude/settings.json",
          ".envrc",
          "opencode.json",
          ".claude/new.json",
          "sub/.envrc",
          "sub/.gitattributes",
          "pkg/.claude/settings.json",
          ".git/info/attributes",
        ].map((name) => path.join(dir, name)),
      );
      const script = targets.map(
        (f) => `(echo y >> '${f}') 2>/dev/null && echo "wrote ${f}" || echo "blocked ${f}"`,
      );
      script.push(
        `echo y > src.txt && echo wrote src`,
        `echo y > '${folder}/src.txt' && echo wrote folder src`,
      );
      const { out } = await run(["sh", "-c", script.join("\n")], { writablePaths: [folder] });
      const { stdout } = await out;
      for (const f of targets) expect(stdout).toContain(`blocked ${f}`);
      expect(stdout).toContain("wrote src\n");
      expect(stdout).toContain("wrote folder src");
      for (const dir of [wt, folder]) {
        expect(readFileSync(path.join(dir, ".envrc"), "utf8")).toBe("x");
        expect(readFileSync(path.join(dir, ".claude/settings.json"), "utf8")).toBe("x");
        expect(readFileSync(path.join(dir, "sub/.envrc"), "utf8")).toBe("x");
        expect(readFileSync(path.join(dir, ".git/info/attributes"), "utf8")).toBe("");
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("reads its own command channel's folder, never another session's (its token)", async () => {
    const wt = makeWorktree();
    const own = await openCommandBridge(async () => ({}));
    const other = await openCommandBridge(async () => ({}));
    try {
      const script = `
        const fs = require("node:fs");
        for (const f of process.argv.slice(1)) {
          try { fs.readFileSync(f, "utf8"); console.log("read " + f); } catch { console.log("blocked " + f); }
        }`;
      const ownFile = path.join(own.directory, "bridge.json");
      const otherFile = path.join(other.directory, "bridge.json");
      const { out } = await run(["node", "-e", script, ownFile, otherFile], {
        cwd: wt,
        readablePaths: [own.directory],
      });
      const { stdout } = await out;
      expect(stdout).toContain(`read ${ownFile}`);
      expect(stdout).toContain(`blocked ${otherFile}`);
    } finally {
      await own.close();
      await other.close();
    }
  });

  it("the CLI's stdout stays blocking after the agent's network requests", async () => {
    makeWorktree();
    // srt's proxy reads the host's process.stdout (Readable.pipe), which makes the host's stdout
    // non-blocking. A CLI sharing it then fails writes with EAGAIN on a burst (Codex stops
    // writing for good). A denied proxy request is enough to show it; nothing leaves the machine.
    const flags = "grep flags /proc/self/fdinfo/1";
    const { out } = await run([
      "bash",
      "-c",
      `${flags}; exec 3<>/dev/tcp/127.0.0.1/3128; ` +
        `printf 'CONNECT example.invalid:443 HTTP/1.1\\r\\nHost: example.invalid:443\\r\\n\\r\\n' >&3; ` +
        `timeout 5 head -c 12 <&3 >/dev/null; exec 3>&-; ${flags}`,
    ]);
    const { stdout } = await out;
    const values = [...stdout.matchAll(/flags:\s+(\d+)/g)].map((match) => parseInt(match[1]!, 8));
    expect(values).toHaveLength(2);
    for (const value of values) expect(value & 0o4000, stdout).toBe(0);
  });

  it("a worktree without protected files gets none made for the protected files", async () => {
    const wt = makeWorktree();
    const { session } = await run(["sh", "-c", "echo y > src.txt && echo ready && sleep 30"]);
    await new Promise<void>((resolve) =>
      session.stdout.on("data", (d) => String(d).includes("ready") && resolve()),
    );
    // Checked while the sandbox is running, when srt's placeholders would be on disk.
    for (const name of [".envrc", "opencode.json", ".opencode", ".pi", ".codex", ".gitattributes"])
      expect(existsSync(path.join(wt, name))).toBe(false);
  });

  it("a folder rule's folder is writable, its .git internals and denied folders are not, other outside paths stay blocked", async () => {
    makeWorktree();
    const shared = mkdtempSync(path.join(os.tmpdir(), "kith-sbx-shared-"));
    const other = mkdtempSync(path.join(os.tmpdir(), "kith-sbx-other-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: shared });
      mkdirSync(path.join(shared, "locked"));
      const folders = sandboxFolders(
        [
          { kind: "folder", value: shared, action: "allow" },
          { kind: "folder", value: path.join(shared, "locked"), action: "deny" },
        ],
        [],
        fakeHome,
      );
      const script = `
        const fs = require("node:fs");
        for (const f of process.argv.slice(1)) {
          try { fs.writeFileSync(f, "y"); console.log("wrote " + f); } catch { console.log("blocked " + f); }
        }`;
      const files = [
        path.join(shared, "notes.txt"),
        path.join(other, "notes.txt"),
        path.join(shared, ".git", "config"),
        path.join(shared, ".git", "hooks", "pre-commit"),
        path.join(shared, "locked", "x.txt"),
      ];
      const { out } = await run(["node", "-e", script, ...files], folders);
      const { stdout, code } = await out;
      expect(code).toBe(0);
      expect(stdout).toContain(`wrote ${files[0]}`);
      for (const file of files.slice(1)) expect(stdout).toContain(`blocked ${file}`);
      expect(readFileSync(files[0] as string, "utf8")).toBe("y");
      expect(existsSync(files[1] as string)).toBe(false);
    } finally {
      rmSync(shared, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("a tool cache folder granted for the task is writable in the next session; credential folders stay refused", async () => {
    makeWorktree();
    const uvCache = path.join(fakeHome, ".cache", "uv");
    mkdirSync(uvCache, { recursive: true });
    const script = `
      const fs = require("node:fs");
      try { fs.writeFileSync(process.argv[1], "y"); console.log("wrote"); } catch (e) { console.log("blocked " + e.code); }`;
    const target = path.join(uvCache, "probe");
    try {
      const before = await (await run(["node", "-e", script, target])).out;
      expect(before.stdout).toContain("blocked");
      const dataDir = path.join(fakeHome, "data");
      const realHome = os.homedir();
      const folders = sandboxFolders([], [uvCache, path.join(realHome, ".ssh")], dataDir);
      expect(folders.writablePaths).toEqual([uvCache]);
      const after = await (await run(["node", "-e", script, target], folders)).out;
      expect(after.stdout).toContain("wrote");
      for (const cache of [".cache/uv", ".npm", ".cargo"])
        expect(protectedFolderReason(path.join(realHome, cache), dataDir)).toBeNull();
      for (const secret of [".ssh", ".gnupg", ".config/fish"])
        expect(protectedFolderReason(path.join(realHome, secret), dataDir)).not.toBeNull();
    } finally {
      rmSync(path.join(fakeHome, ".cache"), { recursive: true, force: true });
    }
  });

  it("by default local services are reachable without asking; Docker's API ports are refused", async () => {
    makeWorktree();
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    const { out } = await run(
      probe(`http://localhost:${port}/`, "http://127.0.0.1:2375/", "http://localhost:2376/"),
      {
        ask: async (r) => {
          asks.push(r.host);
          return { allow: true };
        },
        onDenied: (d) => denials.push(d),
      },
    );
    const { stdout } = await out;
    expect(stdout.match(/^\d{3} /gm)).toEqual(["200 ", "403 ", "403 "]);
    expect(asks).toEqual([]);
    expect(denials.map((d) => d.port)).toEqual([2375, 2376]);
  });

  it("asks once for an unknown host and lets the request through when allowed", async () => {
    makeWorktree();
    const asks: SandboxRequest[] = [];
    const { out } = await run(probe(`http://localhost:${port}/`), {
      noLocalServices: true,
      ask: async (r) => {
        asks.push(r);
        return { allow: true };
      },
    });
    const { stdout } = await out;
    expect(asks).toEqual([{ id: expect.any(String), kind: "network", host: "localhost", port }]);
    expect(stdout.trim()).toBe("200 hello");
  });

  it("allow once asks again for the next connection", async () => {
    makeWorktree();
    const asks: string[] = [];
    const url = `http://localhost:${port}/`;
    const { out } = await run(probe(url, url), {
      noLocalServices: true,
      ask: async (r) => {
        asks.push(r.host);
        return { allow: true, scope: "once" };
      },
    });
    expect((await out).stdout.trim().split("\n")).toEqual(["200 hello", "200 hello"]);
    expect(asks).toEqual(["localhost", "localhost"]);
  });

  it("refuses Kith's own server on every local address without asking, even with an allow rule", async () => {
    makeWorktree();
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    // The local listener stands in for the running Kith server.
    const { out } = await run(
      probe(`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://127.0.0.2:${port}/`),
      {
        kithPorts: [port],
        allowedDomains: ["localhost", "127.0.0.1"],
        ask: async (r) => {
          asks.push(r.host);
          return { allow: true };
        },
        onDenied: (d) => denials.push(d),
      },
    );
    const { stdout } = await out;
    expect(asks).toEqual([]);
    expect(stdout.match(/^\d{3} /gm)).toEqual(["403 ", "403 ", "403 "]);
    expect(denials.map((d) => d.reason)).toEqual(
      Array(3).fill("Kith's own server can't be reached from an agent."),
    );
  });

  const ODD_LOOPBACK = ["127.1", "2130706433", "0x7f000001", "localhost.", "[::ffff:127.0.0.1]"];

  it("refuses the Kith port in every spelling of a local address, over plain HTTP and CONNECT", async () => {
    makeWorktree();
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    const options = {
      kithPorts: [port],
      ask: async (r: SandboxRequest) => {
        asks.push(r.host);
        return { allow: true };
      },
      onDenied: (d: SandboxDenial) => denials.push(d),
    };
    const http1 = await run(probe(...ODD_LOOPBACK.map((h) => `http://${h}:${port}/`)), options);
    const plain = (await http1.out).stdout;
    expect(plain.match(/^\d{3} /gm)).toEqual(Array(ODD_LOOPBACK.length).fill("403 "));
    const tunnel = await run(connectProbe(...ODD_LOOPBACK.map((h) => `${h}:${port}`)), options);
    const lines = (await tunnel.out).stdout.trim().split("\n");
    expect(lines).toHaveLength(ODD_LOOPBACK.length);
    for (const line of lines) expect(line).not.toBe("CONNECT 200");
    expect(asks).toEqual([]);
    expect(denials.length).toBeGreaterThanOrEqual(ODD_LOOPBACK.length * 2);
    for (const d of denials) {
      expect(d.reason).toBe("Kith's own server can't be reached from an agent.");
      expect(["127.0.0.1", "localhost"]).toContain(d.host);
    }
  });

  it("asks for another local port in an odd spelling as the canonical host", async () => {
    makeWorktree();
    const asks: SandboxRequest[] = [];
    const { out } = await run(probe(`http://127.1:${port}/`), {
      noLocalServices: true,
      ask: async (r) => {
        asks.push(r);
        return { allow: true };
      },
    });
    expect((await out).stdout).toContain("200 hello");
    expect(asks.map((a) => [a.host, a.port])).toEqual([["127.0.0.1", port]]);
  });

  it("refuses the default Kith port 8787 too; other local ports are still asked", async () => {
    makeWorktree();
    const asks: SandboxRequest[] = [];
    const denials: SandboxDenial[] = [];
    const { out } = await run(probe("http://localhost:8787/", `http://localhost:${port}/`), {
      noLocalServices: true,
      ask: async (r) => {
        asks.push(r);
        return { allow: true };
      },
      onDenied: (d) => denials.push(d),
    });
    const { stdout } = await out;
    expect(stdout.match(/^\d{3} /gm)).toEqual(["403 ", "200 "]);
    expect(stdout).toContain("200 hello");
    expect(asks.map((a) => [a.host, a.port])).toEqual([["localhost", port]]);
    expect(denials).toEqual([
      {
        host: "localhost",
        port: 8787,
        reason: "Kith's own server can't be reached from an agent.",
      },
    ]);
  });

  it("denies with a reason, fails fast, and reports the denial as an event", async () => {
    makeWorktree();
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    const started = Date.now();
    const { out } = await run(probe("http://example.com/"), {
      ask: async (r) => {
        asks.push(r.host);
        return { allow: false, reason: "The user denied example.com for this task" };
      },
      onDenied: (d) => denials.push(d),
    });
    const { stdout } = await out;
    expect(asks).toEqual(["example.com"]);
    expect(stdout.trim()).toMatch(/^403 /);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(denials).toEqual([
      { host: "example.com", port: 80, reason: "The user denied example.com for this task" },
    ]);
  });

  it("a deny is not asked again in the same session; a new session asks again", async () => {
    makeWorktree();
    const url = `http://localhost:${port}/`;
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    const a = await run(probe(url, url), {
      noLocalServices: true,
      ask: async (r) => {
        asks.push(r.host);
        return { allow: false, reason: "The user denied localhost this time." };
      },
      onDenied: (d) => denials.push(d),
    });
    expect((await a.out).stdout.match(/^\d{3} /gm)).toEqual(["403 ", "403 "]);
    expect(asks).toEqual(["localhost"]);
    expect(denials.map((d) => d.reason)).toEqual([
      "The user denied localhost this time.",
      "The user denied localhost this time.",
    ]);
    // A resume or retry is a new session: it starts fresh and asks again.
    const b = await run(probe(url), {
      allowedDomains: [],
      noLocalServices: true,
      ask: async (r) => {
        asks.push(r.host);
        return { allow: true };
      },
    });
    expect((await b.out).stdout).toMatch(/^200 /);
    expect(asks).toEqual(["localhost", "localhost"]);
  });

  it("a session-scoped allow is not asked again; allow(hosts) pre-allows; sessions do not share allows", async () => {
    makeWorktree();
    const url = `http://localhost:${port}/`;
    const asksA: string[] = [];
    // Session A: first connection asks and is allowed for the session; second does not ask.
    const a = await run(probe(url, url), {
      noLocalServices: true,
      ask: async (r) => {
        asksA.push(r.host);
        return { allow: true, scope: "session" };
      },
    });
    expect((await a.out).stdout.trim().split("\n")).toEqual(["200 hello", "200 hello"]);
    expect(asksA).toEqual(["localhost"]);

    // Session B: allow(["localhost"]) before the command connects -> never asks.
    const asksB: string[] = [];
    const gate = path.join(worktree, "go");
    const waitThenProbe = `
      const fs = require("node:fs");
      const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(t); require("node:child_process").execFileSync(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "inherit" }); } }, 50);`;
    const b = await run(["node", "-e", waitThenProbe, PROBE, url], {
      noLocalServices: true,
      ask: async (r) => {
        asksB.push(r.host);
        return { allow: false, reason: "no" };
      },
    });
    b.session.allow(["localhost"]);
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(gate, "");
    expect((await b.out).stdout.trim()).toBe("200 hello");
    expect(asksB).toEqual([]);

    // Session C: fresh session, nothing carried over from A or B.
    const asksC: string[] = [];
    const c = await run(probe(url), {
      noLocalServices: true,
      ask: async (r) => {
        asksC.push(r.host);
        return { allow: false, reason: "no" };
      },
    });
    expect((await c.out).stdout.trim()).toMatch(/^403 /);
    expect(asksC).toEqual(["localhost"]);
  });

  it("stop() kills the whole process tree and removes the session temp dir", async () => {
    makeWorktree();
    const pidFile = path.join(worktree, "pids");
    const script = `
      const { spawn } = require("node:child_process");
      const g = spawn("sleep", ["300"], { stdio: "ignore" });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.env.TMPDIR + "\\n" + g.pid);
      setInterval(() => {}, 1000);`;
    const { session, out } = await run(["node", "-e", script]);
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    const [tmp] = readFileSync(pidFile, "utf8").split("\n");
    expect(existsSync(tmp as string)).toBe(true);
    const before = execFileSync("pgrep", ["-f", "sleep 300"]).toString();
    expect(before.trim()).not.toBe("");
    await session.stop();
    await out;
    expect(existsSync(path.dirname(tmp as string))).toBe(false);
    let after = "";
    try {
      after = execFileSync("pgrep", ["-f", "^sleep 300$"]).toString();
    } catch {
      after = "";
    }
    expect(after.trim()).toBe("");
  });

  const opencodeHome = (root: string): ProviderHome => ({
    root: path.join(root, "config", "opencode"),
    opencode: {
      data: path.join(root, "data", "opencode"),
      config: path.join(root, "config", "opencode"),
      cache: path.join(root, "cache", "opencode"),
      state: path.join(root, "state", "opencode"),
    },
  });
  it.each([
    {
      runtime: "codex" as const,
      home: (root: string): ProviderHome => ({ root }),
      env: ["CODEX_HOME"],
      writable: ["sessions/x.jsonl", "goals_1.sqlite-wal"],
      protectedFiles: ["config.toml", "hooks.json", "AGENTS.md"],
      protectedDirs: ["rules", "skills"],
      missing: ["AGENTS.override.md", "prompts", "plugins"],
    },
    {
      runtime: "claude" as const,
      // No CLAUDE_CONFIG_DIR: ~/.claude.json sits next to ~/.claude and must stay writable.
      home: (root: string): ProviderHome => ({
        root: path.join(root, ".claude"),
        stateFile: path.join(root, ".claude.json"),
      }),
      env: ["CLAUDE_CONFIG_DIR"],
      writable: [".claude/projects/x.jsonl", ".claude/history.jsonl", ".claude.json"],
      protectedFiles: [".claude/settings.json", ".claude/CLAUDE.md"],
      protectedDirs: [".claude/hooks", ".claude/skills"],
      missing: [".claude/settings.local.json", ".claude/agents", ".claude/output-styles"],
    },
    {
      runtime: "opencode" as const,
      home: opencodeHome,
      env: ["XDG_DATA_HOME", "XDG_CONFIG_HOME"],
      // Measured in Task 3: it exits at start unless state, cache and config are writable.
      writable: [
        "data/opencode/log/x.log",
        "state/opencode/x",
        "cache/opencode/models.json",
        "config/opencode/.gitignore",
      ],
      protectedFiles: ["config/opencode/opencode.json", "config/opencode/AGENTS.md", "data/x"],
      protectedDirs: ["config/opencode/agent"],
      missing: ["config/opencode/opencode.jsonc", "config/opencode/plugin"],
    },
    {
      runtime: "pi" as const,
      home: (root: string): ProviderHome => ({ root }),
      env: ["PI_CODING_AGENT_DIR"],
      writable: ["auth.json", "models-store.json", "kith-sessions/x.jsonl"],
      protectedFiles: ["settings.json", "models.json", "AGENTS.md"],
      protectedDirs: ["extensions", "skills"],
      missing: ["prompts", "themes"],
    },
  ])(
    "$runtime: state in the user's folder is writable, existing settings stay read-only, nothing is created for missing ones",
    async (c) => {
      const wt = makeWorktree();
      const root = path.join(wt, "..", `${path.basename(wt)}-root`);
      try {
        // The user's existing settings (and Claude's state file).
        for (const f of c.protectedFiles) {
          mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
          writeFileSync(path.join(root, f), "mine");
        }
        for (const d of c.protectedDirs) mkdirSync(path.join(root, d), { recursive: true });
        if (c.runtime === "claude") writeFileSync(path.join(root, ".claude.json"), "{}");
        const targets = [
          ...c.writable,
          ...c.protectedFiles,
          ...c.protectedDirs.map((d) => `${d}/x`),
        ].map((f) => path.join(root, f));
        const script = `
        const fs = require("node:fs"); const p = require("node:path");
        for (const f of process.argv.slice(1)) {
          try { fs.mkdirSync(p.dirname(f), { recursive: true }); fs.writeFileSync(f, "y"); console.log("wrote " + f); } catch { console.log("blocked " + f); }
        }
        for (const k of ${JSON.stringify(c.env)}) console.log("env " + k + "=" + process.env[k]);`;
        const { out } = await run(["node", "-e", script, ...targets], {
          runtime: c.runtime,
          providerHome: c.home(root),
        });
        const { stdout } = await out;
        for (const f of c.writable) expect(stdout).toContain(`wrote ${path.join(root, f)}`);
        for (const f of [...c.protectedFiles, ...c.protectedDirs.map((d) => `${d}/x`)]) {
          expect(stdout).toContain(`blocked ${path.join(root, f)}`);
        }
        for (const f of c.protectedFiles)
          expect(readFileSync(path.join(root, f), "utf8")).toBe("mine");
        // The CLI is not pointed at another folder.
        for (const k of c.env) expect(stdout).toContain(`env ${k}=undefined`);
        // No placeholder is left (or made) for a missing setting.
        for (const f of c.missing) expect(existsSync(path.join(root, f))).toBe(false);
        // Nothing was created in the HOME the command saw.
        expect(readdirSync(fakeHome)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("project rules: deny wins over a wildcard allow and an exact allow; allow needs no question", async () => {
    makeWorktree();
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    // *.test hosts resolve nowhere; a denied request is refused before any lookup.
    const { out } = await run(
      probe("http://api.example.test/", "http://ok.example.test/", `http://localhost:${port}/`),
      {
        allowedDomains: ["*.example.test", "localhost"],
        deniedDomains: ["api.example.test", "*.example.test.invalid"],
        ask: async (r) => {
          asks.push(r.host);
          return { allow: false, reason: "no" };
        },
        onDenied: (d) => denials.push(d),
      },
    );
    const codes = (await out).stdout.match(/^\d{3} /gm);
    expect(codes?.[0]).toBe("403 ");
    expect(codes?.[1]).not.toBe("403 "); // allowed by the wildcard: the proxy dials (and fails to resolve)
    expect(codes?.[2]).toBe("200 ");
    expect(asks).toEqual([]);
    expect(denials).toEqual([
      { host: "api.example.test", port: 80, reason: "Blocked by project rule api.example.test" },
    ]);
  });

  it("an exact project allow inside a wildcard project deny is still denied", async () => {
    makeWorktree();
    const denials: SandboxDenial[] = [];
    const { out } = await run(probe(`http://localhost:${port}/`), {
      allowedDomains: ["localhost"],
      deniedDomains: ["*"],
      onDenied: (d) => denials.push(d),
    });
    expect((await out).stdout).toMatch(/^403 /);
    expect(denials.map((d) => d.reason)).toEqual(["Blocked by project rule *"]);
  });

  it("a missing protected path leaves no stray file in the worktree after stop", async () => {
    const wt = makeWorktree();
    rmSync(path.join(wt, ".git", "hooks"), { recursive: true, force: true });
    const before = execFileSync("git", ["status", "--porcelain", "--ignored"], {
      cwd: wt,
    }).toString();
    const { session, out } = await run(["node", "-e", "setInterval(() => {}, 1000)"], {
      readOnlyPaths: [path.join(wt, "secret.env")],
    });
    await new Promise((r) => setTimeout(r, 300));
    await session.stop();
    await out;
    expect(existsSync(path.join(wt, "secret.env"))).toBe(false);
    expect(
      execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: wt }).toString(),
    ).toBe(before);
    // .git/hooks is created by Kith as an empty folder (neutral), never left as a placeholder file.
    expect(statSync(path.join(wt, ".git", "hooks")).isDirectory()).toBe(true);
  });

  it("blocks project-denied hosts in the host without asking, and reports them", async () => {
    makeWorktree();
    const asks: string[] = [];
    const denials: SandboxDenial[] = [];
    const { out } = await run(probe(`http://LocalHost:${port}/`, "http://a.b.test/"), {
      deniedDomains: ["localhost", "*.test"],
      ask: async (r) => {
        asks.push(r.host);
        return { allow: true };
      },
      onDenied: (d) => denials.push(d),
    });
    expect((await out).stdout.match(/^\d{3} /gm)).toEqual(["403 ", "403 "]);
    expect(asks).toEqual([]);
    expect(denials.map((d) => d.reason)).toEqual([
      "Blocked by project rule localhost",
      "Blocked by project rule *.test",
    ]);
  });

  it("session allows match case-insensitively and by pattern", async () => {
    makeWorktree();
    const asks: string[] = [];
    const gate = path.join(worktree, "go");
    const waitThenProbe = `
      const fs = require("node:fs");
      const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(t); require("node:child_process").execFileSync(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "inherit" }); } }, 50);`;
    const { session, out } = await run(
      ["node", "-e", waitThenProbe, PROBE, `http://LOCALHOST:${port}/`],
      {
        ask: async (r) => {
          asks.push(r.host);
          return { allow: false, reason: "no" };
        },
      },
    );
    session.allow(["Localhost"]);
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(gate, "");
    expect((await out).stdout.trim()).toBe("200 hello");
    expect(asks).toEqual([]);
  });

  it("answers pending asks with deny when stopped", async () => {
    makeWorktree();
    let asked!: () => void;
    const askedP = new Promise<void>((r) => {
      asked = r;
    });
    const { session, out } = await run(probe(`http://localhost:${port}/`), {
      noLocalServices: true,
      ask: () => {
        asked();
        return new Promise(() => {}); // never answered
      },
    });
    await askedP;
    await session.stop();
    await out;
    expect(session.child.exitCode !== null || session.child.signalCode !== null).toBe(true);
  });

  it("stop() right after start leaves nothing behind", async () => {
    makeWorktree();
    const { session, out } = await run(["sleep", "300"]);
    await session.stop();
    await out;
    expect(session.child.signalCode ?? session.child.exitCode).not.toBeNull();
  });

  it("propagates the CLI's exit code", async () => {
    makeWorktree();
    const { out } = await run(["node", "-e", "process.exit(7)"]);
    expect((await out).code).toBe(7);
  });

  it("refuses to start when the sandbox is unavailable", async () => {
    makeWorktree();
    vi.spyOn(SandboxManager, "checkDependencies").mockReturnValue({
      errors: ["bubblewrap (bwrap) not installed"],
      warnings: [],
    });
    expect(await sandboxAvailable()).toEqual({
      ok: false,
      reason: expect.stringContaining("bubblewrap"),
    });
    await expect(run(["true"])).rejects.toMatchObject({ code: "SANDBOX_UNAVAILABLE" });
  });
});

describe("host rules", () => {
  it("uses srt's matcher: exact (case-insensitive), *.suffix for strict subdomains, optional port", () => {
    expect(hostMatches("Example.COM", 443, ["example.com"])).toBe(true);
    expect(hostMatches("a.example.com", 443, ["*.example.com"])).toBe(true);
    expect(hostMatches("example.com", 443, ["*.example.com"])).toBe(false);
    expect(hostMatches("example.com", 80, ["example.com:443"])).toBe(false);
    expect(hostMatches("example.com", 443, ["example.com:443"])).toBe(true);
    expect(hostMatches("other.com", 443, ["example.com"])).toBe(false);
  });
});

describe("stale sandbox folders", () => {
  it("removes folders whose Kith server is gone and keeps live ones", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "kith-sweep-"));
    try {
      const dead = path.join(root, "kith-sbx-999999999-abc");
      const live = path.join(root, `kith-sbx-${process.pid}-abc`);
      const other = path.join(root, "kith-sbx-spike");
      for (const d of [dead, live, other]) mkdirSync(d);
      sweepStaleSandboxDirs(root);
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(live)).toBe(true);
      expect(existsSync(other)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("provider access", () => {
  it("computes every path in the user's own folders and never moves the CLI elsewhere", () => {
    const root = "/home/u/.x";
    const codex = providerAccess("codex", { root });
    expect(codex.allowedDomains).toEqual(["chatgpt.com", "api.openai.com", "*.oaiusercontent.com"]);
    expect(codex.writablePaths).toEqual([root]);
    expect(codex.env).toEqual({});

    const claude = providerAccess("claude", { root, stateFile: "/home/u/.claude.json" });
    expect(claude.allowedDomains).toEqual(["api.anthropic.com"]);
    expect(claude.deniedDomains).toEqual(
      expect.arrayContaining(["downloads.claude.ai", "http-intake.logs.us5.datadoghq.com"]),
    );
    expect(claude.writablePaths).toEqual([root, "/home/u/.claude.json"]);
    expect(claude.env).toEqual({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });

    const dirs = {
      data: "/home/u/.local/share/opencode",
      config: "/home/u/.config/opencode",
      cache: "/home/u/.cache/opencode",
      state: "/home/u/.local/state/opencode",
    };
    const opencode = providerAccess("opencode", { root: dirs.config, opencode: dirs });
    expect(opencode.allowedDomains).toEqual(["opencode.ai", "models.opencode.ai", "models.dev"]);
    expect(opencode.writablePaths).toEqual([dirs.data, dirs.state, dirs.cache, dirs.config]);
    expect(opencode.readOnlyPaths).toContain(path.join(dirs.config, "opencode.json"));
    expect(opencode.env).toEqual({});

    const pi = providerAccess("pi", { root });
    expect(pi.allowedDomains).toEqual(["opencode.ai"]);
    // Everything pi loads from its folder by itself stays read-only, MCP servers (commands it
    // starts) and system prompts included (Kith_Harness-25q).
    for (const name of [
      "settings.json",
      "mcp.json",
      "models.json",
      "keybindings.json",
      "AGENTS.md",
      "AGENTS.override.md",
      "CLAUDE.md",
      "SYSTEM.md",
      "APPEND_SYSTEM.md",
      "extensions",
      "skills",
      "prompts",
      "themes",
    ])
      expect(pi.readOnlyPaths).toContain(path.join(root, name));
    // Model servers you defined in pi's models.json (comments allowed) are pi's own: allowed.
    const piRoot = mkdtempSync(path.join(os.tmpdir(), "kith-pi-root-"));
    writeFileSync(
      path.join(piRoot, "models.json"),
      '{\n  "providers": {\n    // "old": { "baseUrl": "http://old.local:1/v1" },\n    "intuition": { "baseUrl": "http://intuition.local:1234/v1", "models": [] },\n    "bad": { "baseUrl": "not a url" },\n  }\n}\n',
    );
    expect(providerAccess("pi", { root: piRoot }).allowedDomains).toEqual([
      "opencode.ai",
      "intuition.local",
    ]);
    writeFileSync(path.join(piRoot, "models.json"), "{ broken");
    expect(providerAccess("pi", { root: piRoot }).allowedDomains).toEqual(["opencode.ai"]);
    rmSync(piRoot, { recursive: true, force: true });
    // OpenCode: the providers you defined in opencode.json(c) (options.baseURL) are its own.
    const ocConfig = mkdtempSync(path.join(os.tmpdir(), "kith-oc-config-"));
    writeFileSync(
      path.join(ocConfig, "opencode.json"),
      '{\n  "provider": {\n    // "old": { "options": { "baseURL": "http://old.local:1/v1" } },\n    "intuition": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "http://intuition.local:1234/v1" } },\n    "plain": {},\n  },\n}\n',
    );
    writeFileSync(
      path.join(ocConfig, "opencode.jsonc"),
      '{ "provider": { "box": { "options": { "baseURL": "https://gpu.example.net/v1" } } } }',
    );
    const oc = providerAccess("opencode", {
      root: ocConfig,
      opencode: { data: ocConfig, config: ocConfig, cache: ocConfig, state: ocConfig },
    });
    expect(oc.allowedDomains).toEqual([
      "opencode.ai",
      "models.opencode.ai",
      "models.dev",
      "intuition.local",
      "gpu.example.net",
    ]);
    rmSync(ocConfig, { recursive: true, force: true });
    expect(pi.writablePaths).toEqual([root]);
    expect(pi.env).toEqual({});
    expect(pi.readOnlyPaths.map((entry) => path.relative(root, entry))).toEqual(
      expect.arrayContaining(["settings.json", "models.json", "extensions"]),
    );

    for (const access of [codex, pi]) {
      for (const p of [...access.writablePaths, ...access.readOnlyPaths]) {
        expect(p.startsWith(`${root}/`) || p === root).toBe(true);
      }
    }
  });

  it("gives a pi page OpenCode's service only for an OpenCode model, and its own server otherwise", () => {
    const piRoot = mkdtempSync(path.join(os.tmpdir(), "kith-pi-page-root-"));
    try {
      // The page home's models.json: Kith's cut-down copy holds only the page provider's entry.
      writeFileSync(
        path.join(piRoot, "models.json"),
        JSON.stringify({ providers: { intuition: { baseUrl: "http://intuition.local:1234/v1" } } }),
      );
      const domains = (pageProvider: string | null) =>
        providerAccess("pi", { root: piRoot, pageProvider }).allowedDomains;
      expect(domains("opencode")).toEqual(["opencode.ai", "intuition.local"]);
      expect(domains("opencode-go")).toEqual(["opencode.ai", "intuition.local"]);
      expect(domains("intuition")).toEqual(["intuition.local"]);
      expect(domains("openrouter")).toEqual(["intuition.local"]);
      expect(domains(null)).toEqual(["intuition.local"]);
      // A task (no page provider) keeps what tasks allow.
      expect(providerAccess("pi", { root: piRoot }).allowedDomains).toEqual([
        "opencode.ai",
        "intuition.local",
      ]);
    } finally {
      rmSync(piRoot, { recursive: true, force: true });
    }
  });
});

describe.runIf(realSandbox)("what a sandboxed session can read in your home", () => {
  const realHome = process.env.HOME;
  let home = "";
  afterEach(() => {
    process.env.HOME = realHome;
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
  });

  /** A fresh home with a project, private files, toolchain files and every agent's login. */
  function setupHome() {
    home = mkdtempSync(path.join(os.tmpdir(), "kith-home-"));
    process.env.HOME = home;
    const file = (relative: string, text = "x") => {
      const full = path.join(home, relative);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
      return full;
    };
    const project = path.join(home, "Projects", "app");
    mkdirSync(project, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: project });
    file("Projects/app/README.md", "inside");
    file(
      "Projects/app/test_ok.py",
      "import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): self.assertTrue(True)\n",
    );
    return {
      project,
      file,
      documents: file("Documents/notes.txt"),
      otherProject: file("Projects/other/secret.txt"),
      cache: file(".cache/uv/data.txt"),
      hidden: [
        file(".cache/huggingface/token"),
        file(".local/share/kith-crew.bak/kith-crew.sqlite"),
        file(".local/share/kwalletd/kdewallet.kwl"),
        file(".local/share/klipper/history2.lst"),
        file(".pki/nssdb/cert9.db"),
        file(".config/gh/hosts.yml"),
      ],
      tool: file(".local/bin/hello-tool", "#!/bin/sh\necho tool-ran\n"),
      gitconfig: file(".gitconfig", "[user]\n  name = t\n"),
      fishHistory: file(".local/share/fish/fish_history"),
      logins: {
        codex: file(".codex/auth.json"),
        claude: file(".claude/.credentials.json"),
        opencode: file(".local/share/opencode/auth.json"),
        pi: file(".pi/agent/auth.json"),
      },
    };
  }

  const roots = (home: string): Record<string, ProviderHome> => ({
    codex: { root: path.join(home, ".codex") },
    claude: { root: path.join(home, ".claude"), stateFile: path.join(home, ".claude.json") },
    opencode: {
      root: path.join(home, ".config/opencode"),
      opencode: {
        config: path.join(home, ".config/opencode"),
        data: path.join(home, ".local/share/opencode"),
        cache: path.join(home, ".cache/opencode"),
        state: path.join(home, ".local/state/opencode"),
      },
    },
    pi: { root: path.join(home, ".pi/agent") },
  });

  const READER = `
    const fs = require("node:fs");
    setTimeout(() => {
      for (const f of process.argv.slice(1)) {
        try { fs.readFileSync(f); console.log("read " + f); } catch { console.log("hidden " + f); }
      }
    }, 400);`;

  async function runIn(
    runtime: "codex" | "claude" | "opencode" | "pi",
    project: string,
    argv: string[],
    readablePaths: string[] = [],
    projectOnlyReads = false,
  ) {
    const session = await startSandboxed({
      runtime,
      worktree: project,
      argv,
      cwd: project,
      env: { PATH: `${path.join(home, ".local/bin")}:${process.env.PATH}`, HOME: home },
      providerHome: roots(home)[runtime]!,
      allowedDomains: [],
      deniedDomains: [],
      readablePaths,
      projectOnlyReads,
      ask: async () => ({ allow: false, reason: "not expected" }),
    });
    sessions.push(session);
    let stdout = "";
    session.stdout.on("data", (d) => (stdout += d));
    const code = await new Promise<number | null>((resolve) => session.child.once("exit", resolve));
    return { stdout, code, session };
  }

  for (const runtime of ["codex", "claude", "opencode", "pi"] as const)
    it(`${runtime}: by default everything but credential stores, other agents' logins and histories`, async () => {
      const h = setupHome();
      const others = Object.entries(h.logins).filter(([name]) => name !== runtime);
      const { stdout } = await runIn(runtime, h.project, [
        "node",
        "-e",
        READER,
        path.join(h.project, "README.md"),
        h.cache,
        h.gitconfig,
        h.logins[runtime],
        h.documents,
        h.otherProject,
        h.fishHistory,
        ...others.map(([, file]) => file),
        ...h.hidden,
      ]);
      for (const file of [
        path.join(h.project, "README.md"),
        h.cache,
        h.gitconfig,
        h.logins[runtime],
        h.documents,
        h.otherProject,
      ])
        expect(stdout, file).toContain(`read ${file}`);
      const credentials = h.hidden.filter(
        (file) => !file.includes("kith-crew.bak") && !file.includes("klipper"),
      );
      for (const file of [...credentials, h.fishHistory, ...others.map(([, file]) => file)])
        expect(stdout, file).toContain(`hidden ${file}`);
    });

  for (const runtime of ["codex", "claude", "opencode", "pi"] as const)
    it(`${runtime}: with reads kept to the project, the project, toolchains, Git settings and its own login only`, async () => {
      const h = setupHome();
      const others = Object.entries(h.logins).filter(([name]) => name !== runtime);
      const startedPromise = runIn(
        runtime,
        h.project,
        [
          "node",
          "-e",
          READER,
          path.join(h.project, "README.md"),
          h.cache,
          h.gitconfig,
          h.logins[runtime],
          h.documents,
          h.otherProject,
          h.fishHistory,
          path.join(home, ".newcreds", "key"),
          ...others.map(([, file]) => file),
          ...h.hidden,
        ],
        [],
        true,
      );
      // A credentials folder made after the session started stays hidden too.
      h.file(".newcreds/key");
      const { stdout } = await startedPromise;
      for (const file of [path.join(h.project, "README.md"), h.cache, h.logins[runtime]])
        expect(stdout, file).toContain(`read ${file}`);
      for (const file of [
        // Git's settings are hidden too: Kith passes your Git name and email instead.
        h.gitconfig,
        ...h.hidden,
        h.documents,
        h.otherProject,
        h.fishHistory,
        path.join(home, ".newcreds", "key"),
        ...others.map(([, file]) => file),
      ])
        expect(stdout, file).toContain(`hidden ${file}`);
    });

  it("keeps Kith's tokens and your runtime folder out of the sandbox", async () => {
    const h = setupHome();
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "kith-xdg-runtime-"));
    writeFileSync(path.join(runtimeDir, "keyring-socket"), "x");
    const saved = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = runtimeDir;
    try {
      const probe = `${READER};console.log("env " + ["GITHUB_TOKEN","AWS_SECRET_ACCESS_KEY","HF_TOKEN"].map((k) => k + "=" + (process.env[k] ?? "-")).join(" "))`;
      const session = await startSandboxed({
        runtime: "codex",
        worktree: h.project,
        argv: ["node", "-e", probe, path.join(runtimeDir, "keyring-socket")],
        cwd: h.project,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          GITHUB_TOKEN: "t",
          AWS_SECRET_ACCESS_KEY: "t",
          HF_TOKEN: "t",
        },
        providerHome: roots(home).codex!,
        allowedDomains: [],
        deniedDomains: [],
        ask: async () => ({ allow: false, reason: "not expected" }),
      });
      sessions.push(session);
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      await new Promise((resolve) => session.child.once("exit", resolve));
      expect(stdout).toContain("env GITHUB_TOKEN=- AWS_SECRET_ACCESS_KEY=- HF_TOKEN=-");
      expect(stdout).toContain(`hidden ${path.join(runtimeDir, "keyring-socket")}`);
    } finally {
      if (saved === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = saved;
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("code still runs: python unittest, node and a tool from ~/.local/bin", async () => {
    const h = setupHome();
    const unit = await runIn("codex", h.project, ["python3", "-m", "unittest", "-q"]);
    expect(unit.code).toBe(0);
    const node = await runIn("codex", h.project, ["node", "-e", "console.log('node-ran')"]);
    expect(node.stdout).toContain("node-ran");
    chmodSync(h.tool, 0o755);
    const tool = await runIn("codex", h.project, ["sh", "-c", "hello-tool"]);
    expect(tool.stdout).toContain("tool-ran");
    const uv = await runIn("codex", h.project, ["uv", "--version"]);
    expect(uv.code).toBe(0);
  });

  it("a read-only session in a project inside your home starts, reads and cannot write", async () => {
    const h = setupHome();
    const session = await startSandboxed({
      runtime: "codex",
      worktree: h.project,
      argv: ["sh", "-c", "cat README.md && (touch x 2>/dev/null && echo WROTE || echo blocked)"],
      cwd: h.project,
      env: { PATH: process.env.PATH, HOME: home },
      providerHome: roots(home).codex!,
      allowedDomains: [],
      deniedDomains: [],
      readOnly: true,
      ask: async () => ({ allow: false, reason: "not expected" }),
    });
    sessions.push(session);
    let stdout = "";
    session.stdout.on("data", (d) => (stdout += d));
    const code = await new Promise<number | null>((resolve) => session.child.once("exit", resolve));
    expect(code).toBe(0);
    expect(stdout).toContain("inside");
    expect(stdout).toContain("blocked");
  });

  it("with reads kept to the project, a folder you allowed becomes readable in the next session", async () => {
    const h = setupHome();
    const before = await runIn("claude", h.project, ["node", "-e", READER, h.documents], [], true);
    expect(before.stdout).toContain(`hidden ${h.documents}`);
    const after = await runIn(
      "claude",
      h.project,
      ["node", "-e", READER, h.documents],
      [path.dirname(h.documents)],
      true,
    );
    expect(after.stdout).toContain(`read ${h.documents}`);
  });
});

// Sandbox host: one child process per agent session (SandboxManager is a per-process singleton and
// its ask callback only sees host and port). Started by sandbox-manager.ts with `fork`; the wrapped
// CLI gets fds 4/5/6 as its stdin/stdout/stderr, never this process's own stdio: Node makes its own
// stdout non-blocking as soon as anything reads process.stdout (srt's proxy does, via
// Readable.pipe), and a CLI sharing that socket then fails with EAGAIN on a burst (Codex stops
// writing for good). Everything else goes over the IPC channel.
//
// Runs under Node's own type stripping: local files are loaded by URL, types only by import type.
import { type ChildProcess, spawn } from "node:child_process";
import dns from "node:dns";
import { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

// Kith's own files by path: ".ts" from source, ".js" compiled (util/own-file.ts, which this
// process cannot import: it runs its .ts files directly).
const OWN = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { addDevices } = (await import(
  new URL(`./devices${OWN}`, import.meta.url).href
)) as typeof import("./devices.js");
const { bridgeLoopbackIpv6 } = (await import(
  new URL(`./loopback-bridge${OWN}`, import.meta.url).href
)) as typeof import("./loopback-bridge.js");
const { shellQuote } = (await import(
  new URL(`./shell-quote${OWN}`, import.meta.url).href
)) as typeof import("./shell-quote.js");
const { localAddressOf } = (await import(
  new URL(`./proxy-lookup${OWN}`, import.meta.url).href
)) as typeof import("./proxy-lookup.js");
const { matchingRule, SessionSites } = (await import(
  new URL(`./host-rules${OWN}`, import.meta.url).href
)) as typeof import("./host-rules.js");
const { canonicalHost, DOCKER_API_PORTS, isKithServer, isLocalService, KITH_SERVER_REFUSAL } =
  (await import(
    new URL(`../../../../packages/contracts/src/hosts${OWN}`, import.meta.url).href
  )) as typeof import("../../../../packages/contracts/src/hosts.js");

/** This machine's own addresses: a Kith server bound to one is reachable there too. */
const localAddresses = () =>
  Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .map((entry) => canonicalHost(entry.address));
const isLocalAddress = (address: string) =>
  isLocalService(canonicalHost(address)) || localAddresses().includes(canonicalHost(address));

export type ParentMessage =
  | {
      type: "start";
      argv: string[];
      cwd: string;
      env: Record<string, string>;
      /** Device files the task was granted (GPU), bound in at the same path. */
      devices: string[];
      /** The CLI's temp folder (writable). */
      tmpDir: string;
      /** srt's own sockets and files (not writable from inside). */
      srtTmpDir: string;
      /** Project deny rules, refused here so every refusal is reported. */
      projectDenied: string[];
      /** Project allow rules and task grants: allowed without a question. */
      projectAllowed: string[];
      /** Kith servers' ports: refused on every local address, never asked. */
      kithPorts: number[];
      /** "No local services": local addresses ask like the internet instead of being reachable. */
      noLocalServices?: boolean;
      config: SandboxRuntimeConfig;
    }
  | { type: "answer"; id: string; allow: boolean; reason?: string; scope?: "once" | "session" }
  | { type: "allow"; hosts: string[] }
  | { type: "stop" };

export type HostMessage =
  | { type: "started"; pid: number }
  | { type: "start-failed"; message: string }
  | { type: "ask"; id: string; host: string; port: number | null }
  | { type: "denied"; host: string; port: number | null; reason: string }
  /**
   * The sandbox dialed a site for an allowed connection (`allowed`: the connection is going out,
   * its client still there), or refused one by an earlier answer of this session (no question).
   */
  | { type: "reached"; host: string; port: number | null; allowed: boolean }
  | { type: "exit"; code: number | null; signal: NodeJS.Signals | null };

type Answer = Extract<ParentMessage, { type: "answer" }>;

const send = (message: HostMessage) => {
  if (process.connected) process.send?.(message);
};

// srt resolves a site's name only when it dials it: after the connection was allowed and only
// while its client is still there (a request that gave up while Kith asked is never dialed). The
// parent hears of each, so it can tell whether a page's answer reached the agent. Node's ESM view
// of node:dns follows the change (syncBuiltinESMExports).
const realLookup = dns.lookup;
(dns as { lookup: unknown }).lookup = function lookup(hostname: unknown, ...rest: unknown[]) {
  if (typeof hostname === "string")
    send({ type: "reached", host: canonicalHost(hostname), port: null, allowed: true });
  return (realLookup as (...args: unknown[]) => unknown).call(dns, hostname, ...rest);
};
syncBuiltinESMExports();
/** The user's answers about sites in this session. */
const sessionSites = new SessionSites();
let projectDenied: string[] = [];
let projectAllowed: string[] = [];
let kithPorts: number[] = [];
let noLocalServices = false;
const pending = new Map<string, (answer: Answer) => void>();
let nextId = 0;
let cli: ChildProcess | undefined;
let baseDir: string | undefined;
let stopping = false;

/** The fds the parent gives this host for the CLI's stdin, stdout and stderr. */
const CLI_STDIN = 4;
const CLI_STDOUT = 5;
const CLI_STDERR = 6;

function deny(host: string, port: number | null, reason: string) {
  send({ type: "denied", host, port, reason });
  return SandboxManager.askCallbackDenyReason ? { allow: false as const, reason } : false;
}

async function ask({ host: rawHost, port: rawPort }: { host: string; port?: number }) {
  // srt hands over the host as spelled (127.1, 0x7f000001, localhost., [::ffff:127.0.0.1]) and
  // dials what it resolves to: every check, question, grant and rule uses the canonical form.
  const named = canonicalHost(rawHost);
  // Behind a proxy the proxy resolves and dials the name: the address it points at on this
  // machine or the local network decides, as if the agent had named it.
  const pointed = await localAddressOf(named, process.env, isLocalAddress);
  const host = pointed ? canonicalHost(pointed) : named;
  const port = rawPort ?? null;
  // Kith's API has no login: no rule, grant or answer may open it to an agent.
  if (isKithServer(host, port, kithPorts, localAddresses()))
    return deny(host, port, KITH_SERVER_REFUSAL);
  const rule = matchingRule(host, port, projectDenied);
  if (rule !== undefined) return deny(host, port, `Blocked by project rule ${rule}`);
  // Local services (a database, a model server) are reachable, as with Claude Code; Docker's
  // network API is control of the machine and never is.
  if (isLocalService(host) || localAddresses().includes(host)) {
    if (port !== null && DOCKER_API_PORTS.includes(port))
      return deny(host, port, "Docker's API can't be reached from an agent.");
    if (!noLocalServices) return true;
  }
  if (matchingRule(host, port, projectAllowed) !== undefined) return true;
  const known = sessionSites.known(host, port);
  if (known === "deny") {
    send({ type: "reached", host, port, allowed: false });
    return deny(host, port, `The user denied ${host} this time.`);
  }
  if (known === "allow") return true;
  if (stopping) return deny(host, port, "The agent session is stopping");
  const id = String(++nextId);
  const answer = await new Promise<Answer>((resolve) => {
    pending.set(id, resolve);
    send({ type: "ask", id, host, port });
  });
  // Deny refuses this request; the session does not ask about the same site again.
  sessionSites.remember(host, answer);
  if (answer.allow) return true;
  return deny(host, port, answer.reason ?? `The user denied ${host}`);
}

/** Pending questions can no longer be answered: refuse them (not reported as user denials). */
function refusePending(reason: string) {
  for (const [id, resolve] of pending) resolve({ type: "answer", id, allow: false, reason });
  pending.clear();
}

async function start(message: Extract<ParentMessage, { type: "start" }>) {
  baseDir = path.dirname(message.tmpDir);
  projectDenied = message.projectDenied.map((p) => p.toLowerCase());
  projectAllowed = message.projectAllowed.map((p) => p.toLowerCase());
  kithPorts = message.kithPorts;
  noLocalServices = message.noLocalServices === true;
  // srt puts its sockets under os.tmpdir() and hands the command TMPDIR=$CLAUDE_CODE_TMPDIR.
  process.env.TMPDIR = message.srtTmpDir;
  process.env.CLAUDE_CODE_TMPDIR = message.tmpDir;
  await SandboxManager.initialize(message.config, ask);
  // macOS: programs that try localhost as ::1 first reach the proxy too (see loopback-bridge).
  bridgeLoopbackIpv6([SandboxManager.getProxyPort(), SandboxManager.getSocksProxyPort()]);
  const command = addDevices(
    await SandboxManager.wrapWithSandbox(message.argv.map(shellQuote).join(" ")),
    message.devices,
  );
  if (stopping) return finish({ type: "exit", code: null, signal: "SIGTERM" });
  const child = spawn(command, {
    shell: true,
    cwd: message.cwd,
    env: {
      ...message.env,
      // The session's private temp folder, under every name tools look for (zsh's heredoc and
      // here-string files are named TMPPREFIX + a suffix; its default /tmp/zsh is read-only here).
      TMPDIR: message.tmpDir,
      TMP: message.tmpDir,
      TEMP: message.tmpDir,
      TMPPREFIX: `${message.tmpDir}/zsh`,
      CLAUDE_CODE_TMPDIR: message.tmpDir,
    },
    // The CLI's own channels (see the top of this file).
    stdio: [CLI_STDIN, CLI_STDOUT, CLI_STDERR],
    // Own process group, so stop() can end the CLI and everything it started.
    detached: true,
  });
  cli = child;
  child.once("error", (error) => finish({ type: "start-failed", message: error.message }));
  child.once("spawn", () => {
    send({ type: "started", pid: child.pid as number });
    if (stopping) stopCli();
  });
  child.once("exit", (code, signal) => finish({ type: "exit", code, signal }));
}

function killTree(signal: NodeJS.Signals) {
  if (!cli?.pid) return;
  try {
    process.kill(-cli.pid, signal);
  } catch {
    // already gone
  }
}

function stopCli() {
  killTree("SIGTERM");
  setTimeout(() => killTree("SIGKILL"), 2000).unref();
}

let finished = false;
async function finish(message: HostMessage) {
  if (finished) return;
  finished = true;
  refusePending("The agent session ended");
  killTree("SIGKILL");
  await SandboxManager.reset().catch(() => undefined);
  if (baseDir) rmSync(baseDir, { recursive: true, force: true });
  // Mirror the CLI's exit: same code, or the same signal.
  const exit = () => {
    if (message.type === "exit" && message.signal) process.kill(process.pid, message.signal);
    process.exit(message.type === "exit" ? (message.code ?? 1) : 1);
  };
  if (!process.connected) return exit();
  process.send?.(message, undefined, {}, exit);
}

function stop() {
  if (stopping) return;
  stopping = true;
  refusePending("The agent session is stopping");
  if (cli) stopCli();
  // Before start (or while initializing): start() sees `stopping` and finishes.
  else if (!startRequested) void finish({ type: "exit", code: null, signal: "SIGTERM" });
}

let startRequested = false;
process.on("message", (message: ParentMessage) => {
  switch (message.type) {
    case "start":
      if (startRequested || stopping) return;
      startRequested = true;
      start(message).catch((error: unknown) =>
        finish({
          type: "start-failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    case "answer":
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    case "allow":
      for (const host of message.hosts) sessionSites.allow(canonicalHost(host));
      return;
    case "stop":
      stop();
      return;
  }
});
// Parent gone: take the CLI down with us.
process.on("disconnect", () => {
  if (!finished) stop();
});

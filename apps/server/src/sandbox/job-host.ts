// Job host: runs one long job (a training run, a big build) in a worker's sandbox, on its own,
// so the job outlives the worker's turn and a Kith restart. Started detached by jobs.ts with the
// job's folder; everything it needs is in <folder>/job.json, everything it reports goes to files:
// <folder>/output.log (the job's stdout and stderr, also when it sends them into a file, plus
// Kith's own [kith] lines) and
// <folder>/status.json (running, then exited). It uses the task's network permissions as Kith
// keeps them in <folder>/network.json; a site nothing decides yet goes to <folder>/asks.json, and
// Kith asks the user (the answer comes back through network.json, also after Kith was down).
//
// Runs under Node's own type stripping: local files are loaded by URL, types only by import type.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
const { followOutput } = (await import(
  new URL(`./follow-output${OWN}`, import.meta.url).href
)) as typeof import("./follow-output.js");
const { shellQuote } = (await import(
  new URL(`./shell-quote${OWN}`, import.meta.url).href
)) as typeof import("./shell-quote.js");
const { localAddressOf } = (await import(
  new URL(`./proxy-lookup${OWN}`, import.meta.url).href
)) as typeof import("./proxy-lookup.js");
const { jobSiteDecision } = (await import(
  new URL(`./host-rules${OWN}`, import.meta.url).href
)) as typeof import("./host-rules.js");
type JobNetwork = import("./host-rules.js").JobNetwork;
const {
  canonicalHost,
  DOCKER_API_PORTS,
  isKithServer,
  isLocalService,
  KITH_SERVER_REFUSAL,
  siteLabel,
} = (await import(
  new URL(`../../../../packages/contracts/src/hosts${OWN}`, import.meta.url).href
)) as typeof import("../../../../packages/contracts/src/hosts.js");

/** What jobs.ts writes for the host (job.json). */
export interface JobSpec {
  /** The shell command, run with bash -lc in the sandbox. */
  command: string;
  cwd: string;
  env: Record<string, string>;
  devices: string[];
  /** The job's temp folder (writable inside) and srt's own folder (short path: sockets). */
  tmpDir: string;
  srtTmpDir: string;
  /** The sandbox's rules; null at Full access (no sandbox, as for the agents). */
  config: SandboxRuntimeConfig | null;
  /** The task allowed the whole internet. */
  internet: boolean;
  /** Sites the task or project allowed, and the project's deny rules. */
  projectAllowed: string[];
  projectDenied: string[];
  kithPorts: number[];
  noLocalServices?: boolean;
}

/** A site the job needs and may not reach yet (asks.json): Kith asks the user. */
export interface JobAsk {
  id: string;
  host: string;
  port: number | null;
  /** A service on this computer or the local network. */
  local: boolean;
  /** How answers name it: host, or host:port for a local service. */
  site: string;
  at: string;
}

/** What the host reports (status.json). */
export interface JobStatus {
  state: "starting" | "running" | "exited";
  hostPid: number;
  /** The job's process group (its first process). */
  pid?: number;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
}

const folder = process.argv[2];
if (!folder) process.exit(2);
const spec = JSON.parse(readFileSync(path.join(folder, "job.json"), "utf8")) as JobSpec;
const logFile = path.join(folder, "output.log");
const statusFile = path.join(folder, "status.json");
let status: JobStatus = {
  state: "starting",
  hostPid: process.pid,
  startedAt: new Date().toISOString(),
};
const save = () => writeFileSync(statusFile, JSON.stringify(status));
const note = (line: string) => appendFileSync(logFile, `[kith] ${line}\n`);
save();

const localAddresses = () =>
  Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .map((entry) => canonicalHost(entry.address));
const isLocalAddress = (address: string) =>
  isLocalService(canonicalHost(address)) || localAddresses().includes(canonicalHost(address));
// The permissions the job started with, then whatever network.json says now.
const networkFile = path.join(folder, "network.json");
let network: JobNetwork = {
  internet: spec.internet,
  allowed: spec.projectAllowed,
  denied: spec.projectDenied,
  noLocalServices: spec.noLocalServices === true,
};
let networkRead = 0;
function currentNetwork(): JobNetwork {
  try {
    const changed = statSync(networkFile).mtimeMs;
    if (changed !== networkRead) {
      network = JSON.parse(readFileSync(networkFile, "utf8")) as JobNetwork;
      networkRead = changed;
    }
  } catch {
    // no file, or half written: the last known permissions stand
  }
  return network;
}

function refuse(host: string, reason: string) {
  note(`blocked ${host}: ${reason}`);
  return SandboxManager.askCallbackDenyReason ? { allow: false as const, reason } : false;
}

// A site nothing decides yet: the request is written to asks.json (Kith asks the user in "Needs
// you") and the connection is held while the answer may still come; the answer arrives through
// network.json. Programs that give up sooner get through on a later attempt.
const asksFile = path.join(folder, "asks.json");
const HOLD_MS = Number(process.env.KITH_JOB_ASK_HOLD_MS) || 120_000;
const asks: JobAsk[] = [];
const holding = new Map<string, Promise<true | ReturnType<typeof refuse>>>();
function recordAsk(host: string, port: number | null, local: boolean, site: string) {
  if (asks.some((ask) => ask.site === site)) return;
  asks.push({
    id: `ask-${asks.length + 1}`,
    host,
    port,
    local,
    site,
    at: new Date().toISOString(),
  });
  writeFileSync(`${asksFile}.new`, JSON.stringify(asks), { mode: 0o600 });
  renameSync(`${asksFile}.new`, asksFile);
  note(`waiting for your permission to reach ${site} (asked in Kith)`);
}

/** The task's network decisions as they are now; a site nothing decides is asked of the user. */
async function ask({ host: rawHost, port: rawPort }: { host: string; port?: number }) {
  const named = canonicalHost(rawHost);
  // Behind a proxy the proxy resolves and dials the name: the address it points at on this
  // machine or the local network decides, as if the job had named it.
  const pointed = await localAddressOf(named, process.env, isLocalAddress);
  const host = pointed ? canonicalHost(pointed) : named;
  const port = rawPort ?? null;
  if (isKithServer(host, port, spec.kithPorts, localAddresses()))
    return refuse(host, KITH_SERVER_REFUSAL);
  const local = isLocalService(host) || localAddresses().includes(host);
  if (local && port !== null && DOCKER_API_PORTS.includes(port))
    return refuse(host, "Docker's API can't be reached from an agent.");
  const site = local ? siteLabel(host, port) : host;
  const decide = () => jobSiteDecision(currentNetwork(), { host, port, local, site });
  const first = decide();
  if (first === "allow") return true;
  if (first !== "ask") return refuse(host, first.refuse);
  const waiting = holding.get(site);
  if (waiting) return waiting;
  recordAsk(host, port, local, site);
  const held = (async () => {
    for (let waited = 0; waited < HOLD_MS; waited += 500) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const now = decide();
      if (now === "allow") return true as const;
      if (now !== "ask") return refuse(host, now.refuse);
    }
    return refuse(
      host,
      "no answer yet; the question waits for the user in Kith, and a later attempt gets through once it is allowed",
    );
  })();
  holding.set(site, held);
  void held.finally(() => holding.delete(site));
  return held;
}

let child: ReturnType<typeof spawn> | undefined;
let ended = false;
// Output the job sends into a file instead of printing it is copied into its log (follow-output).
const follower = followOutput({
  rootPid: () => child?.pid,
  logFile,
  startedAt: Date.now(),
  note,
});
const following = setInterval(() => follower.look(), 1000);
function killGroup(signal: NodeJS.Signals) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}
async function finish(exitCode: number | null, signal: string | null, error?: string) {
  if (ended) return;
  ended = true;
  killGroup("SIGKILL");
  clearInterval(following);
  follower.finish();
  status = {
    ...status,
    state: "exited",
    endedAt: new Date().toISOString(),
    exitCode,
    signal,
    ...(error ? { error } : {}),
  };
  save();
  if (spec.config) await SandboxManager.reset().catch(() => undefined);
  rmSync(path.dirname(spec.tmpDir), { recursive: true, force: true });
  process.exit(0);
}
// Stop (from Kith, or the machine shutting down): end the job and everything it started.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => {
    note("stopped");
    killGroup("SIGTERM");
    setTimeout(() => void finish(null, signal), 3000).unref();
  });

try {
  process.env.TMPDIR = spec.srtTmpDir;
  process.env.CLAUDE_CODE_TMPDIR = spec.tmpDir;
  // The sandbox starts in the job's own temp folder: srt makes its placeholders for protected
  // paths (.claude/commands, .bashrc, ...) where it starts, and the worker's own session may hold
  // those in its folder already. The job then works in the worker's folder.
  process.chdir(spec.tmpDir);
  const quoted = shellQuote(`cd ${shellQuote(spec.cwd)} && ${spec.command}`);
  let command = `bash -lc ${quoted}`;
  if (spec.config) {
    await SandboxManager.initialize(spec.config, ask);
    // macOS: programs that try localhost as ::1 first reach the proxy too (see loopback-bridge).
    bridgeLoopbackIpv6([SandboxManager.getProxyPort(), SandboxManager.getSocksProxyPort()]);
    command = addDevices(await SandboxManager.wrapWithSandbox(command), spec.devices);
  }
  const out = openSync(logFile, "a");
  child = spawn(command, {
    shell: true,
    cwd: spec.tmpDir,
    env: {
      ...spec.env,
      TMPDIR: spec.tmpDir,
      TMP: spec.tmpDir,
      TEMP: spec.tmpDir,
      TMPPREFIX: `${spec.tmpDir}/zsh`,
      PYTHONUNBUFFERED: "1",
    },
    stdio: ["ignore", out, out],
    // Its own process group: Stop ends the job and everything it started.
    detached: true,
  });
  child.once("spawn", () => {
    status = { ...status, state: "running", pid: child!.pid };
    save();
  });
  child.once("error", (error) => void finish(null, null, error.message));
  child.once("exit", (code, signal) => void finish(code, signal));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  note(`could not start: ${message}`);
  await finish(null, null, message);
}

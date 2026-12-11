// Runs an agent CLI ("say hi") inside Kith's own agent sandbox (the same code a task uses) and
// prints what happens: every site the sandbox asks about or refuses, and everything it prints.
// For finding why an agent works outside Kith but not in its sandbox (e.g. on a Mac).
//
// Usage (from the project folder):
//   npx tsx scripts/probe-agent-sandbox.mts                      Codex (gpt-6-luna) says hi
//   npx tsx scripts/probe-agent-sandbox.mts --runtime claude     Claude Code (Haiku) says hi
//   npx tsx scripts/probe-agent-sandbox.mts --runtime opencode   OpenCode (DeepSeek Flash) says hi
//   npx tsx scripts/probe-agent-sandbox.mts --runtime pi         pi (DeepSeek Flash) says hi
//   npx tsx scripts/probe-agent-sandbox.mts --model <provider/id> with another model (OpenCode, pi)
//   npx tsx scripts/probe-agent-sandbox.mts --net                checks the network path with curl
//   npx tsx scripts/probe-agent-sandbox.mts -- '<shell command>' runs that command instead
//   npx tsx scripts/probe-agent-sandbox.mts --page ...            in a page session's sandbox
// --runtime also picks which agent's sandbox rules --net and -- run under (default codex).
// --page uses the page sandbox (pageSandboxOptions): a page home made from your default account
// (for OpenCode and pi: only the probe model's provider login and settings), project-only reads,
// no local services, and every question denied, as a page session gets it. It lists the names of
// the files the agent left in the page home (never their contents).
// --websites ask|none|any (with --page): the page's websites mode (default none, the old
// behaviour). In ask, every site the agent would be asked about is printed as the page's question
// and answered Deny (this time only: nothing is saved).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../apps/server/src/config.js";
import { pageWebsites } from "../apps/server/src/pages/page-access.js";
import {
  PAGE_LOCAL_DENIAL,
  pageSandboxOptions,
  withModelServers,
} from "../apps/server/src/pages/page-sandbox.js";
import { sessionAgentHome } from "../apps/server/src/sandbox/agent-homes.js";
import { providerHome } from "../apps/server/src/sandbox/provider-homes.js";
import {
  type SandboxSessionOptions,
  startSandboxed,
} from "../apps/server/src/sandbox/sandbox-manager.js";

/** Each agent's "say hi" on its smallest model. */
const SAY_HI = {
  codex: [
    "codex",
    "exec",
    "--skip-git-repo-check",
    "-m",
    "gpt-6-luna",
    "-c",
    "model_reasoning_effort=low",
    "say hi",
  ],
  claude: ["claude", "-p", "say hi", "--model", "haiku"],
  opencode: ["opencode", "run", "-m", "opencode-go/deepseek-v4.1-flash", "say hi"],
  pi: ["pi", "-p", "--no-session", "--model", "opencode-go/deepseek-v4.1-flash", "say hi"],
} as const;
type Runtime = keyof typeof SAY_HI;

/** The model each agent's page probe runs: OpenCode's home gets only its provider's login. */
const PROBE_MODEL: Partial<Record<Runtime, string>> = {
  opencode: "opencode-go/deepseek-v4.1-flash",
  pi: "opencode-go/deepseek-v4.1-flash",
};

const args = process.argv.slice(2);
const pageAt = args.indexOf("--page");
const page = pageAt >= 0 ? args.splice(pageAt, 1).length > 0 : false;
const runtimeAt = args.indexOf("--runtime");
const runtime = (runtimeAt >= 0 ? args.splice(runtimeAt, 2)[1] : "codex") as Runtime;
const websitesAt = args.indexOf("--websites");
const websitesMode = (websitesAt >= 0 ? args.splice(websitesAt, 2)[1] : "none") as
  | "ask"
  | "none"
  | "any";
if (!["ask", "none", "any"].includes(websitesMode)) {
  console.log("--websites must be one of: ask, none, any");
  process.exit(1);
}
const modelAt = args.indexOf("--model");
const modelOverride = modelAt >= 0 ? args.splice(modelAt, 2)[1] : undefined;
if (!(runtime in SAY_HI)) {
  console.log(`--runtime must be one of: ${Object.keys(SAY_HI).join(", ")}`);
  process.exit(1);
}

const cwd = mkdtempSync(path.join(os.tmpdir(), "kith-agent-probe-"));
const config = loadConfig({ dataDir: path.join(cwd, "data"), port: 0 });
const home = providerHome(config, runtime, null);
console.log(`platform: ${process.platform} · ${runtime} home: ${home.root} · folder: ${cwd}\n`);

// The proxy's password is in its address: shown masked.
const NET = String.raw`
mask() { sed -E 's#(https?://)[^@/]*@#\1***@#g'; }
echo "-- proxy settings the sandbox gives programs:"; env | grep -iE '^(https?|all|no)_proxy=' | mask
P="$HTTPS_PROXY"
try() { printf '%-34s' "$1"; shift; curl -sS -o /dev/null -m 15 -w 'HTTP %{http_code}\n' "$@" https://chatgpt.com/ 2>&1 | mask | head -1; }
try "curl, proxy as given:"
try "curl, proxy at 127.0.0.1:" --proxy "$(echo "$P" | sed 's/localhost/127.0.0.1/')"
try "curl, proxy at [::1]:" --proxy "$(echo "$P" | sed 's/localhost/[::1]/')"
try "curl, proxy without password:" --proxy "$(echo "$P" | sed -E 's#//[^@]*@#//#')"
try "curl, no proxy (direct):" --noproxy '*'
`;
const extra = args;
const command =
  extra[0] === "--net"
    ? ["sh", "-c", NET]
    : extra[0] === "--" && extra[1]
      ? ["sh", "-c", extra.slice(1).join(" ")]
      : null;
if (command)
  console.log(
    `running in the sandbox: ${extra[0] === "--net" ? "network checks" : extra.slice(1).join(" ")}\n`,
  );

const probeModel = modelOverride ?? PROBE_MODEL[runtime];
const argv: string[] =
  command ??
  SAY_HI[runtime].map((word) =>
    modelOverride && word === PROBE_MODEL[runtime] ? modelOverride : word,
  );
const env = { ...process.env, RUST_LOG: process.env.RUST_LOG ?? "warn" };
const onDenied: SandboxSessionOptions["onDenied"] = ({ host, port, reason }) =>
  console.log(`[sandbox refused] ${host}${port ? `:${port}` : ""}: ${reason}`);
let options: SandboxSessionOptions;
if (page) {
  const work = path.join(cwd, "work");
  mkdirSync(work, { recursive: true });
  const model = probeModel;
  const pageOptions = await withModelServers(
    pageSandboxOptions({
      config,
      runtime,
      pageId: "probe",
      workDir: work,
      readFolders: [],
      hideSecretFiles: true,
      argv,
      env,
      realProviderHome: home,
      ...(model ? { model } : {}),
      websites: pageWebsites({
        page: { id: "probe", websitesMode },
        runtime,
        lists: () => ({
          access: {
            websitesMode,
            anySiteOff: null,
            sitesAllowed: [],
            sitesDenied: [],
            foldersDenied: [],
          },
          rules: [],
        }),
        // The page's question, as the Chat would show it: answered Deny this time.
        requestInteraction: async (request) => {
          console.log(
            `[page question] ${request.displaySummary} · answers: ${request.allowedResponses.join(", ")} (probe answers: deny this time)`,
          );
          return { response: "decline", message: "The probe denied it this time." };
        },
        allowForPage: () => {},
        denyForPage: () => {},
        saveRule: () => {},
        refusal: PAGE_LOCAL_DENIAL,
      }),
    }),
  );
  console.log(
    `page home: ${pageOptions.providerHome.root} · websites: ${websitesMode}${pageOptions.modelServerAddresses?.length ? ` · model servers: ${pageOptions.modelServerAddresses.join(", ")}` : ""}\n`,
  );
  options = {
    ...pageOptions,
    // What the page's sandbox decided about each site it was asked about: printed here.
    ask: async (request) => {
      const answer = await pageOptions.ask(request);
      console.log(
        `[sandbox asked] ${request.host}${request.port ? `:${request.port}` : ""} (${answer.allow ? "allowed" : `denied: ${answer.reason}`})`,
      );
      return answer;
    },
    onDenied,
  };
} else {
  const taskFolder = path.join(cwd, "task");
  mkdirSync(taskFolder, { recursive: true });
  // A task session below Full access: its CLI runs in Kith's agent home (when the runtime has
  // one), with your settings copied in and your login linked, as in Kith.
  // The probe's model provider (OpenCode: a sign-in provider keeps your own folders).
  const agentHome = sessionAgentHome(config, runtime, "workspace", null, "opencode-go");
  if (agentHome)
    console.log(
      `agent home: ${agentHome.home.root} (your folder ${agentHome.real.root} is not writable but for the login)\n`,
    );
  // As the adapters do in Kith's own folders: the program itself, not a link into the hidden
  // provider folder (Codex's installer links ~/.local/bin/codex into ~/.codex/packages).
  if (agentHome && !command)
    argv[0] = realpathSync(execFileSync("which", [argv[0]!], { encoding: "utf8" }).trim());
  options = {
    runtime,
    // The task's folder beside Kith's data folder, never around it, as in Kith: on macOS a
    // hidden folder inside an opened one is hidden again after every opening (srt), which would
    // hide the agent home too.
    worktree: taskFolder,
    cwd: taskFolder,
    argv,
    env: { ...env, ...agentHome?.env },
    providerHome: agentHome?.home ?? home,
    ...(agentHome
      ? { ownedHome: true, writablePaths: agentHome.credentialFiles, hiddenPaths: [config.dataDir] }
      : {}),
    allowedDomains: [],
    deniedDomains: [],
    // Every site the agent wants beyond its own list is allowed here, and printed.
    ask: async ({ host, port }) => {
      console.log(`[sandbox asked] ${host}${port ? `:${port}` : ""} (allowed for this probe)`);
      return { allow: true, scope: "session" };
    },
    onDenied,
  };
}
const session = await startSandboxed(options);
// Some CLIs read stdin for more prompt text until it ends: end it.
session.stdin.end();
const label = command ? "" : `${runtime} `;
session.stdout.on("data", (data) => process.stdout.write(`[${label}out] ${data}`));
session.stderr.on("data", (data) => process.stdout.write(`[${label}err] ${data}`));
const code = await new Promise<number | null>((resolve) =>
  session.child.once("exit", (exit) => resolve(exit)),
);
await session.stop();
if (page) {
  // What the agent left in the page home: names only.
  const homeRoot = options.providerHome.root;
  const left = readdirSync(path.dirname(homeRoot), { recursive: true, withFileTypes: true }).map(
    (entry) =>
      `${path.relative(path.dirname(homeRoot), path.join(entry.parentPath, entry.name))}${entry.isDirectory() ? "/" : ""}`,
  );
  console.log(`\npage home after the run:\n  ${left.sort().join("\n  ")}`);
}
// The page home holds a copy of a login (OpenCode), an agent home copies of your settings: they
// do not outlive the probe.
rmSync(cwd, { recursive: true, force: true });
console.log(`\n${command ? "The command" : runtime} exited with ${code}.`);
process.exit(0);

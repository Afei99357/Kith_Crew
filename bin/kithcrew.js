#!/usr/bin/env node
// The `kithcrew` command of the npm package kith-crew (plan 2026-12-07-npm-package.md).
//   kithcrew [--port <n>] [--data-dir <path>] [--no-open]   start Kith and open it in the browser
//   kithcrew install-chromium                                add Chromium for page previews
//   kithcrew --version | --help
// It runs from the installed package only (the server it starts is the compiled one). From a
// clone, use `just start`.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_TOO_OLD, nodeSupported } from "./node-check.js";

if (!nodeSupported(process.versions.node)) {
  console.error(NODE_TOO_OLD(process.versions.node));
  process.exit(1);
}

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

const USAGE = `Kith Crew ${version}: run coding agents on your own machine, with a lead agent that plans, delegates and checks the work.

Usage:
  kithcrew [options]            start Kith and open it in your browser
  kithcrew install-chromium     add Chromium (about 100 MB), so page agents can look at their pages
  kithcrew --version            print the version
  kithcrew --help               print this help

Options:
  --port <n>         the port for Kith's web app (default 8787; pages use the next one)
  --data-dir <path>  where Kith keeps its data (default ~/.local/share/kith-crew)
  --no-open          do not open the browser

Environment: KITH_PORT, KITH_DATA_DIR, KITH_PAGES_PORT; KITH_NO_UPDATE_CHECK=1 turns off the
daily check for a newer version (also in Settings → Diagnostics).`;

const fail = (message) => {
  console.error(`${message}\n\nRun kithcrew --help for the options.`);
  process.exit(2);
};

const args = process.argv.slice(2);
let open = true;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  const value = () => {
    const next = args[++i];
    if (next === undefined || next.startsWith("--")) fail(`${arg} needs a value.`);
    return next;
  };
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === "--version" || arg === "-v") {
    console.log(version);
    process.exit(0);
  } else if (arg === "install-chromium") {
    if (args.length > 1) fail("install-chromium takes no options.");
    process.exit(await installChromium());
  } else if (arg === "--port") {
    const port = value();
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65534)
      fail(`--port must be a number from 1 to 65534, not ${port}.`);
    process.env.KITH_PORT = port;
  } else if (arg === "--data-dir") {
    process.env.KITH_DATA_DIR = resolve(value());
  } else if (arg === "--no-open") {
    open = false;
  } else fail(`Unknown option: ${arg}`);
}

const port = Number(process.env.KITH_PORT ?? 8787);
const url = `http://127.0.0.1:${port}`;
console.log(`Kith ${version} is starting at ${url}. Stop it with Ctrl+C.`);
if (open) void openWhenReady();
await import("../apps/server/src/index.js");

/** Opens the browser once Kith answers (as `just start` does); quiet when it cannot. */
async function openWhenReady() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) break;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  const command =
    process.platform === "darwin"
      ? "open"
      : process.env.DISPLAY || process.env.WAYLAND_DISPLAY
        ? "xdg-open"
        : null;
  if (!command) {
    console.log(`Open ${url} in your browser.`);
    return;
  }
  try {
    const child = spawn(command, [url], { stdio: "ignore", detached: true });
    child.on("error", () => console.log(`Open ${url} in your browser.`));
    child.unref();
  } catch {
    console.log(`Open ${url} in your browser.`);
  }
}

/** Launches Chromium as Kith's renderer does: null when it starts, else the first line of why not. */
async function chromiumProblem() {
  try {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: 30_000,
    });
    await browser.close();
    return null;
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return text.split("\n").find((line) => line.trim() !== "") ?? "Chromium did not start.";
  }
}

/** `kithcrew install-chromium`: as `just setup` does, without asking (the user asked). */
async function installChromium() {
  const ready = "Chromium for page previews: ready.";
  const failed =
    "Chromium could not be installed or started: a system library may be missing, or Chromium's sandbox could not start (some systems restrict user namespaces). Kith works without it. On Debian or Ubuntu, missing libraries can be added with: sudo npx playwright-core install-deps chromium";
  let problem = await chromiumProblem();
  if (problem === null) {
    console.log(ready);
    return 0;
  }
  if (!/executable doesn't exist/i.test(problem)) {
    console.log(`${failed}\nThe error: ${problem}`);
    return 1;
  }
  const cli = join(dirname(fileURLToPath(import.meta.resolve("playwright-core"))), "cli.js");
  const install = spawnSync(process.execPath, [cli, "install", "--only-shell", "chromium"], {
    stdio: "inherit",
  });
  problem = install.status === 0 ? await chromiumProblem() : "the download failed";
  console.log(problem === null ? ready : `${failed}\nThe error: ${problem}`);
  return problem === null ? 0 : 1;
}

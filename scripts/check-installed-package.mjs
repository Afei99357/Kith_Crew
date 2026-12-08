// Run by tests/package.test.ts with plain `node`, against an installed copy of the package:
//   node check-installed-package.mjs <the installed kith-crew folder> <a scratch folder>
// Starts the three helper processes from the compiled files (sandbox host, job host, page render
// worker) and prints one JSON line with what each did.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [pkg, scratch] = process.argv.slice(2);
const load = (path) => import(pathToFileURL(join(pkg, path)).href);
const report = {};

const { sandboxAvailable, startSandboxed } = await load(
  "apps/server/src/sandbox/sandbox-manager.js",
);
const { startJob, readJob, stopJob } = await load("apps/server/src/sandbox/jobs.js");
const { ChromiumRenderer } = await load("apps/server/src/pages/page-renderer.js");

const available = await sandboxAvailable();
report.sandbox = available.ok ? "available" : `unavailable: ${available.reason}`;
const options = (worktree) => ({
  runtime: null,
  worktree,
  argv: [],
  cwd: worktree,
  env: { PATH: process.env.PATH, HOME: join(scratch, "home") },
  providerHome: { root: join(scratch, "provider") },
  allowedDomains: [],
  deniedDomains: [],
  ask: async () => ({ allow: false }),
});

if (available.ok) {
  // The sandbox host: it loads its sibling files and packages/contracts by path.
  const worktree = join(scratch, "sandboxed");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(scratch, "home"), { recursive: true });
  const session = await startSandboxed({
    ...options(worktree),
    argv: ["sh", "-c", "echo inside-the-sandbox"],
  });
  let output = "";
  session.stdout.on("data", (data) => (output += data));
  session.stderr.on("data", (data) => (output += data));
  const code = await new Promise((resolve) => session.child.once("exit", resolve));
  await session.stop();
  report.sandboxHost = { code, output: output.trim() };

  // The job host: detached, also loads its siblings by path.
  const jobWorktree = join(scratch, "job");
  mkdirSync(jobWorktree, { recursive: true });
  const folder = join(scratch, "job-folder");
  await startJob(folder, "echo the-job-ran", options(jobWorktree), { internet: false });
  let job = readJob(folder);
  for (
    let waited = 0;
    waited < 30_000 && job.status?.state !== "exited" && !job.lost;
    waited += 200
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    job = readJob(folder);
  }
  if (job.status?.state !== "exited") stopJob(folder);
  report.jobHost = {
    state: job.status?.state ?? null,
    lost: job.lost ?? false,
    output: (job.output ?? "").trim(),
  };
}

// The page render worker (needs Chromium; says so when it is missing).
const renderer = new ChromiumRenderer({ dataDir: join(scratch, "renderer") });
const status = await renderer.status();
if (status.available) {
  const result = await renderer.render({
    html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title></head><body><main><section id="a"><p>Hello</p></section></main></body></html>',
    libraries: [],
    pictures: { from: null },
  });
  report.renderer = {
    views: result?.outcome?.views?.length ?? 0,
    pictures: Boolean(result?.pictures?.desktop?.length),
  };
} else report.renderer = { unavailable: status.detail };
await renderer.close();

console.log(JSON.stringify(report));

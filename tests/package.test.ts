/**
 * The npm package (plan 2026-12-07-npm-package.md): packed, installed into a fresh folder, and run
 * from there with plain Node, as a user would. Opt-in (`npm run test:package`, which builds the
 * package first): it installs the package's dependencies, which takes a while.
 *
 * KITH_REQUIRE_BROWSER=1 also requires the page render worker to render (Chromium installed);
 * KITH_REQUIRE_SANDBOX=1 requires the sandbox host to run (bubblewrap and socat on Linux), as CI does.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const built = join(root, "build", "package");
const wanted = process.env.KITH_TEST_PACKAGE === "1";
const requireBrowser = process.env.KITH_REQUIRE_BROWSER === "1";
const requireSandbox = process.env.KITH_REQUIRE_SANDBOX === "1";

/** A port nothing listens on now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

describe.runIf(wanted)("the npm package, installed", () => {
  let scratch: string;
  let installed: string;
  let server: ChildProcess | null = null;
  let base: string;
  let log = "";
  let kith: string;

  beforeAll(async () => {
    if (!existsSync(join(built, "package.json")))
      throw new Error("No build/package: run `node scripts/build-package.mjs` first.");
    scratch = mkdtempSync(join(tmpdir(), "kith-package-"));
    execFileSync("npm", ["pack", "--pack-destination", scratch, built], { stdio: "ignore" });
    const tarball = readdirSync(scratch).find((name) => name.endsWith(".tgz"))!;
    const prefix = join(scratch, "install");
    execFileSync(
      "npm",
      [
        "install",
        "--prefix",
        prefix,
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
        join(scratch, tarball),
      ],
      { stdio: "ignore" },
    );
    installed = join(prefix, "node_modules", "kith-crew");
    kith = join(prefix, "node_modules", ".bin", "kithcrew");

    // Started as a user would: the `kith` command npm installed, with its own options.
    const [port, pagesPort] = [await freePort(), await freePort()];
    base = `http://127.0.0.1:${port}`;
    server = spawn(
      kith,
      ["--port", String(port), "--data-dir", join(scratch, "data"), "--no-open"],
      {
        cwd: scratch,
        env: {
          ...process.env,
          KITH_PAGES_PORT: String(pagesPort),
          // No request to npm from a test run (the notice's logic is tested in update-check).
          KITH_NO_UPDATE_CHECK: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    server.stdout!.on("data", (data) => (log += data));
    server.stderr!.on("data", (data) => (log += data));
    for (let waited = 0; waited < 60_000; waited += 250) {
      if (server.exitCode !== null) throw new Error(`Kith exited while starting:\n${log}`);
      try {
        if ((await fetch(`${base}/api/health`)).ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Kith did not start:\n${log}`);
  }, 600_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      server.kill("SIGTERM");
      await new Promise((resolve) => server!.once("exit", resolve));
    }
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it("holds compiled JavaScript only, with no TypeScript or source-only files", () => {
    const listed = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? listed(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    const files = listed(installed).filter(
      (path) => !path.includes(`${join(installed, "node_modules")}`),
    );
    expect(files.filter((path) => path.endsWith(".ts"))).toEqual([]);
    expect(existsSync(join(installed, "apps/server/src/index.js"))).toBe(true);
    expect(existsSync(join(installed, "apps/web/dist/index.html"))).toBe(true);
    expect(existsSync(join(installed, "apps/server/skills/kith-pages/SKILL.md"))).toBe(true);
    expect(existsSync(join(installed, "tests"))).toBe(false);
  });

  it("starts, answers its health check and serves the web app", async () => {
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/<div id="root">|<script type="module"/);
    // The built-in skills were found and added (they live beside the compiled server).
    const skills = (await (await fetch(`${base}/api/skills`)).json()) as unknown;
    expect(JSON.stringify(skills)).toContain("kith-pages");
  });

  it("kith says its version and how to use it, and refuses what it does not know", () => {
    const version = (
      JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    expect(execFileSync(kith, ["--version"], { encoding: "utf8" }).trim()).toBe(version);
    expect(execFileSync(kith, ["--help"], { encoding: "utf8" })).toContain(
      "kithcrew install-chromium",
    );
    for (const wrong of [
      ["--colour"],
      ["--port"],
      ["--port", "99999"],
      ["install-chromium", "--x"],
    ]) {
      const run = spawnSync(kith, wrong, { encoding: "utf8" });
      expect(run.status, wrong.join(" ")).toBe(2);
      expect(run.stderr, wrong.join(" ")).toContain("kithcrew --help");
    }
  });

  it("started with --port and --data-dir: says where, and uses them", async () => {
    expect(log).toContain(`is starting at ${base}`);
    expect(existsSync(join(scratch, "data", "kith-crew.sqlite"))).toBe(true);
    const health = (await (await fetch(`${base}/api/health`)).json()) as { version: string };
    expect(execFileSync(kith, ["--version"], { encoding: "utf8" }).trim()).toBe(health.version);
    // From npm the notice is offered; the environment switch turns it off.
    expect(await (await fetch(`${base}/api/settings/updates`)).json()).toMatchObject({
      installedFromNpm: true,
      envOff: true,
    });
  });

  it.runIf(requireBrowser)(
    "kithcrew install-chromium finds the browser ready",
    () => {
      expect(
        execFileSync(kith, ["install-chromium"], { encoding: "utf8", timeout: 120_000 }),
      ).toContain("Chromium for page previews: ready.");
    },
    150_000,
  );

  it("starts the sandbox host, the job host and the page render worker from the compiled files", () => {
    const output = execFileSync(
      process.execPath,
      [join(root, "scripts/check-installed-package.mjs"), installed, join(scratch, "checks")],
      { encoding: "utf8", timeout: 180_000 },
    );
    const report = JSON.parse(output.trim().split("\n").at(-1)!) as Record<string, unknown>;
    if (requireSandbox) expect(report.sandbox).toBe("available");
    if (report.sandbox === "available") {
      expect(report.sandboxHost).toEqual({ code: 0, output: "inside-the-sandbox" });
      expect(report.jobHost).toMatchObject({ state: "exited", output: "the-job-ran" });
    } else {
      // A machine without bubblewrap and socat (or not Linux/macOS): say so, do not pass silently.
      console.warn(`The sandbox was not checked: ${String(report.sandbox)}`);
    }
    if (requireBrowser) expect(report.renderer).toEqual({ views: 3, pictures: true });
    else if ("unavailable" in (report.renderer as object))
      console.warn("The page renderer was not checked: no Chromium.");
  }, 240_000);
});

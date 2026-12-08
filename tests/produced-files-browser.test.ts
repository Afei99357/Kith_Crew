/// <reference lib="dom" />
/**
 * Files produced on the Review tab, in a real browser (Chromium via Playwright) against the built
 * web app: caches apart and unticked, placing after the merge, the cleaned-up state.
 *
 * Without Chromium the file skips, unless KITH_REQUIRE_BROWSER=1 (`npm run test:pages-browser`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Route } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentGit, cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
const REQUIRE_BROWSER = process.env.KITH_REQUIRE_BROWSER === "1";

let browser: Browser | null = null;
try {
  browser = await chromium.launch();
} catch {
  browser = null;
}

if (!browser && REQUIRE_BROWSER) {
  describe("files produced in a real browser", () => {
    it("has Chromium", () => {
      throw new Error("Install the browser: npx playwright install chromium");
    });
  });
}

const write = (root: string, path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** A Godot game: `.godot/` is the engine's cache, `models/` a gitignored output. */
const blockGame = (cwd: string) => {
  writeFileSync(join(cwd, ".gitignore"), ".godot/\nmodels/\n");
  write(cwd, ".godot/editor/state.cfg", "editor");
  write(cwd, ".godot/imported/icon.ctex", "imported");
  write(cwd, "models/model.pt", "weights");
};

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe.skipIf(!browser)("files produced in a real browser", () => {
  let dir = "";
  let webDistDir = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "kith-produced-browser-"));
    // The real web app, built from the sources.
    webDistDir = join(dir, "web");
    try {
      execFileSync(
        "npx",
        [
          "vite",
          "build",
          "apps/web",
          "--outDir",
          webDistDir,
          "--emptyOutDir",
          "--logLevel",
          "error",
        ],
        { cwd: join(dirname(fileURLToPath(import.meta.url)), ".."), stdio: "pipe" },
      );
    } catch (caught) {
      const stderr = String((caught as { stderr?: unknown }).stderr ?? "");
      throw new Error(`Building the web app failed: ${String(caught)}\n${stderr}`);
    }
  }, 120_000);
  afterEach(cleanup);
  afterAll(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the Review tab: caches unticked, place after the merge, cleaned up", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame }, {}, true, 0, {
      webDistDir,
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const project = ctx.project.canonicalPath;
    const folder = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;
    expect(existsSync(folder)).toBe(true);

    const context = await (browser as Browser).newContext();
    await context.addInitScript((taskId) => {
      localStorage.setItem("kith.view", JSON.stringify({ name: "task", id: taskId }));
      localStorage.setItem(`kith.task.${taskId}.tab`, "review");
    }, ctx.taskId);
    const page = await context.newPage();
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.accept();
    });
    try {
      await page.goto(`${ctx.origin}/`);
      const section = page.locator('section[aria-label="Files produced"]');

      // Before the merge: the model is ticked, the caches are apart, closed and unticked.
      await expect.poll(() => section.getByLabel("Keep models/model.pt").isChecked()).toBe(true);
      const caches = section.getByText("Caches — tools recreate these", { exact: false });
      expect(await caches.isVisible()).toBe(true);
      expect(await section.getByLabel("Keep .godot").isVisible()).toBe(false);
      await caches.click();
      expect(await section.getByLabel("Keep .godot").isChecked()).toBe(false);
      // A folder's toggle says whether it is open.
      const godot = section.getByRole("button", { name: ".godot/" });
      expect(await godot.getAttribute("aria-expanded")).toBe("false");
      await godot.click();
      expect(await godot.getAttribute("aria-expanded")).toBe("true");
      expect(await section.getByLabel("Keep .godot/editor/state.cfg").isChecked()).toBe(false);

      // Discard names what was made and never placed.
      await page.getByRole("button", { name: "Discard", exact: true }).click();
      const discard = page.getByRole("dialog", { name: "Discard this task?" });
      await expect
        .poll(() => discard.textContent(), { timeout: 10_000 })
        .toContain("1 produced file that was never placed (7 B)");
      await discard.getByRole("button", { name: "Cancel" }).click();

      // The user merges and leaves everything unticked.
      const branch = git(project, ["branch", "--show-current"]);
      const merge = await ctx.call(`/api/tasks/${ctx.taskId}/merge`, { destinationBranch: branch });
      expect(merge.status, JSON.stringify(merge.body)).toBe(200);
      await page.reload();

      const placeSelected = section.getByRole("button", { name: "Place selected" });
      await expect.poll(() => placeSelected.isDisabled(), { timeout: 10_000 }).toBe(true);
      const model = section.getByLabel("Keep models/model.pt");
      expect(await model.isChecked()).toBe(false);
      await model.check();
      expect(await placeSelected.isDisabled()).toBe(false);

      // The list is read again after placing: hold that read, then fail it.
      const places: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith("/produced/place"))
          places.push(request.url());
      });
      const held: Route[] = [];
      let failing = false;
      const producedUrl = `**/api/tasks/${ctx.taskId}/produced`;
      await page.route(producedUrl, async (route) => {
        if (failing) await route.abort();
        else held.push(route);
      });
      await placeSelected.click();
      await expect.poll(() => existsSync(join(project, "models/model.pt"))).toBe(true);
      await expect.poll(() => held.length).toBeGreaterThan(0);
      // Placed, the list not yet read again: the choice is already cleared, so a second
      // click can't place the same files again.
      expect(await placeSelected.isDisabled()).toBe(true);
      expect(await model.isChecked()).toBe(false);
      expect(places).toHaveLength(1);
      failing = true;
      for (const route of held.splice(0)) await route.abort();
      await expect
        .poll(() => section.textContent())
        .toContain("Couldn't read the list again; it may be out of date.");
      await page.unroute(producedUrl);

      // Read again: the model is placed, the cache never was.
      await page.reload();
      await expect.poll(() => section.textContent(), { timeout: 10_000 }).toContain("placed ✓");
      expect(await section.textContent()).not.toContain("may be out of date");
      expect(
        await section
          .locator(".produced-row", { hasText: "models/model.pt" })
          .first()
          .textContent(),
      ).toContain("placed ✓");
      expect(await section.getByLabel("Keep models/model.pt").count()).toBe(0);
      expect(existsSync(join(project, ".godot"))).toBe(false);
      await section.screenshot({ path: join(dir, "produced.png") });
      const keep = process.env.KITH_PRODUCED_SCREENSHOT;
      if (keep) await section.screenshot({ path: keep });

      // Only caches are left: Clean up doesn't ask, and the list says the folder is gone.
      await page.getByRole("button", { name: "Clean up worktree" }).click();
      await expect
        .poll(() => section.textContent(), { timeout: 15_000 })
        .toContain("files not placed are gone.");
      expect(dialogs).toEqual([]);
      expect(existsSync(folder)).toBe(false);
      expect(await section.locator('input[type="checkbox"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("the Review tab: a file nobody committed is listed apart, and Include moves it into Changes", async () => {
    const ctx = await fixture(
      {
        leaveUncommitted: true,
        implement: (cwd) => {
          writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
          writeFileSync(join(cwd, "test_calc.py"), "from calc import add\n");
          agentGit(cwd, ["add", "calc.py", "result.txt"]);
          agentGit(cwd, ["commit", "-q", "-m", "Add add()"]);
        },
      },
      {},
      false,
      0,
      { webDistDir },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const context = await (browser as Browser).newContext();
    await context.addInitScript((taskId) => {
      localStorage.setItem("kith.view", JSON.stringify({ name: "task", id: taskId }));
      localStorage.setItem(`kith.task.${taskId}.tab`, "review");
    }, ctx.taskId);
    const page = await context.newPage();
    try {
      await page.goto(`${ctx.origin}/`);
      const left = page.locator('section[aria-label="Left in the task\'s folder"]');
      await expect.poll(() => left.textContent(), { timeout: 10_000 }).toContain("test_calc.py");
      expect(await left.textContent()).toContain("not merged");
      const changes = page.locator(".task-review-diff");
      expect(await changes.textContent()).toContain("calc.py");
      expect(await changes.textContent()).not.toContain("test_calc.py");
      await left.getByRole("button", { name: "Include test_calc.py" }).click();
      await expect.poll(() => left.count(), { timeout: 10_000 }).toBe(0);
      await expect.poll(() => changes.textContent()).toContain("test_calc.py");
      const workspace = ctx.app.coordinator.workflows.get(ctx.taskId)!.workspace!;
      expect(git(workspace.path, ["log", "-1", "--format=%s"])).toBe("Include test_calc.py");
    } finally {
      await context.close();
    }
  }, 60_000);
});

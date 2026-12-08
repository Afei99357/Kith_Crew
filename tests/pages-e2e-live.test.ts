/// <reference lib="dom" />
// Pages end to end in Kith's real app, with real agents (Pages M1). Runs only with KITH_LIVE=1
// (never in `just check`). Test models only: Codex gpt-6-luna (low) and Claude Code haiku (low).
// KITH_LIVE_RUNTIMES=codex (or claude) runs one of them; KITH_LIVE_SCENARIOS=m1 (or m2, m3, m4,
// m5) runs one scenario: M1's (create, comment, change, versions, download, print, restart), M2's
// (an attached CSV, the built-in skills, Chart.js and Mermaid, two comments sent together, a
// question), M3's (pages → tasks: Work on this, untick a section, plan from the page), M4's (a task
// makes a page: the task's Pages tab, the Chat card, the Pages list, a comment on a row to the
// lead) or M5's (Plotly added in Settings, a Plotly page, its card preview, Show changes, a running
// task gets the changes).
// Pages M6: KITH_LIVE_RUNTIMES=opencode (or pi) runs M1's and M2's scenarios with OpenCode or Pi on
// the paid test model opencode-go/deepseek-v4.1-flash; only when named (never by default). Their
// screenshots: docs/screenshots/pages-m6-<runtime>-<nn>-<step>.png (M2's steps start with m2-).
// KITH_LIVE_LOG=<file> also appends M1's, M2's and M5's log lines to that file.
// KITH_LIVE_KEEP=1 keeps M1's and M2's temporary data folder (remove it yourself afterwards).
//
// A real `createApp` on spare ports with a temporary data folder and the built web app; the user's
// steps go through Kith's screen in Chromium (Playwright). A screenshot of each step is saved to
// docs/screenshots/pages-<runtime>-<nn>-<step>.png (M2: pages-m2-<runtime>-*; M3:
// pages-m3-<runtime>-*; M4: pages-m4-<runtime>-*; M5: pages-m5-<runtime>-*).
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LeadStep, PageDraftResponse, PageMessage, PageVersion } from "@kith/contracts";
import { type Browser, chromium, type Frame, type FrameLocator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { ChromiumRenderer } from "../apps/server/src/pages/page-renderer.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = join(ROOT, "docs", "screenshots");
const TURN_MS = 6 * 60_000;
const REQUEST = "A one-page plan to add CSV export to a small Python CLI, with a table of 3 steps";

const CASES = [
  { runtime: "codex", model: "gpt-6-luna" },
  { runtime: "claude", model: "haiku" },
] as const;
const only = process.env.KITH_LIVE_RUNTIMES?.split(",").map((name) => name.trim());
const RUNS = CASES.filter((entry) => !only || only.includes(entry.runtime));
/** Pages M6: OpenCode and Pi for M1's and M2's scenarios, only when KITH_LIVE_RUNTIMES names them. */
const M6_CASES = [
  { runtime: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
  { runtime: "pi", model: "opencode-go/deepseek-v4.1-flash" },
] as const;
const M6_RUNS = M6_CASES.filter((entry) => only?.includes(entry.runtime));
type LiveRuntime = (typeof CASES)[number]["runtime"] | (typeof M6_CASES)[number]["runtime"];
const isM6 = (runtime: LiveRuntime) => runtime === "opencode" || runtime === "pi";
/** The screenshot file name of step `n` of M1's (or M2's) scenario. */
const shotName = (runtime: LiveRuntime, n: number, step: string, m2 = false) => {
  const nn = String(n).padStart(2, "0");
  if (isM6(runtime)) return `pages-m6-${runtime}-${nn}-${m2 ? "m2-" : ""}${step}.png`;
  return `pages-${m2 ? "m2-" : ""}${runtime}-${nn}-${step}.png`;
};
/** The agents enabled in Settings: Codex and Claude Code as before, and the runtime under test. */
const enabledFor = (runtime: LiveRuntime) => [...new Set<string>(["codex", "claude", runtime])];
/** A log line on the console, and in KITH_LIVE_LOG when set (vitest may hide a passing test's console). */
const liveLog = (prefix: string, text: string) => {
  console.log(`${prefix} ${text}`);
  if (process.env.KITH_LIVE_LOG) appendFileSync(process.env.KITH_LIVE_LOG, `${prefix} ${text}\n`);
};
const scenarios = process.env.KITH_LIVE_SCENARIOS?.split(",").map((name) => name.trim());
const scenario = (name: string) => !scenarios || scenarios.includes(name);

type App = Awaited<ReturnType<typeof createApp>>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A port nothing listens on now. */
async function sparePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** A tiny Python CLI in its own Git repository: something for the page agent to read. */
function makeProject(dir: string): string {
  const project = join(dir, "csvtool");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "cli.py"),
    `"""Print the rows of a CSV file as a table."""
import argparse
import csv


def main() -> None:
    parser = argparse.ArgumentParser(description="Print the rows of a CSV file.")
    parser.add_argument("path", help="the CSV file to read")
    parser.add_argument("--limit", type=int, default=0, help="print at most this many rows")
    args = parser.parse_args()
    with open(args.path, newline="", encoding="utf-8") as handle:
        for index, row in enumerate(csv.reader(handle)):
            if args.limit and index >= args.limit:
                break
            print(" | ".join(row))


if __name__ == "__main__":
    main()
`,
  );
  writeFileSync(join(project, "people.csv"), "name,city\nAda,London\nGrace,New York\n");
  writeFileSync(
    join(project, "README.md"),
    "# csvtool\n\n`python cli.py people.csv` prints the rows of a CSV file.\n",
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  return project;
}

function buildWeb(outDir: string): void {
  execFileSync(
    "npx",
    ["vite", "build", "apps/web", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"],
    { cwd: ROOT, stdio: "pipe" },
  );
}

/** The most data rows (rows with a td) in any table of the frame or document. */
async function tableRows(target: FrameLocator | Page): Promise<number> {
  return target.locator("html").evaluate(() => {
    let most = 0;
    for (const table of Array.from(document.querySelectorAll("table"))) {
      const rows = Array.from(table.querySelectorAll("tr")).filter((row) =>
        row.querySelector("td"),
      );
      most = Math.max(most, rows.length);
    }
    return most;
  });
}

async function until<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  what: string,
  timeout = TURN_MS,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read().catch(() => undefined as T);
    if (value !== undefined && ok(value)) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}`);
    await sleep(1000);
  }
}

/**
 * On a failure: each page's status and Chat (role, status, text), so a turn that failed or never
 * ended says why (the temporary data folder is removed after the run).
 */
async function logPagesOnFailure(base: string, log: (text: string) => void): Promise<void> {
  try {
    const list = (await (await fetch(`${base}/api/pages`)).json()) as Array<{ id: string }>;
    for (const { id } of list) {
      const d = (await (await fetch(`${base}/api/pages/${id}`)).json()) as {
        page: { status: string };
        versions: PageVersion[];
      };
      const m = (await (
        await fetch(`${base}/api/pages/${id}/messages?limit=200`)
      ).json()) as PageMessage[];
      log(
        `on failure: page ${id} ${d.page.status}, versions ${d.versions.length}; ${JSON.stringify(
          m.map((x) => `${x.role}/${x.status}: ${x.text.slice(0, 600)}`),
        )}`,
      );
    }
  } catch (error) {
    log(`on failure: could not read the pages (${String(error)})`);
  }
}

describe.runIf(process.env.KITH_LIVE === "1" && scenario("m1"))(
  "Pages end to end with a real agent",
  () => {
    let browser: Browser;
    let webDistDir: string;
    let webDir: string;

    beforeAll(async () => {
      browser = await chromium.launch();
      webDir = mkdtempSync(join(tmpdir(), "kith-pages-e2e-web-"));
      webDistDir = join(webDir, "web");
      buildWeb(webDistDir);
      mkdirSync(SHOTS, { recursive: true });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      if (webDir) rmSync(webDir, { recursive: true, force: true });
    });

    it.each([...RUNS, ...M6_RUNS])(
      "$runtime ($model): create, comment, change, versions, download, print, restart",
      (run) => pagesEndToEnd({ browser, webDistDir, ...run }),
      45 * 60_000,
    );
  },
);

/**
 * The user's steps through Kith's screen, against a real app (made with `appOptions`, again
 * after the restart; real agents when it is left out).
 */
export async function pagesEndToEnd({
  browser,
  webDistDir,
  runtime,
  model,
  appOptions,
  shots = SHOTS,
}: {
  browser: Browser;
  webDistDir: string;
  runtime: LiveRuntime;
  model: string;
  appOptions?: () => Parameters<typeof createApp>[1];
  shots?: string;
}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `kith-pages-e2e-${runtime}-`));
  const project = makeProject(dir);
  const port = await sparePort();
  const pagesPort = await sparePort();
  const appConfig = {
    dataDir: join(dir, "data"),
    projectsRoot: dir,
    port,
    pagesPort,
    webDistDir,
    defaultMemoryReserveMb: 0,
  };
  const base = `http://127.0.0.1:${port}`;
  const timings: Record<string, number> = {};
  const findings: string[] = [];
  let shot = 0;
  let app: App | null = await createApp(appConfig, appOptions?.());
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.dismiss());
  const log = (text: string) => liveLog(`[pages e2e ${runtime}]`, text);

  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
    return value as T;
  };
  const screenshot = async (step: string) => {
    shot += 1;
    const file = join(shots, shotName(runtime, shot, step));
    await page.screenshot({ path: file });
    log(`screenshot ${file}`);
  };
  const detail = (pageId: string) =>
    api<{ page: { status: string }; versions: PageVersion[] }>("GET", `/api/pages/${pageId}`);
  const messages = (pageId: string) =>
    api<PageMessage[]>("GET", `/api/pages/${pageId}/messages?limit=200`);
  /** Waits until the page's turns are over: not working, nothing queued or being read. */
  /** When the user's last action (Create, Send) was taken: a turn's time counts from there. */
  let actedAt = Date.now();
  const settled = async (pageId: string, what: string) => {
    const started = actedAt;
    await until(
      async () => ({ d: await detail(pageId), m: await messages(pageId) }),
      ({ d, m }) =>
        d.page.status !== "working" &&
        !m.some((x) => x.status === "queued" || x.status === "reading" || x.status === "streaming"),
      what,
    );
    timings[what] = Math.round((Date.now() - started) / 1000);
    return { d: await detail(pageId), m: await messages(pageId) };
  };
  const frame = () => page.frameLocator(".page-frame");
  const pageFrame = (): Frame => {
    const found = page.frames().find((f) => f.url().includes(`127.0.0.1:${pagesPort}/p/`));
    if (!found) throw new Error("No page frame");
    return found;
  };

  try {
    await api("PATCH", "/api/settings/providers", { enabled: enabledFor(runtime) });
    const imported = await api<{ project: { id: string } }>("POST", "/api/projects", {
      mode: "import",
      path: project,
    });
    const projectId = imported.project.id;
    await until(
      () =>
        api<{ agents: Array<{ runtime: string; models: Array<{ id: string }> }> }>(
          "GET",
          "/api/pages/options",
        ),
      (options) =>
        options.agents.some(
          (agent) => agent.runtime === runtime && agent.models.some((m) => m.id === model),
        ),
      "the agent in the page options",
      60_000,
    );

    // 1. Pages in the sidebar → New page → the create screen.
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Pages", exact: true }).first().click();
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.getByLabel("What would you like to create?").fill(REQUEST);
    await page.locator("#page-new-project").selectOption(projectId);
    await page.locator("#page-new-agent").selectOption(runtime);
    await page.locator("#page-new-model").selectOption(model);
    if (await page.locator("#page-new-reasoning").count())
      await page.locator("#page-new-reasoning").selectOption("low");
    await screenshot("create");
    actedAt = Date.now();
    await page.getByRole("button", { name: "Create page →" }).click();

    // 2. v1 in the locked frame.
    const pageId = await until(
      () => api<Array<{ id: string }>>("GET", "/api/pages"),
      (list) => list.length === 1,
      "the page",
      30_000,
    ).then((list) => list[0]!.id);
    // The turn's end first: one that ends without a version fails with the Chat's messages.
    const first = await settled(pageId, "v1");
    await page.locator(".page-frame").waitFor({ timeout: 30_000 });
    expect(first.d.versions.length, JSON.stringify(first.m)).toBeGreaterThanOrEqual(1);
    if (first.d.versions.length > 1)
      findings.push(`the first turn made ${first.d.versions.length} versions`);
    expect(await page.locator(".page-frame").getAttribute("sandbox")).toBe(
      "allow-scripts allow-modals",
    );
    await frame().locator("table").first().waitFor({ timeout: 30_000 });
    const v1Rows = await tableRows(frame());
    log(`v1 table rows: ${v1Rows}`);
    expect(v1Rows).toBeGreaterThanOrEqual(3);
    if (v1Rows !== 3) findings.push(`v1's table has ${v1Rows} data rows, not 3`);
    await screenshot("v1");

    // 3. Choose the steps table's first labelled row (the page may have other tables) and ask
    // about it.
    const labelled = frame().locator("table [data-kith-label]");
    const firstStep = labelled.filter({ hasText: /step\s*1\b|^\s*1\b/i });
    const labelledCount = await labelled.count();
    if (await firstStep.count()) await firstStep.first().click();
    else if (labelledCount) await labelled.first().click();
    else {
      findings.push("v1's table rows have no data-kith-label: chose a cell's text instead");
      await frame().locator("table td").first().click({ clickCount: 3 });
    }
    const box = page.locator(".page-comment");
    await box.waitFor({ timeout: 10_000 });
    await box.locator("textarea").fill("Why this step first?");
    await screenshot("comment");
    const versionsBefore = first.d.versions.length;
    const answersBefore = first.m.filter((m) => m.role === "assistant").length;
    actedAt = Date.now();
    await box.getByRole("button", { name: "Send now" }).click();
    await until(
      () => messages(pageId),
      (list) => list.some((m) => m.role === "user" && m.text === "Why this step first?"),
      "the comment in the Chat",
      30_000,
    );
    const asked = await settled(pageId, "answer");
    const answers = asked.m.filter((m) => m.role === "assistant");
    expect(answers.length).toBeGreaterThan(answersBefore);
    const comment = asked.m.find((m) => m.text === "Why this step first?");
    log(
      `comment part: ${JSON.stringify(comment?.parts)}; answer: ${JSON.stringify(answers.at(-1)?.text.slice(0, 300))}`,
    );
    // "Why this step first?" is about the page's subject: the answer extends the page's
    // explanation, so the instructions put it on the page (a new version whose sections include a
    // part that answers it) and briefly in the Chat.
    expect(
      asked.d.versions.length,
      `the question "Why this step first?" made no new version: the answer should be on the page`,
    ).toBeGreaterThan(versionsBefore);
    const answerVersion = asked.d.versions.at(-1)!.n;
    const sectionsOf = async (n: number) =>
      (await api<PageDraftResponse>("GET", `/api/pages/${pageId}/versions/${n}/draft`)).sections;
    const sectionsBefore = new Set((await sectionsOf(1)).map((s) => s.id));
    const sectionsAfter = await sectionsOf(answerVersion);
    const added = sectionsAfter.filter((s) => !sectionsBefore.has(s.id));
    log(
      `v${answerVersion} sections: ${JSON.stringify(sectionsAfter.map((s) => `${s.id}: ${s.title}`))}; added: ${JSON.stringify(added.map((s) => s.id))}`,
    );
    if (added.length === 0)
      findings.push(
        `the answer's version v${answerVersion} added no section (it may have changed one that stays)`,
      );
    const answerText = answers.at(-1)?.text ?? "";
    expect(answerText.length, "a short answer in the Chat").toBeGreaterThan(0);
    if (answerText.length > 1200)
      findings.push(`the Chat's answer is ${answerText.length} characters, not short`);
    await screenshot("answer");

    // 3b. An incidental question is answered in the Chat only: no new version.
    const composer = page.locator(".page-view-chat textarea");
    const beforeIncidental = asked.d.versions.length;
    const answersBeforeIncidental = answers.length;
    await composer.fill("Thanks. How long did that take you?");
    actedAt = Date.now();
    await composer.press("Enter");
    await until(
      () => messages(pageId),
      (list) =>
        list.some((m) => m.role === "user" && m.text === "Thanks. How long did that take you?"),
      "the incidental question in the Chat",
      30_000,
    );
    const incidental = await settled(pageId, "incidental");
    expect(
      incidental.m.filter((m) => m.role === "assistant").length,
      "the incidental question got an answer",
    ).toBeGreaterThan(answersBeforeIncidental);
    expect(
      incidental.d.versions.length,
      "the incidental question made a new version: it should be answered in the Chat only",
    ).toBe(beforeIncidental);

    // 4. Ask for a change: a new version whose table has 4 rows.
    const beforeChange = incidental.d.versions.length;
    await composer.fill("Add a fourth step: write tests");
    actedAt = Date.now();
    await composer.press("Enter");
    await until(
      () => detail(pageId),
      (d) => d.versions.length > beforeChange,
      "a new version",
    );
    const changed = await settled(pageId, "v-next");
    const newest = changed.d.versions.at(-1)!.n;
    await expect
      .poll(() => page.locator(".page-version-picker").inputValue(), { timeout: 30_000 })
      .toBe(String(newest));
    await expect.poll(() => tableRows(frame()), { timeout: 30_000 }).toBe(4);
    await screenshot(`v${newest}`);

    // 5. The picker: v1 and back.
    await page.locator(".page-version-picker").selectOption("1");
    await expect.poll(() => tableRows(frame()), { timeout: 30_000 }).toBe(v1Rows);
    await screenshot("picker-v1");
    await page.locator(".page-version-picker").selectOption(String(newest));
    await expect.poll(() => tableRows(frame()), { timeout: 30_000 }).toBe(4);

    // 6. Download the interactive HTML; it opens with no network at all.
    const headers = (await fetch(`${base}/api/pages/${pageId}/versions/${newest}/download`))
      .headers;
    expect(headers.get("content-disposition")).toMatch(/^attachment; filename="/);
    expect(headers.get("content-security-policy")).toMatch(/^sandbox\b/);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    await page.locator(".page-download summary").click();
    const downloading = page.waitForEvent("download");
    await page.locator(".page-download-link").click();
    const download = await downloading;
    const saved = join(dir, download.suggestedFilename());
    await download.saveAs(saved);
    log(`downloaded ${download.suggestedFilename()}`);
    await page.keyboard.press("Escape");
    const offline = await browser.newContext({ offline: true });
    const refused: string[] = [];
    // Everything but the saved file itself is refused (and recorded).
    await offline.route("**/*", (route) => {
      const url = route.request().url();
      if (url === pathToFileURL(saved).href) return route.continue();
      refused.push(url);
      return route.abort();
    });
    const offlinePage = await offline.newPage();
    await offlinePage.goto(pathToFileURL(saved).href);
    expect(await tableRows(offlinePage)).toBe(4);
    log(`offline requests refused: ${JSON.stringify(refused)}`);
    await offlinePage.screenshot({
      path: join(shots, shotName(runtime, ++shot, "download-offline")),
    });
    await offline.close();

    // 7. Print from the frame: the PDF button posts print; the page's beforeprint fires.
    await pageFrame().evaluate(() => {
      (window as unknown as { __printed: number }).__printed = 0;
      window.addEventListener("beforeprint", () => {
        (window as unknown as { __printed: number }).__printed += 1;
      });
    });
    if (!(await page.locator(".page-download[open]").count()))
      await page.locator(".page-download summary").click();
    await page.getByRole("button", { name: "PDF · for sharing" }).click();
    await expect
      .poll(
        () => pageFrame().evaluate(() => (window as unknown as { __printed: number }).__printed),
        {
          timeout: 10_000,
        },
      )
      .toBeGreaterThan(0);
    await screenshot("print");
    if (await page.locator(".page-download[open]").count())
      await page.locator(".page-download summary").click();

    // 8. Restart mid-turn: the page shows the turn stopped, the message stays, and the next
    // message continues.
    const RESTART_TEXT =
      "Add a short summary paragraph above the table and a column with a rough effort for each step.";
    await composer.fill(RESTART_TEXT);
    await composer.press("Enter");
    await until(
      () => detail(pageId),
      (d) => d.page.status === "working",
      "the turn to start",
      60_000,
    );
    // Soon after the agent has the message (a fast model finishes such a change in seconds).
    await sleep(2000);
    await screenshot("working");
    const atStop = await detail(pageId);
    const versionsAtStop = atStop.versions.length;
    expect(atStop.page.status, "the turn ended before the restart").toBe("working");
    const restartAt = Date.now();
    await app.shutdown();
    app = null;
    app = await createApp(appConfig, appOptions?.());
    timings.restart = Math.round((Date.now() - restartAt) / 1000);
    await page.goto(`${base}/`);
    await page.locator(".page-view-chat").waitFor({ timeout: 30_000 });
    const afterRestart = await detail(pageId);
    const restartMessage = (await messages(pageId)).find((m) => m.text === RESTART_TEXT);
    log(
      `after restart: page ${afterRestart.page.status}, message ${restartMessage?.status}, versions ${versionsAtStop} → ${afterRestart.versions.length}`,
    );
    expect(afterRestart.page.status).toBe("interrupted");
    expect(restartMessage).toBeDefined();
    await page.locator(".page-view-chat").getByText(RESTART_TEXT).waitFor({ timeout: 30_000 });
    if (restartMessage?.status === "interrupted")
      await expect
        .poll(() =>
          page.locator(".chat-user", { hasText: RESTART_TEXT }).locator(".badge").textContent(),
        )
        .toBe("stopped");
    else findings.push(`the interrupted message ended as ${restartMessage?.status}`);
    expect(await page.locator(".page-working").count()).toBe(0);
    await screenshot("interrupted");

    const answersAtRestart = (await messages(pageId)).filter(
      (m) => m.role === "assistant" && m.status === "done",
    ).length;
    await composer.fill("Please continue.");
    actedAt = Date.now();
    await composer.press("Enter");
    const continued = await settled(pageId, "continue");
    const doneAnswers = continued.m.filter((m) => m.role === "assistant" && m.status === "done");
    expect(doneAnswers.length).toBeGreaterThan(answersAtRestart);
    log(
      `continued: ${JSON.stringify(doneAnswers.at(-1)?.text.slice(0, 300))}; versions ${continued.d.versions.length}`,
    );
    await expect.poll(() => tableRows(frame()), { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
    await screenshot("continued");

    log(
      `summary ${JSON.stringify({
        timings,
        versions: continued.d.versions.map((v) => `v${v.n} ${v.whatChanged}`),
        findings,
        messages: continued.m.map((m) => `${m.role}/${m.status}: ${m.text.slice(0, 160)}`),
      })}`,
    );
  } catch (error) {
    if (app) await logPagesOnFailure(base, log);
    // KITH_LIVE_KEEP=1 keeps the data folder to see what went wrong.
    if (process.env.KITH_LIVE_KEEP === "1") log(`kept ${dir}`);
    throw error;
  } finally {
    await context.close();
    await app?.shutdown();
    if (existsSync(dir) && process.env.KITH_LIVE_KEEP !== "1")
      rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Pages M2: an attached CSV, the built-in skills, Chart.js and Mermaid, two comments sent
// together, and a question asked as a comment. Screenshots: docs/screenshots/pages-m2-<runtime>-*.

const M2_REQUEST =
  "A results page for these trials: a Chart.js loss chart per trial, a Mermaid workflow of prepare → train → evaluate, and a table of final losses";
/** 3 trials × 4 epochs; trial B ends lowest. */
const TRIALS_CSV = `trial,epoch,loss
A,1,0.92
A,2,0.71
A,3,0.58
A,4,0.51
B,1,0.88
B,2,0.62
B,3,0.44
B,4,0.37
C,1,0.95
C,2,0.80
C,3,0.69
C,4,0.63
`;
const BUILT_IN_SKILLS = ["kith-pages"];

describe.runIf(process.env.KITH_LIVE === "1" && scenario("m2"))(
  "Pages M2 end to end with a real agent",
  () => {
    let browser: Browser;
    let webDistDir: string;
    let webDir: string;

    beforeAll(async () => {
      browser = await chromium.launch();
      webDir = mkdtempSync(join(tmpdir(), "kith-pages-m2-web-"));
      webDistDir = join(webDir, "web");
      buildWeb(webDistDir);
      mkdirSync(SHOTS, { recursive: true });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      if (webDir) rmSync(webDir, { recursive: true, force: true });
    });

    it.each([...RUNS, ...M6_RUNS])(
      "$runtime ($model): attached CSV, built-in skills, chart and diagram, two comments, a question",
      (run) => pagesM2EndToEnd({ browser, webDistDir, ...run }),
      45 * 60_000,
    );
  },
);

/** A small training project in its own Git repository; the CSV of results is attached, not in it. */
function makeTrialsProject(dir: string): string {
  const project = join(dir, "trials");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "README.md"),
    "# trials\n\nThree training runs (A, B, C) of the same model: prepare the data, train for 4 epochs, evaluate.\n",
  );
  writeFileSync(
    join(project, "train.py"),
    '"""prepare → train → evaluate, one trial per seed."""\n\nEPOCHS = 4\nTRIALS = ["A", "B", "C"]\n',
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  return project;
}

/** Every file under `root` whose name ends with `suffix`. */
function filesUnder(root: string, suffix: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(suffix))
      found.push(join(entry.parentPath, entry.name));
  }
  return found;
}

export async function pagesM2EndToEnd({
  browser,
  webDistDir,
  runtime,
  model,
  shots = SHOTS,
}: {
  browser: Browser;
  webDistDir: string;
  runtime: LiveRuntime;
  model: string;
  shots?: string;
}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `kith-pages-m2-${runtime}-`));
  const project = makeTrialsProject(dir);
  const csv = join(dir, "trials.csv");
  writeFileSync(csv, TRIALS_CSV);
  const port = await sparePort();
  const pagesPort = await sparePort();
  const dataDir = join(dir, "data");
  const appConfig = {
    dataDir,
    projectsRoot: dir,
    port,
    pagesPort,
    webDistDir,
    defaultMemoryReserveMb: 0,
  };
  const base = `http://127.0.0.1:${port}`;
  const timings: Record<string, number> = {};
  const findings: string[] = [];
  let shot = 0;
  // Kith's own browser, when this computer has it: the agent can then preview its page.
  const renderer = new ChromiumRenderer({ dataDir: appConfig.dataDir });
  const rendererReady = (await renderer.status()).available;
  const app: App = await createApp(appConfig, rendererReady ? { pageRenderer: renderer } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.dismiss());
  const log = (text: string) => liveLog(`[pages m2 ${runtime}]`, text);

  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
    return value as T;
  };
  const screenshot = async (step: string) => {
    shot += 1;
    const file = join(shots, shotName(runtime, shot, step, true));
    await page.screenshot({ path: file });
    log(`screenshot ${file}`);
  };
  const detail = (pageId: string) =>
    api<{ page: { status: string }; versions: PageVersion[] }>("GET", `/api/pages/${pageId}`);
  const messages = (pageId: string) =>
    api<PageMessage[]>("GET", `/api/pages/${pageId}/messages?limit=200`);
  let actedAt = Date.now();
  const settled = async (pageId: string, what: string) => {
    const started = actedAt;
    await until(
      async () => ({ d: await detail(pageId), m: await messages(pageId) }),
      ({ d, m }) =>
        d.page.status !== "working" &&
        !m.some((x) => x.status === "queued" || x.status === "reading" || x.status === "streaming"),
      what,
    );
    timings[what] = Math.round((Date.now() - started) / 1000);
    return { d: await detail(pageId), m: await messages(pageId) };
  };
  const frame = () => page.frameLocator(".page-frame");
  /** What the frame shows: canvases (drawn), Mermaid diagrams (as SVG), tables. */
  const shown = () =>
    frame()
      .locator("html")
      .evaluate(() => ({
        canvases: Array.from(document.querySelectorAll("canvas")).filter(
          (c) => c.width > 0 && c.height > 0,
        ).length,
        mermaid: Array.from(document.querySelectorAll(".mermaid svg, svg[id^='mermaid']")).length,
        mermaidText: Array.from(document.querySelectorAll(".mermaid svg text, .mermaid svg tspan"))
          .map((node) => node.textContent ?? "")
          .join(" "),
        tables: document.querySelectorAll("table").length,
      }));
  /**
   * Trial B's labelled row in the table of final losses: the table with one labelled row per
   * trial (3), else the last table with labelled rows; the row whose first cell reads B.
   */
  const trialBRow = async () => {
    const rows = frame().locator("table tr[data-kith-label]");
    const index = await frame()
      .locator("html")
      .evaluate(() => {
        const all = Array.from(document.querySelectorAll("table tr[data-kith-label]"));
        const tables = Array.from(document.querySelectorAll("table")).filter((t) =>
          t.querySelector("tr[data-kith-label]"),
        );
        const table =
          tables.find((t) => t.querySelectorAll("tr[data-kith-label]").length === 3) ??
          tables.at(-1);
        if (!table) return -1;
        const own = Array.from(table.querySelectorAll("tr[data-kith-label]"));
        const b = own.find((tr) =>
          /^(trial\s*)?B$/i.test((tr.querySelector("td, th")?.textContent ?? "").trim()),
        );
        return all.indexOf(b ?? own[0]!);
      });
    return index >= 0 ? rows.nth(index) : null;
  };
  /** Clicks a part in the frame, opens the comment box, types `text`, then clicks `button`. */
  const comment = async (
    target: ReturnType<FrameLocator["locator"]>,
    text: string,
    button: "Add to list" | "Send now",
  ) => {
    await target.scrollIntoViewIfNeeded();
    await target.click();
    const box = page.locator(".page-comment");
    await box.waitFor({ timeout: 10_000 });
    const quote = await box.locator(".page-comment-quote").textContent();
    await box.locator("textarea").fill(text);
    await box.getByRole("button", { name: button }).click();
    return quote;
  };
  /**
   * Lines of the provider's session files under the page's own provider home (never the login
   * file) that name `needle`: `prompt` counts the lines of Kith's instructions, `other` the rest
   * (the agent's own tool calls and their results).
   */
  const transcriptMentions = (pageId: string, needle: string) => {
    const lines = filesUnder(join(dataDir, "page-homes", pageId), ".jsonl").flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.includes(needle)),
    );
    const promptLines = lines.filter((line) => line.includes("Skills for this page"));
    const prompt = promptLines.length;
    // The guide's text is pasted into the instructions under its own heading: once in each.
    const headings = promptLines.map((line) => line.split("## Skill: kith-pages").length - 1);
    return { prompt, headings, other: lines.length - prompt };
  };

  try {
    await api("PATCH", "/api/settings/providers", { enabled: enabledFor(runtime) });
    const imported = await api<{ project: { id: string } }>("POST", "/api/projects", {
      mode: "import",
      path: project,
    });
    const projectId = imported.project.id;
    await until(
      () =>
        api<{ agents: Array<{ runtime: string; models: Array<{ id: string }> }> }>(
          "GET",
          "/api/pages/options",
        ),
      (options) =>
        options.agents.some(
          (agent) => agent.runtime === runtime && agent.models.some((m) => m.id === model),
        ),
      "the agent in the page options",
      60_000,
    );

    // 1. The create screen: the request, the CSV attached, the built-in skills ticked.
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Pages", exact: true }).first().click();
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.getByLabel("What would you like to create?").fill(M2_REQUEST);
    await page.locator("#page-new-project").selectOption(projectId);
    await page.locator("#page-new-agent").selectOption(runtime);
    await page.locator("#page-new-model").selectOption(model);
    if (await page.locator("#page-new-reasoning").count())
      await page.locator("#page-new-reasoning").selectOption("low");
    await page.locator('.pages-drop input[type="file"]').setInputFiles(csv);
    await page
      .locator(".pages-drop .attachment-name", { hasText: "trials.csv" })
      .waitFor({ timeout: 30_000 });
    const skillsRow = page.locator(".pages-skills");
    for (const name of BUILT_IN_SKILLS) {
      const row = skillsRow.locator(".pages-skill", { hasText: name });
      await row.waitFor({ timeout: 30_000 });
      expect(await row.locator('input[type="checkbox"]').isChecked(), name).toBe(true);
    }
    await screenshot("create");
    actedAt = Date.now();
    await page.getByRole("button", { name: "Create page →" }).click();

    // 2. v1: a drawn chart, a Mermaid diagram as SVG, a table.
    const pageId = await until(
      () => api<Array<{ id: string }>>("GET", "/api/pages"),
      (list) => list.length === 1,
      "the page",
      30_000,
    ).then((list) => list[0]!.id);
    const skillFile = join(
      dataDir,
      "pages",
      pageId,
      "work",
      ".agents",
      "skills",
      "kith-pages",
      "SKILL.md",
    );
    // Kith puts the skills in the work folder when the session starts.
    const skillsInWork = await until(
      async () => existsSync(skillFile),
      (found) => found,
      "the skills in the work folder",
      120_000,
    ).catch(() => false);
    log(`work/.agents/skills/kith-pages/SKILL.md during the session: ${skillsInWork}`);
    expect(skillsInWork).toBe(true);
    // The turn's end first: one that ends without a version fails with the Chat's messages.
    const first = await settled(pageId, "v1");
    await page.locator(".page-frame").waitFor({ timeout: 30_000 });
    expect(first.d.versions.length, JSON.stringify(first.m)).toBeGreaterThanOrEqual(1);
    if (first.d.versions.length > 1)
      findings.push(`the first turn made ${first.d.versions.length} versions`);
    // Logged, not asserted: how often the agent looked at its page before it submitted.
    log(
      `Kith's browser ${rendererReady ? "ready" : "not available"}; transcript lines naming preview_page (calls and replies, not the instructions): ${transcriptMentions(pageId, "preview_page").other}`,
    );
    // A version refused twice in a row for what the browser measured ends in a note in the Chat.
    expect(
      first.m.filter(
        (m) =>
          m.role === "system" &&
          m.text.includes("failed Kith's check twice") &&
          /sideways|table cell|script failed|could not measure|did not finish loading/.test(m.text),
      ),
      JSON.stringify(first.m),
    ).toEqual([]);
    const firstAnswer = first.m.filter((m) => m.role === "assistant").at(-1)?.text ?? "";
    log(`v1 answer: ${JSON.stringify(firstAnswer.slice(0, 600))}`);
    await expect.poll(async () => (await shown()).canvases, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await shown()).mermaid, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await shown()).tables, { timeout: 30_000 }).toBeGreaterThan(0);
    const v1Shown = await shown();
    log(`v1 shows ${JSON.stringify(v1Shown)}`);
    if (!/prepare/i.test(v1Shown.mermaidText) || !/evaluate/i.test(v1Shown.mermaidText))
      findings.push(`the diagram's text is "${v1Shown.mermaidText.slice(0, 200)}"`);
    const skillUse = {
      pages: transcriptMentions(pageId, "Skills for this page"),
      answerNamesSkill: /kith-pages|skill/i.test(firstAnswer),
    };
    log(`skill use: ${JSON.stringify(skillUse)}`);
    // The text is pasted into the instructions; the agent opens no SKILL.md file for it.
    expect(skillUse.pages.prompt, "the instructions name the page's skills").toBeGreaterThan(0);
    expect(
      skillUse.pages.headings.every((count) => count === 1),
      `"## Skill: kith-pages" once in each set of instructions: ${JSON.stringify(skillUse.pages.headings)}`,
    ).toBe(true);
    await screenshot("v1");

    // 3. Two comments to a list: a row of the final-loss table, then the chart.
    const row = await trialBRow();
    if (!row) findings.push("v1's table rows have no data-kith-label");
    const rowQuote = await comment(
      row ?? frame().locator("table td").first(),
      "make this row bold",
      "Add to list",
    );
    const chart = frame().locator("canvas").first();
    const chartQuote = await comment(chart, "add axis labels", "Add to list");
    log(`quotes: row ${JSON.stringify(rowQuote)}, chart ${JSON.stringify(chartQuote)}`);
    await expect.poll(() => page.locator(".page-pending-item").count()).toBe(2);
    await screenshot("two-comments");
    const versionsBefore = first.d.versions.length;
    actedAt = Date.now();
    await page.getByRole("button", { name: "Send 2 comments to Kith" }).click();
    const sentMessage = await until(
      () => messages(pageId),
      (list) => list.some((m) => m.role === "user" && m.parts.length === 2),
      "the two comments in the Chat",
      30_000,
    ).then((list) => list.find((m) => m.role === "user" && m.parts.length === 2)!);
    expect(sentMessage.parts.map((p) => p.comment)).toEqual([
      "make this row bold",
      "add axis labels",
    ]);
    const changed = await settled(pageId, "v2");

    // 4. One new version; the picker names the changed sections; one answer covering both.
    expect(changed.d.versions.length).toBe(versionsBefore + 1);
    const v2 = changed.d.versions.at(-1)!;
    log(`v2 changes: ${JSON.stringify(v2.changes)}; what changed: ${v2.whatChanged}`);
    expect(v2.changes).not.toBeNull();
    const touched = [...v2.changes!.changed, ...v2.changes!.added];
    for (const part of sentMessage.parts) {
      // The part's section, or a change outside every section (a shared chart script).
      if (part.part.section)
        expect(
          touched.includes(part.part.section) || v2.changes!.pageWide,
          `${part.comment}: ${JSON.stringify(v2.changes)}`,
        ).toBe(true);
      else findings.push(`the part for "${part.comment}" had no section`);
    }
    await expect
      .poll(() => page.locator(".page-version-picker").inputValue(), { timeout: 30_000 })
      .toBe(String(v2.n));
    const pickerText = await page
      .locator(`.page-version-picker option[value="${v2.n}"]`)
      .textContent();
    log(`picker: ${pickerText}`);
    expect(pickerText).toMatch(/changed: /);
    expect(await page.locator(".page-version-picker").getAttribute("title")).toBe(pickerText);
    await expect.poll(() => page.locator(".page-working").count(), { timeout: 30_000 }).toBe(0);
    await expect
      .poll(() => page.locator(".page-view-chat").getByText("Streaming", { exact: true }).count(), {
        timeout: 30_000,
      })
      .toBe(0);
    const v2Answer = changed.m.filter((m) => m.role === "assistant").at(-1)?.text ?? "";
    log(`v2 answer: ${JSON.stringify(v2Answer.slice(0, 800))}`);
    expect(v2Answer).toMatch(/bold/i);
    expect(v2Answer).toMatch(/axis|label/i);
    await page.locator(".page-view-chat").getByText(/bold/i).first().waitFor({ timeout: 30_000 });
    await expect.poll(async () => (await shown()).canvases, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await shown()).mermaid, { timeout: 30_000 }).toBeGreaterThan(0);
    await screenshot(`v${v2.n}`);

    // 5. A question as a comment: an answer in the Chat, and a new version only when it extends the page.
    const answersBefore = changed.m.filter((m) => m.role === "assistant").length;
    const question = "why is trial B best?";
    await comment((await trialBRow()) ?? frame().locator("table td").first(), question, "Send now");
    actedAt = Date.now();
    await until(
      () => messages(pageId),
      (list) => list.some((m) => m.role === "user" && m.parts.some((p) => p.comment === question)),
      "the question in the Chat",
      30_000,
    );
    await screenshot("question");
    const asked = await settled(pageId, "answer");
    expect(asked.m.filter((m) => m.role === "assistant").length).toBeGreaterThan(answersBefore);
    const answer = asked.m.filter((m) => m.role === "assistant").at(-1)?.text ?? "";
    log(`answer: ${JSON.stringify(answer.slice(0, 600))}`);
    expect(answer).toMatch(/0?\.37|lowest|best/i);
    // The answer may extend the page's explanation and so make a version: a finding, not a failure.
    if (asked.d.versions.length !== changed.d.versions.length)
      findings.push(
        `the question "${question}" made ${asked.d.versions.length - changed.d.versions.length} new version(s): the answer was put on the page`,
      );
    // The screen catches up with the end of the turn.
    await expect.poll(() => page.locator(".page-working").count(), { timeout: 30_000 }).toBe(0);
    await expect
      .poll(() => page.locator(".page-view-chat").getByText("Streaming", { exact: true }).count(), {
        timeout: 30_000,
      })
      .toBe(0);
    await screenshot("answer");

    log(
      `summary ${JSON.stringify({
        timings,
        versions: asked.d.versions.map(
          (v) => `v${v.n} ${v.whatChanged} ${JSON.stringify(v.changes)}`,
        ),
        skillsInWork,
        skillUse,
        findings,
        messages: asked.m.map((m) => `${m.role}/${m.status}: ${m.text.slice(0, 200)}`),
      })}`,
    );
  } catch (error) {
    await logPagesOnFailure(base, log);
    // KITH_LIVE_KEEP=1 keeps the data folder (the page's versions) to see what went wrong.
    if (process.env.KITH_LIVE_KEEP === "1") log(`kept ${dir}`);
    throw error;
  } finally {
    await context.close();
    await app.shutdown();
    // The app closed it if it had it; a renderer used only for the status probe closes here.
    await renderer.close();
    if (existsSync(dir) && process.env.KITH_LIVE_KEEP !== "1")
      rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Pages M3: pages → tasks. Screenshots: docs/screenshots/pages-m3-<runtime>-*.

describe.runIf(process.env.KITH_LIVE === "1" && scenario("m3"))(
  "Pages M3 end to end with a real agent",
  () => {
    let browser: Browser;
    let webDistDir: string;
    let webDir: string;

    beforeAll(async () => {
      browser = await chromium.launch();
      webDir = mkdtempSync(join(tmpdir(), "kith-pages-m3-web-"));
      webDistDir = join(webDir, "web");
      buildWeb(webDistDir);
      mkdirSync(SHOTS, { recursive: true });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      if (webDir) rmSync(webDir, { recursive: true, force: true });
    });

    it.each(RUNS)(
      "$runtime ($model): pages → tasks: Work on this, untick a section, plan from the page",
      (run) => pagesToTasksEndToEnd({ browser, webDistDir, ...run }),
      45 * 60_000,
    );
  },
);

const M3_REQUEST =
  "A one-page plan to add CSV export to cli.py with a table of 3 steps, each step in its own section";

/** The text between the page-text fences of a task prompt. */
function fencedText(prompt: string): string {
  const match = /^<<<KITH PAGE TEXT ([0-9a-f]{16})\n([\s\S]*?)\nKITH PAGE TEXT \1>>>$/m.exec(
    prompt,
  );
  return match?.[2] ?? "";
}

/** Words of six characters or more, lower-cased: the specific values a text names. */
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9_.-]{4,}[a-z0-9]/g) ?? []).sort());
}

/**
 * Pages → tasks (Pages M3) through Kith's screen, against a real app with real agents: a plan
 * page, **Work on this →**, one section unticked, Review, Create, the lead's proposed plan, Approve,
 * "Started from page", then the task is cancelled (the job itself is not run).
 */
export async function pagesToTasksEndToEnd({
  browser,
  webDistDir,
  runtime,
  model,
  appOptions,
  lead = true,
  shots = SHOTS,
}: {
  browser: Browser;
  webDistDir: string;
  runtime: "codex" | "claude";
  model: string;
  /** A scripted page agent (a dry run of the screens); real agents when left out. */
  appOptions?: Parameters<typeof createApp>[1];
  /** False: the task is created without starting its lead (no plan, nothing approved). */
  lead?: boolean;
  shots?: string;
}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `kith-pages-m3-${runtime}-`));
  const project = makeProject(dir);
  const port = await sparePort();
  const pagesPort = await sparePort();
  const base = `http://127.0.0.1:${port}`;
  const findings: string[] = [];
  const timings: Record<string, number> = {};
  let shot = 0;
  const app: App = await createApp(
    {
      dataDir: join(dir, "data"),
      projectsRoot: dir,
      port,
      pagesPort,
      webDistDir,
      defaultMemoryReserveMb: 0,
    },
    appOptions,
  );
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  let acceptDialogs = false;
  page.on("dialog", (dialog) => void (acceptDialogs ? dialog.accept() : dialog.dismiss()));

  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
    return value as T;
  };
  const screenshot = async (step: string) => {
    shot += 1;
    const file = join(shots, `pages-m3-${runtime}-${String(shot).padStart(2, "0")}-${step}.png`);
    await page.screenshot({ path: file });
    console.log(`[pages m3 ${runtime}] screenshot ${file}`);
  };
  const time = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    const value = await work();
    timings[what] = Math.round((Date.now() - started) / 1000);
    return value;
  };

  try {
    await api("PATCH", "/api/settings/providers", { enabled: ["codex", "claude"] });
    const imported = await api<{ project: { id: string } }>("POST", "/api/projects", {
      mode: "import",
      path: project,
    });
    const projectId = imported.project.id;
    // The lead: the test model only, the one enabled project agent (no other agent can be picked).
    const agent = await api<{ id: string }>("POST", `/api/projects/${projectId}/agents`, {
      name: `Live ${runtime}`,
      runtime,
      model,
      reasoningEffort: "low",
      enabled: true,
      isDefault: true,
    });
    for (const other of await api<Array<{ id: string }>>(
      "GET",
      `/api/projects/${projectId}/agents`,
    ))
      if (other.id !== agent.id)
        await api("PATCH", `/api/projects/${projectId}/agents/${other.id}`, { enabled: false });
    await until(
      () =>
        api<{ agents: Array<{ runtime: string; models: Array<{ id: string }> }> }>(
          "GET",
          "/api/pages/options",
        ),
      (options) =>
        options.agents.some(
          (entry) => entry.runtime === runtime && entry.models.some((m) => m.id === model),
        ),
      "the agent in the page options",
      60_000,
    );

    // 1. The plan page, made through the create screen.
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Pages", exact: true }).first().click();
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.getByLabel("What would you like to create?").fill(M3_REQUEST);
    await page.locator("#page-new-project").selectOption(projectId);
    await page.locator("#page-new-agent").selectOption(runtime);
    await page.locator("#page-new-model").selectOption(model);
    if (await page.locator("#page-new-reasoning").count())
      await page.locator("#page-new-reasoning").selectOption("low");
    await screenshot("create-page");
    await page.getByRole("button", { name: "Create page →" }).click();
    const pageId = await until(
      () => api<Array<{ id: string }>>("GET", "/api/pages"),
      (list) => list.length === 1,
      "the page",
      30_000,
    ).then((list) => list[0]!.id);
    const v1 = await time("page v1", () =>
      until(
        () =>
          api<{ page: { status: string }; versions: PageVersion[] }>("GET", `/api/pages/${pageId}`),
        (d) => d.versions.length >= 1 && d.page.status !== "working",
        "page v1",
      ),
    );
    await page.locator(".page-frame").waitFor({ timeout: 60_000 });
    await page.frameLocator(".page-frame").locator("body").waitFor({ timeout: 30_000 });
    const n = v1.versions[0]!.n;
    expect(n).toBe(1);
    const summary = v1.versions[0]!.summary;
    console.log(`[pages m3 ${runtime}] v1 summary ${JSON.stringify(summary)}`);
    await screenshot("v1");

    // What each section gives the lead, read through the same route the dialog uses.
    type Draft = PageDraftResponse;
    const all = await api<Draft>("GET", `/api/pages/${pageId}/versions/1/draft`);
    const sections = all.sections;
    expect(sections.length, "the page has sections").toBeGreaterThanOrEqual(2);
    const sectionText = new Map<string, string>();
    for (const section of sections) {
      const one = await api<Draft>(
        "GET",
        `/api/pages/${pageId}/versions/1/draft?sections=${encodeURIComponent(section.id)}`,
      );
      sectionText.set(section.id, fencedText(one.draft.prompt));
    }
    // Untick the third step's section when the page has one; else the last section.
    const untick =
      sections.find((s) => /\b(step\s*3|3\b|third)/i.test(`${s.title} ${s.id}`)) ??
      sections.at(-1)!;
    const ticked = sections.filter((s) => s.id !== untick.id);
    console.log(
      `[pages m3 ${runtime}] sections ${JSON.stringify(sections.map((s) => `${s.id}: ${s.title}`))}; unticking ${untick.id}`,
    );

    // 2. Work on this → the New task dialog with the page imported, every section ticked.
    await page.getByRole("button", { name: "Work on this →" }).click();
    const sectionsBox = page.locator(".page-sections");
    await sectionsBox.waitFor({ timeout: 30_000 });
    await expect.poll(() => sectionsBox.locator("input:checked").count()).toBe(sections.length);
    await screenshot("dialog-imported");

    // 3. Untick one section (the tick follows once Kith has the narrower draft).
    await sectionsBox.locator(".page-sec", { hasText: untick.title }).locator("input").click();
    await expect
      .poll(() => sectionsBox.locator("input:checked").count(), { timeout: 30_000 })
      .toBe(sections.length - 1);
    await expect
      .poll(() => sectionsBox.locator("input:not(:disabled)").count(), { timeout: 30_000 })
      .toBeGreaterThan(0);
    await screenshot("section-unticked");

    // 4. How it runs: the test model as lead, approval of the plan asked.
    await page.getByRole("button", { name: "Next: How it runs →" }).click();
    await page.getByLabel("Lead agent").selectOption(agent.id);
    const reasoning = page.getByLabel("Reasoning", { exact: true });
    if (await reasoning.locator('option[value="low"]').count()) await reasoning.selectOption("low");
    const approve = page.getByLabel("Ask me to approve any proposed work plan");
    if (!(await approve.isChecked())) await approve.check();
    await screenshot("how-it-runs");

    // 5. Review: the plain-text request without the unticked section, with the others.
    await page.getByRole("button", { name: "Next: Review →" }).click();
    const request = page.locator(".review-request");
    await request.locator("summary").click();
    const requestText = (await request.locator("pre").textContent()) ?? "";
    console.log(`[pages m3 ${runtime}] request as the lead gets it:\n${requestText}`);
    const inFence = fencedText(requestText);
    expect(inFence, "the request holds one whole page-text block").not.toBe("");
    expect(inFence).not.toContain(`{#${untick.id}}`);
    for (const section of ticked) expect(inFence).toContain(sectionText.get(section.id)!);
    // Kith's own lines, outside the page text: the parts included, then the part left out.
    expect(requestText.startsWith("Work on these parts of the page: ")).toBe(true);
    expect(requestText.trimEnd().split("\n").at(-1)).toMatch(
      new RegExp(
        `^The user left out these parts of the page; do not plan work for them: .*\\(#${untick.id}\\)\\.$`,
      ),
    );
    expect(await page.locator(".review-page-line").textContent()).toContain(
      `${ticked.length} of ${sections.length} sections`,
    );
    await screenshot("review");

    // 6. Create, starting the lead now.
    const startNow = page.locator(".start-now input");
    if ((await startNow.isChecked()) !== lead) await startNow.setChecked(lead);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    const taskId = await until(
      () => api<Array<{ id: string }>>("GET", `/api/tasks?projectId=${projectId}`),
      (list) => list.length === 1,
      "the task",
      30_000,
    ).then((list) => list[0]!.id);
    const link = await api<{ pageId: string; version: number; sections: string[] | "all" }>(
      "GET",
      `/api/tasks/${taskId}/page`,
    );
    expect(link).toMatchObject({ pageId, version: 1, sections: ticked.map((s) => s.id) });

    type Ctx = {
      task: { status: string };
      lead: {
        run: { phase: string };
        needs?: Array<{ kind: string }>;
        pendingDecision: { decision: { plan?: LeadStep[]; summary?: string } | null } | null;
        workflow: { plan: LeadStep[] } | null;
      } | null;
    };
    const taskContext = () => api<Ctx>("GET", `/api/tasks/${taskId}/context`);
    let plan: LeadStep[] = [];
    let stepForUnticked: string[] = [];
    const started = Date.now();
    if (lead) {
      // 7. The lead's proposed plan: Approve plan.
      // A question first (the page's open questions, say) is answered once from the Chat.
      let answered = false;
      const proposed = await time("plan", async () => {
        for (;;) {
          const ctx = await until(taskContext, () => true, "the task", 30_000);
          const phase = ctx.lead?.run.phase;
          if (phase === "failed" || phase === "cancelled")
            throw new Error(`The lead ended as ${phase}`);
          if (ctx.lead?.pendingDecision?.decision?.plan?.length) return ctx;
          const asks = (ctx.lead?.needs ?? []).filter((need) => need.kind !== "plan");
          if (asks.length && !answered) {
            answered = true;
            findings.push(`the lead asked first: ${JSON.stringify(asks).slice(0, 400)}`);
            await screenshot("lead-asks");
            const composer = page.getByPlaceholder(/Send follow-up instructions/);
            await composer.fill("Decide these yourself and propose the plan.");
            await page.getByRole("button", { name: "Send", exact: true }).click();
          }
          if (Date.now() - started > TURN_MS * 2) throw new Error("Timed out waiting for the plan");
          await sleep(2000);
        }
      });
      plan = proposed.lead!.pendingDecision!.decision!.plan!;
      console.log(`[pages m3 ${runtime}] proposed plan ${JSON.stringify(plan, null, 1)}`);
      const approveButton = page.getByRole("button", { name: "Approve plan" }).first();
      await approveButton.waitFor({ timeout: 60_000 });
      await screenshot("plan-proposed");

      // The plan carries the ticked sections' specific values, and nothing only the unticked
      // section said.
      const planText = plan
        .map((step) => `${step.title}\n${step.details ?? ""}\n${(step.scope ?? []).join(" ")}`)
        .join("\n")
        .toLowerCase();
      const known = words(
        [
          M3_REQUEST,
          execFileSync("git", ["show", "HEAD:cli.py"], { cwd: project, encoding: "utf8" }),
          execFileSync("git", ["show", "HEAD:README.md"], { cwd: project, encoding: "utf8" }),
        ].join("\n"),
      );
      const tickedWords = words(ticked.map((s) => sectionText.get(s.id)).join("\n"));
      const carried = [...tickedWords].filter((w) => !known.has(w) && planText.includes(w));
      const elsewhere = words(
        [
          summary.summary,
          summary.title,
          ...ticked.map((s) => sectionText.get(s.id)),
          ...(summary.doneWhen ?? []).map((item) => item.text),
          ...(summary.openQuestions ?? []).map((item) => item.text),
        ].join("\n"),
      );
      const onlyUnticked = [...words(sectionText.get(untick.id) ?? "")].filter(
        (w) => !elsewhere.has(w) && !known.has(w),
      );
      const leaked = onlyUnticked.filter((w) => planText.includes(w));
      console.log(
        `[pages m3 ${runtime}] values carried ${JSON.stringify(carried)}; only in the unticked section ${JSON.stringify(onlyUnticked)}; of those in the plan ${JSON.stringify(leaked)}`,
      );
      expect(carried.length, "the plan names values from the ticked sections").toBeGreaterThan(0);
      if (leaked.length)
        findings.push(
          `the plan uses words only the unticked section had: ${leaked.join(", ")} (the lead may have planned it from the repository or the summary)`,
        );
      const tagged = plan.filter((step) => step.pageSection);
      console.log(
        `[pages m3 ${runtime}] steps with a page section: ${JSON.stringify(tagged.map((s) => `${s.title} → ${s.pageSection}`))}`,
      );
      if (!tagged.length) findings.push("no step names a page section (pageSection)");
      for (const step of tagged)
        if (step.pageSection === untick.id)
          findings.push(`step "${step.title}" names the unticked section ${untick.id}`);
      // A step for the unticked section: its title shares most of the section's own words
      // ("Step 3: Test and document" → test, document). Recorded, not failed.
      const own = [
        ...words(untick.title.replace(/^\s*step\s*\d+\s*[:—–-]?\s*/i, "")),
        ...(untick.title.toLowerCase().match(/\b[a-z]{4,}\b/g) ?? []),
      ].filter((w, i, list) => w !== "step" && list.indexOf(w) === i);
      stepForUnticked = plan
        .filter((step) => {
          const title = step.title.toLowerCase();
          const hits = own.filter((w) => title.includes(w)).length;
          return own.length > 0 && hits * 2 >= own.length;
        })
        .map((step) => step.title);
      console.log(
        `[pages m3 ${runtime}] words of the unticked section's title ${JSON.stringify(own)}; steps that match ${JSON.stringify(stepForUnticked)}`,
      );
      if (stepForUnticked.length)
        findings.push(
          `the plan has a step for the unticked section: ${stepForUnticked.join("; ")}`,
        );
    }
    // 8. The task page says where it started, with Open page.
    const origin = page.locator(".task-page-origin");
    await origin.waitFor({ timeout: 30_000 });
    expect(await origin.textContent()).toMatch(/Started from page “.+” v1/);
    expect(await origin.getByRole("button", { name: /Open page/ }).count()).toBe(1);

    if (lead) {
      // 9. Approve the plan, then stop the task (the job itself is not run).
      await page.getByRole("button", { name: "Approve plan" }).first().click();
      await until(
        taskContext,
        (ctx) => !ctx.lead?.pendingDecision,
        "the plan to be approved",
        60_000,
      );
      await screenshot("plan-approved");
    }
    acceptDialogs = true;
    await page.getByLabel("Task actions").click();
    await page.getByRole("button", { name: "Cancel task" }).click();
    await until(
      taskContext,
      (ctx) => ctx.task.status === "cancelled" && (!ctx.lead || ctx.lead.run.phase === "cancelled"),
      "the task to stop",
      60_000,
    );
    acceptDialogs = false;
    await page.keyboard.press("Escape");
    // The screen follows: the lead shows as cancelled.
    await page
      .locator(".panel", { hasText: "Lead agent · Cancelled" })
      .first()
      .waitFor({ timeout: 30_000 })
      .catch(() => findings.push("the task page still showed the lead working 30 s after Cancel"));
    await screenshot("cancelled");

    // 10. Open page: back to the page version the task started from.
    await page
      .locator(".task-page-origin")
      .getByRole("button", { name: /Open page/ })
      .click();
    await page.locator(".page-frame").waitFor({ timeout: 30_000 });
    await screenshot("open-page");

    console.log(
      `[pages m3 ${runtime}] summary ${JSON.stringify({
        timings,
        sections: sections.map((s) => s.id),
        unticked: untick.id,
        stepForUnticked,
        plan: plan.map(
          (step) => `${step.title}${step.pageSection ? ` [${step.pageSection}]` : ""}`,
        ),
        findings,
      })}`,
    );
  } catch (error) {
    // What the screen showed when the run stopped.
    await screenshot("failed").catch(() => {});
    throw error;
  } finally {
    await context.close();
    await app.shutdown();
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Pages M5: Plotly added from Settings → Pages → Libraries, a Plotly chart page, its card
// preview, highlighted changes, and a running task that gets the page's changes.
// Screenshots: docs/screenshots/pages-m5-<runtime>-*.

describe.runIf(process.env.KITH_LIVE === "1" && scenario("m5"))(
  "Pages M5 end to end with a real agent",
  () => {
    let browser: Browser;
    let webDistDir: string;
    let webDir: string;

    beforeAll(async () => {
      browser = await chromium.launch();
      webDir = mkdtempSync(join(tmpdir(), "kith-pages-m5-web-"));
      webDistDir = join(webDir, "web");
      buildWeb(webDistDir);
      mkdirSync(SHOTS, { recursive: true });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      if (webDir) rmSync(webDir, { recursive: true, force: true });
    });

    it.each(RUNS)(
      "$runtime ($model): Plotly from Settings, card preview, changes, a running task gets them",
      (run) => pagesM5EndToEnd({ browser, webDistDir, ...run }),
      60 * 60_000,
    );
  },
);

const M5_REQUEST =
  "A one-page plan to add CSV export to cli.py, each step in its own section: Read rows (2 hours), Write CSV (3 hours), Test (1 hour). Add a Plotly bar chart (a bar trace) of the hours per step.";
const M5_CHANGE =
  "Change the Write CSV step's estimate from 3 hours to 5 hours, in its section and in the chart.";
/** The value the third version brings, looked for in what the lead says after the changes. */
const M5_VALUE = "--to-spreadsheet";
const M5_CHANGE_V3 = `In the Write CSV step's section, say the new command-line option is named ${M5_VALUE}.`;

/**
 * Pages M5 through Kith's screen with real agents: Plotly added from Available (a real npm
 * download through Kith's route), a Plotly chart page, the card's preview picture, a change and
 * "Show changes since v1", then a task started from v1 that gets the page's v3 changes.
 */
export async function pagesM5EndToEnd({
  browser,
  webDistDir,
  runtime,
  model,
  shots = SHOTS,
}: {
  browser: Browser;
  webDistDir: string;
  runtime: "codex" | "claude";
  model: string;
  shots?: string;
}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `kith-pages-m5-${runtime}-`));
  const project = makeProject(dir);
  const port = await sparePort();
  const pagesPort = await sparePort();
  const base = `http://127.0.0.1:${port}`;
  const findings: string[] = [];
  const timings: Record<string, number> = {};
  let shot = 0;
  const app: App = await createApp({
    dataDir: join(dir, "data"),
    projectsRoot: dir,
    port,
    pagesPort,
    webDistDir,
    defaultMemoryReserveMb: 0,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  let acceptDialogs = false;
  page.on("dialog", (dialog) => void (acceptDialogs ? dialog.accept() : dialog.dismiss()));

  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
    return value as T;
  };
  /** Also appended to KITH_LIVE_LOG when set (vitest may hide a passing test's console). */
  const log = (text: string) => {
    console.log(`[pages m5 ${runtime}] ${text}`);
    if (process.env.KITH_LIVE_LOG)
      appendFileSync(process.env.KITH_LIVE_LOG, `[pages m5 ${runtime}] ${text}\n`);
  };
  const screenshot = async (step: string) => {
    shot += 1;
    const file = join(shots, `pages-m5-${runtime}-${String(shot).padStart(2, "0")}-${step}.png`);
    await page.screenshot({ path: file });
    log(`screenshot ${file}`);
  };
  const time = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    const value = await work();
    timings[what] = Math.round((Date.now() - started) / 1000);
    return value;
  };
  /** Opens a view by its link (a fresh load: the app reads the link once). */
  const open = (hash: string) => page.goto(`${base}/?at=${Date.now()}#${hash}`);
  type Detail = { page: { status: string; title: string }; versions: PageVersion[] };
  const detail = (pageId: string) => api<Detail>("GET", `/api/pages/${pageId}`);
  const messages = (pageId: string) =>
    api<PageMessage[]>("GET", `/api/pages/${pageId}/messages?limit=200`);
  /** The page's turns are over: not working, nothing queued or being read. */
  const settled = async (pageId: string) => {
    const quiet = await until(
      async () => ({ d: await detail(pageId), m: await messages(pageId) }),
      ({ d, m }) =>
        d.page.status !== "working" &&
        !m.some((x) => x.status === "queued" || x.status === "reading" || x.status === "streaming"),
      "the page's turn",
    );
    return quiet.d;
  };
  /** A new version after `before`, once the turn is over. */
  const nextVersion = async (pageId: string, before: number, what: string) =>
    time(what, async () => {
      await until(
        () => detail(pageId),
        (d) => d.versions.length > before,
        what,
      );
      return settled(pageId);
    });
  const frame = () => page.frameLocator(".page-frame");
  /** What the frame shows of Plotly: its global, its plots and their SVG bars. */
  const plotly = () =>
    frame()
      .locator("html")
      .evaluate(() => ({
        global: typeof (window as unknown as { Plotly?: unknown }).Plotly,
        plots: document.querySelectorAll(".js-plotly-plot").length,
        svgs: document.querySelectorAll(".js-plotly-plot svg.main-svg").length,
        bars: document.querySelectorAll(".js-plotly-plot .bars path, .js-plotly-plot .point path")
          .length,
        text: Array.from(document.querySelectorAll(".js-plotly-plot text"))
          .map((node) => node.textContent ?? "")
          .join(" ")
          .slice(0, 400),
      }));

  try {
    await api("PATCH", "/api/settings/providers", { enabled: ["codex", "claude"] });
    const imported = await api<{ project: { id: string } }>("POST", "/api/projects", {
      mode: "import",
      path: project,
    });
    const projectId = imported.project.id;
    const agent = await api<{ id: string }>("POST", `/api/projects/${projectId}/agents`, {
      name: `Live ${runtime}`,
      runtime,
      model,
      reasoningEffort: "low",
      enabled: true,
      isDefault: true,
    });
    for (const other of await api<Array<{ id: string }>>(
      "GET",
      `/api/projects/${projectId}/agents`,
    ))
      if (other.id !== agent.id)
        await api("PATCH", `/api/projects/${projectId}/agents/${other.id}`, { enabled: false });
    await until(
      () =>
        api<{ agents: Array<{ runtime: string; models: Array<{ id: string }> }> }>(
          "GET",
          "/api/pages/options",
        ),
      (options) =>
        options.agents.some(
          (entry) => entry.runtime === runtime && entry.models.some((m) => m.id === model),
        ),
      "the agent in the page options",
      60_000,
    );

    // 1. Settings → Pages → Libraries: Add Plotly from Available (Kith's server downloads it).
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    await page.getByRole("tab", { name: "Pages" }).click();
    const plotlyRow = page.locator('li[data-library="plotly"]');
    await plotlyRow.waitFor({ timeout: 30_000 });
    await screenshot("libraries-available");
    await time("plotly download", async () => {
      await plotlyRow.getByRole("button", { name: "Add", exact: true }).click();
      await page
        .locator('li[data-library="plotly"]')
        .getByLabel("Plotly on")
        .waitFor({ timeout: 5 * 60_000 });
    });
    const libraries = await api<
      Array<{
        id: string;
        source: string;
        version: string | null;
        enabled: boolean;
        files: Array<{ file: string; bytes: number; sha256: string }>;
      }>
    >("GET", "/api/pages/libraries");
    const plotlyInfo = libraries.find((library) => library.id === "plotly")!;
    log(`plotly ${JSON.stringify(plotlyInfo)}`);
    expect(plotlyInfo).toMatchObject({ source: "npm", enabled: true });
    expect(plotlyInfo.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(plotlyInfo.files.map((f) => f.file)).toEqual(["plotly.min.js"]);
    expect(plotlyInfo.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    await page.locator('li[data-library="plotly"]').scrollIntoViewIfNeeded();
    await screenshot("plotly-added");

    // 2. A Plotly chart page through the create screen; v1 draws its bars.
    await page.getByRole("button", { name: "Pages", exact: true }).first().click();
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.getByLabel("What would you like to create?").fill(M5_REQUEST);
    await page.locator("#page-new-project").selectOption(projectId);
    await page.locator("#page-new-agent").selectOption(runtime);
    await page.locator("#page-new-model").selectOption(model);
    if (await page.locator("#page-new-reasoning").count())
      await page.locator("#page-new-reasoning").selectOption("low");
    await screenshot("create-page");
    await page.getByRole("button", { name: "Create page →" }).click();
    const pageId = await until(
      () => api<Array<{ id: string }>>("GET", "/api/pages"),
      (list) => list.length === 1,
      "the page",
      30_000,
    ).then((list) => list[0]!.id);
    const v1 = await nextVersion(pageId, 0, "page v1");
    expect(v1.versions[0]!.n).toBe(1);
    await page.locator(".page-frame").waitFor({ timeout: 60_000 });
    const drawn = await until(
      plotly,
      (p) => p.global !== "undefined" && p.svgs > 0,
      "the Plotly chart",
      60_000,
    );
    log(`v1 plotly ${JSON.stringify(drawn)}`);
    expect(drawn.plots).toBeGreaterThan(0);
    if (drawn.bars === 0) findings.push("v1's Plotly chart has no bar paths");
    // A script error is reported by the frame and stored on the version.
    await sleep(3000);
    const v1Stored = (await detail(pageId)).versions[0]!;
    expect(v1Stored.scriptError).toBeNull();
    expect(await page.locator(".page-error-notice").count()).toBe(0);
    await frame().locator(".js-plotly-plot").first().scrollIntoViewIfNeeded();
    await screenshot("v1-plotly");

    // 3. The Pages list: the card shows the newest version's preview picture.
    await page.getByRole("button", { name: "← Pages" }).click();
    const preview = page.locator("img.pages-card-preview").first();
    await preview.waitFor({ timeout: 30_000 });
    await expect
      .poll(() => preview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBeGreaterThan(0);
    const previewSrc = await preview.evaluate((img: HTMLImageElement) => img.src);
    const previewResponse = await fetch(previewSrc);
    expect(previewResponse.status).toBe(200);
    expect(previewResponse.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
    log(`preview ${previewSrc} ${previewResponse.headers.get("content-type")}`);
    await screenshot("card-preview");

    // 4. A change in one section → v2; "Show changes since v1" shows what was taken and added.
    await open(`page/${pageId}`);
    const composer = page.locator(".page-view-chat textarea");
    await composer.waitFor({ timeout: 30_000 });
    await composer.fill(M5_CHANGE);
    await composer.press("Enter");
    const v2 = await nextVersion(pageId, 1, "page v2");
    const n2 = v2.versions.at(-1)!.n;
    log(`v${n2} changes ${JSON.stringify(v2.versions.at(-1)!.changes)}`);
    await expect
      .poll(() => page.locator(".page-version-picker").inputValue(), { timeout: 30_000 })
      .toBe(String(n2));
    await page.getByRole("button", { name: `Show changes since v${n2 - 1}` }).click();
    const panel = page.locator(".page-changes");
    await panel.waitFor({ timeout: 30_000 });
    const changes = await panel.evaluate((node) => ({
      sections: Array.from(node.querySelectorAll(".page-changes-title")).map(
        (title) => title.textContent ?? "",
      ),
      ins: Array.from(node.querySelectorAll("ins")).map((n) => n.textContent ?? ""),
      del: Array.from(node.querySelectorAll("del")).map((n) => n.textContent ?? ""),
    }));
    log(`changes view ${JSON.stringify(changes)}`);
    expect(changes.sections.length).toBeGreaterThan(0);
    expect(changes.ins.length).toBeGreaterThan(0);
    expect(changes.del.length).toBeGreaterThan(0);
    expect(changes.ins.join(" ")).toMatch(/5/);
    expect(changes.del.join(" ")).toMatch(/3/);
    if (!changes.sections.some((title) => /write/i.test(title)))
      findings.push(`no changed section is the Write CSV step: ${changes.sections.join("; ")}`);
    await screenshot("changes-since-v1");
    await panel.getByRole("button", { name: "Close" }).click();

    // 5. Work on this from v1 → a task with the lead started, plan approval asked.
    await page.locator(".page-version-picker").selectOption("1");
    await page.getByRole("button", { name: "Work on this →" }).click();
    await page.locator(".page-sections").waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: "Next: How it runs →" }).click();
    await page.getByLabel("Lead agent").selectOption(agent.id);
    const reasoning = page.getByLabel("Reasoning", { exact: true });
    if (await reasoning.locator('option[value="low"]').count()) await reasoning.selectOption("low");
    const approve = page.getByLabel("Ask me to approve any proposed work plan");
    if (!(await approve.isChecked())) await approve.check();
    await page.getByRole("button", { name: "Next: Review →" }).click();
    const startNow = page.locator(".start-now input");
    if (!(await startNow.isChecked())) await startNow.setChecked(true);
    await screenshot("task-review");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    const taskId = await until(
      () => api<Array<{ id: string }>>("GET", `/api/tasks?projectId=${projectId}`),
      (list) => list.length === 1,
      "the task",
      30_000,
    ).then((list) => list[0]!.id);
    expect(await api("GET", `/api/tasks/${taskId}/page`)).toMatchObject({ pageId, version: 1 });

    // While the lead plans: the page changes again (v3).
    await open(`page/${pageId}`);
    await composer.waitFor({ timeout: 30_000 });
    await composer.fill(M5_CHANGE_V3);
    await composer.press("Enter");

    type Ctx = {
      task: { status: string; title: string };
      lead: {
        run: { phase: string };
        needs?: Array<{ kind: string }>;
        pendingDecision: { decision: { plan?: LeadStep[] } | null } | null;
        workflow: { plan: LeadStep[] } | null;
      } | null;
    };
    const taskContext = () => api<Ctx>("GET", `/api/tasks/${taskId}/context`);
    // The lead's plan, approved from the task page (a question first is answered once).
    let answered = false;
    const started = Date.now();
    await time("plan", async () => {
      for (;;) {
        const ctx = await until(taskContext, () => true, "the task", 30_000);
        const phase = ctx.lead?.run.phase;
        if (phase === "failed" || phase === "cancelled")
          throw new Error(`The lead ended as ${phase}`);
        if (ctx.lead?.pendingDecision?.decision?.plan?.length) return ctx;
        const asks = (
          (await api<Record<string, Array<{ kind: string }>>>("GET", "/api/lead/needs"))[taskId] ??
          []
        ).filter((need) => need.kind !== "plan");
        if (asks.length && !answered) {
          answered = true;
          findings.push(`the lead asked first: ${JSON.stringify(asks).slice(0, 400)}`);
          await api("POST", `/api/lead/tasks/${taskId}/messages`, {
            text: "Decide these yourself and propose the plan.",
          });
        }
        if (Date.now() - started > TURN_MS * 2) throw new Error("Timed out waiting for the plan");
        await sleep(2000);
      }
    });
    await open(`task/${taskId}`);
    const approveButton = page.getByRole("button", { name: "Approve plan" }).first();
    await approveButton.waitFor({ timeout: 60_000 });
    await screenshot("plan-proposed");
    await approveButton.click();
    await until(
      taskContext,
      (ctx) => !ctx.lead?.pendingDecision,
      "the plan to be approved",
      60_000,
    );

    // v3 is out: the page view says a running task uses v1, and sends the changes on request.
    const v3 = await nextVersion(pageId, 2, "page v3");
    const n3 = v3.versions.at(-1)!.n;
    log(`v${n3} changes ${JSON.stringify(v3.versions.at(-1)!.changes)}`);
    const behind = await api<{ tasksBehind: Array<{ taskId: string; version: number }> }>(
      "GET",
      `/api/pages/${pageId}/tasks-behind`,
    );
    expect(behind.tasksBehind).toMatchObject([{ taskId, version: 1 }]);
    await open(`page/${pageId}`);
    const strip = page.locator(".page-task-behind").first();
    await strip.waitFor({ timeout: 30_000 });
    const stripText = (await strip.textContent()) ?? "";
    log(`strip ${JSON.stringify(stripText)}`);
    expect(stripText).toContain("A running task uses v1");
    expect(stripText).toContain(`v1 → v${n3}`);
    await screenshot("task-uses-v1");
    const watermark = (
      await api<Array<{ id: number }>>("GET", `/api/lead/tasks/${taskId}/history`)
    ).reduce((most, row) => Math.max(most, row.id), 0);
    const ctxBefore = await taskContext();
    if (["done", "cancelled", "failed"].includes(ctxBefore.task.status))
      throw new Error(`The task ended (${ctxBefore.task.status}) before the changes were sent`);
    await strip.getByRole("button", { name: "Send the changes to the task" }).click();
    await page
      .getByText(/^Sent to /)
      .first()
      .waitFor({ timeout: 30_000 });
    expect(await api("GET", `/api/tasks/${taskId}/page`)).toMatchObject({ version: n3 });
    await screenshot("changes-sent");

    // The task's Chat has the framed message.
    await page.getByRole("button", { name: "Open task ↗" }).click();
    const framed = page.getByText(new RegExp(`changed from v1 to v${n3}`)).first();
    await framed.waitFor({ timeout: 30_000 });
    await framed.scrollIntoViewIfNeeded();
    await screenshot("task-chat-changes");

    // The lead's next turn: the changed value in what it says or plans (not the message itself).
    // The lead reads a message queued while a step runs when that step ends, so the user's part
    // is played meanwhile: a command or question asked is allowed for this task / answered.
    const answeredNeeds = new Set<string>();
    let lastSeen: unknown = null;
    const reaction = await time("lead reaction", () =>
      until(
        async () => {
          const rows: Array<{ id: number; kind: string; payload: unknown }> = [];
          for (let after = watermark; ; ) {
            const batch = await api<Array<{ id: number; kind: string; payload: unknown }>>(
              "GET",
              `/api/lead/tasks/${taskId}/history?after=${after}`,
            );
            rows.push(...batch);
            if (batch.length < 100) break;
            after = batch.at(-1)!.id;
          }
          const own = rows.filter((row) => !JSON.stringify(row).includes("KITH PAGE TEXT"));
          const hit = own.find((row) => JSON.stringify(row.payload).includes(M5_VALUE));
          const ctx = await taskContext();
          const needs =
            (
              await api<
                Record<
                  string,
                  Array<{
                    id: string;
                    kind: string;
                    topic?: string;
                    title: string;
                    actions: Array<{ id: string }>;
                  }>
                >
              >("GET", "/api/lead/needs")
            )[taskId] ?? [];
          for (const need of needs) {
            if (answeredNeeds.has(need.id)) continue;
            // For this task where offered (a command's "always" is "Allow for this task"),
            // else once.
            const ids =
              need.kind === "permission" && need.topic !== "internet"
                ? ["allow_task", "task", "always", "once", "allow_once"]
                : need.kind === "question"
                  ? ["answer"]
                  : [];
            const action = ids
              .map((id) => need.actions.find((a) => a.id === id))
              .find((a) => a !== undefined);
            if (!action) continue;
            answeredNeeds.add(need.id);
            findings.push(
              `answered ${need.kind} "${(need.title ?? "").slice(0, 120)}" with ${action.id}`,
            );
            await api("POST", `/api/lead/tasks/${taskId}/needs/${encodeURIComponent(need.id)}`, {
              action: action.id,
              ...(action.id === "answer" ? { text: "Decide this yourself." } : {}),
            }).catch((error: Error) => findings.push(`answer failed: ${error.message}`));
          }
          const plan = JSON.stringify(ctx.lead?.workflow?.plan ?? []);
          lastSeen = {
            kinds: [...new Set(own.map((row) => row.kind))],
            status: ctx.task.status,
            phase: ctx.lead?.run.phase,
            needs: needs.map((need) => `${need.kind}: ${need.title}`),
          };
          return {
            hit: hit ? { kind: hit.kind, text: JSON.stringify(hit.payload).slice(0, 600) } : null,
            inPlan: plan.includes(M5_VALUE),
            kinds: [...new Set(own.map((row) => row.kind))],
            status: ctx.task.status,
            phase: ctx.lead?.run.phase,
          };
        },
        (value) =>
          value.hit !== null ||
          value.inPlan ||
          ["done", "failed", "cancelled"].includes(value.status),
        "the lead to react",
        TURN_MS * 2,
      ).catch((error: Error) => ({ error: error.message, lastSeen })),
    );
    log(`lead reaction ${JSON.stringify(reaction)}`);
    if ("error" in reaction || (!reaction.hit && !reaction.inPlan))
      findings.push(
        `observation: the lead did not name ${M5_VALUE} within ${(TURN_MS * 2) / 60_000} min (${JSON.stringify(reaction).slice(0, 400)})`,
      );
    await page.reload();
    await page
      .getByText(new RegExp(`changed from v1 to v${n3}`))
      .first()
      .waitFor({ timeout: 30_000 });
    await page.mouse.wheel(0, 4000);
    await screenshot("lead-reacts");

    // Stop the task (the job itself is not run to the end).
    acceptDialogs = true;
    await page.getByLabel("Task actions").click();
    await page.getByRole("button", { name: "Cancel task" }).click();
    await until(
      taskContext,
      (ctx) => ctx.task.status === "cancelled" && (!ctx.lead || ctx.lead.run.phase === "cancelled"),
      "the task to stop",
      60_000,
    );
    acceptDialogs = false;
    await page.keyboard.press("Escape");
    await screenshot("cancelled");

    log(
      `summary ${JSON.stringify({
        timings,
        plotly: `${plotlyInfo.version} ${plotlyInfo.files[0]!.bytes} bytes`,
        versions: v3.versions.map((v) => `v${v.n} ${v.whatChanged}`),
        reaction,
        findings,
      })}`,
    );
  } catch (error) {
    await screenshot("failed").catch(() => {});
    throw error;
  } finally {
    await context.close();
    await app.shutdown();
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

// Pages M4: a task makes a page. Screenshots: docs/screenshots/pages-m4-<runtime>-*.

describe.runIf(process.env.KITH_LIVE === "1" && scenario("m4"))(
  "Pages M4 end to end with a real agent",
  () => {
    let browser: Browser;
    let webDistDir: string;
    let webDir: string;

    beforeAll(async () => {
      browser = await chromium.launch();
      webDir = mkdtempSync(join(tmpdir(), "kith-pages-m4-web-"));
      webDistDir = join(webDir, "web");
      buildWeb(webDistDir);
      mkdirSync(SHOTS, { recursive: true });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      if (webDir) rmSync(webDir, { recursive: true, force: true });
    });

    it.each(RUNS)(
      "$runtime ($model): a task makes a results page; a comment on a row goes to the lead",
      (run) => tasksToPagesEndToEnd({ browser, webDistDir, ...run }),
      60 * 60_000,
    );
  },
);

const M4_TITLE = "Results page for cli.py's options";
const M4_PROMPT =
  "Make a results page summarising cli.py's options as a table: one row per option with its name, default and help text.";
const M4_COMMENT = "add a column with the option's type";
/** The options of M4's cli.py, as their names appear on a page. */
const M4_OPTIONS = ["--limit", "--delimiter", "--columns", "--no-header", "--format"];

/** A Python CLI with five argparse options, in its own Git repository. */
function makeOptionsProject(dir: string): string {
  const project = join(dir, "csvtool");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "cli.py"),
    `"""Print the rows of a CSV file."""
import argparse
import csv


def main() -> None:
    parser = argparse.ArgumentParser(description="Print the rows of a CSV file.")
    parser.add_argument("path", help="the CSV file to read")
    parser.add_argument("--limit", type=int, default=0, help="print at most this many rows (0: all)")
    parser.add_argument("--delimiter", default=",", help="the character between fields")
    parser.add_argument("--columns", default=None, help="comma-separated column names to keep")
    parser.add_argument("--no-header", action="store_true", help="the file has no header row")
    parser.add_argument(
        "--format", choices=["table", "csv", "json"], default="table", help="how to print the rows"
    )
    args = parser.parse_args()
    with open(args.path, newline="", encoding="utf-8") as handle:
        for index, row in enumerate(csv.reader(handle, delimiter=args.delimiter)):
            if args.limit and index >= args.limit:
                break
            print(" | ".join(row))


if __name__ == "__main__":
    main()
`,
  );
  writeFileSync(join(project, "README.md"), "# csvtool\n\n`python cli.py people.csv`\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  return project;
}

/** A page's tables as text (tags removed, lower case), and its header cells. */
function tablesOf(html: string): { text: string; headers: string[] } {
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) ?? [];
  const strip = (part: string) =>
    part
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&#45;|&#x2d;/gi, "-")
      .replace(/\s+/g, " ")
      .trim();
  return {
    text: tables.map(strip).join("\n").toLowerCase(),
    headers: tables.flatMap((table) =>
      (table.match(/<th[\s>][\s\S]*?<\/th>/gi) ?? []).map((cell) => strip(cell).toLowerCase()),
    ),
  };
}

/**
 * A task that makes a page (Pages M4), against a real app with real agents: the task is created
 * with plan approval asked, the plan approved in the screen; the lead (or its worker) writes
 * `.kith/pages/<name>.html` and calls submit_page. The page shows in the task's Pages tab, a card
 * in its Chat and the Pages list ("from task …"); a comment on one table row from the Pages tab
 * goes to the lead, which makes v2 or answers in the Chat. The task is cancelled at the end.
 */
export async function tasksToPagesEndToEnd({
  browser,
  webDistDir,
  runtime,
  model,
  shots = SHOTS,
}: {
  browser: Browser;
  webDistDir: string;
  runtime: "codex" | "claude";
  model: string;
  shots?: string;
}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `kith-pages-m4-${runtime}-`));
  const project = makeOptionsProject(dir);
  const port = await sparePort();
  const pagesPort = await sparePort();
  const base = `http://127.0.0.1:${port}`;
  const findings: string[] = [];
  const timings: Record<string, number> = {};
  const log = (line: string) => console.log(`[pages m4 ${runtime}] ${line}`);
  let shot = 0;
  let failed = false;
  const app: App = await createApp({
    dataDir: join(dir, "data"),
    projectsRoot: dir,
    port,
    pagesPort,
    webDistDir,
    defaultMemoryReserveMb: 0,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  let acceptDialogs = false;
  page.on("dialog", (dialog) => void (acceptDialogs ? dialog.accept() : dialog.dismiss()));

  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
    return value as T;
  };
  const screenshot = async (step: string) => {
    shot += 1;
    const file = join(shots, `pages-m4-${runtime}-${String(shot).padStart(2, "0")}-${step}.png`);
    await page.screenshot({ path: file });
    log(`screenshot ${file}`);
  };
  const time = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    const value = await work();
    timings[what] = Math.round((Date.now() - started) / 1000);
    return value;
  };
  let taskId = "";
  /** The task's Chat as Kith stores it: who said what, briefly. */
  const transcript = () =>
    app.coordinator.transcript.list(taskId).map((m) => ({
      at: m.createdAt,
      role: m.role,
      kind: m.kind,
      agent: m.agentName,
      text: m.text.slice(0, 600),
    }));

  type Ctx = {
    task: { status: string; title: string };
    lead: {
      run: { phase: string; generation: number; revision: number };
      needs?: Array<{ kind: string; id?: string }>;
      pendingDecision: {
        id?: string;
        decisionId?: string;
        decision: { plan?: LeadStep[]; summary?: string } | null;
      } | null;
      workflow: { plan: LeadStep[] } | null;
    } | null;
  };
  type Made = {
    made: Array<{ id: string; title: string; latestVersion: number | null; stepId: string | null }>;
  };
  const taskContext = () => api<Ctx>("GET", `/api/tasks/${taskId}/context`);
  const made = () => api<Made>("GET", `/api/tasks/${taskId}/pages`).then((list) => list.made);
  /** Waits for `ok`, answering the lead's questions once and stopping on a failed lead. */
  /**
   * Waits for `ok`: approves a revised plan in the screen, answers the lead's question once from
   * the Chat, and stops on a failed lead or (`idleEnds`) when the lead has nothing left to do.
   */
  const follow = async <T>(
    read: () => Promise<T>,
    ok: (value: T) => boolean,
    what: string,
    idleEnds = false,
  ) => {
    const started = Date.now();
    let answered = false;
    for (;;) {
      const value = await read().catch(() => undefined);
      if (value !== undefined && ok(value)) return value;
      const ctx = await taskContext().catch(() => null);
      const phase = ctx?.lead?.run.phase;
      if (phase === "failed" || phase === "cancelled")
        throw new Error(`The lead ended as ${phase} while waiting for ${what}`);
      if (idleEnds && phase === "awaiting_review" && !app.coordinator.isActive(taskId)) {
        await sleep(3000);
        const again = await read().catch(() => undefined);
        if (again !== undefined && ok(again)) return again;
        throw new Error(`The task finished its work without ${what}`);
      }
      if (ctx?.lead?.pendingDecision?.decision?.plan?.length) {
        const plan = ctx.lead.pendingDecision.decision.plan;
        findings.push(
          `waiting for ${what}, the lead proposed a plan: ${plan.map((s) => s.title).join("; ")}`,
        );
        await page.getByRole("tab", { name: /Chat/ }).click();
        await screenshot("plan-revised");
        // The lead may still be revising its proposal: Kith then refuses the stale approval
        // ("Approval does not match the pending work revision.") and the user clicks again.
        for (let attempt = 1; ; attempt += 1) {
          await page.getByRole("button", { name: "Approve plan" }).first().click();
          const approved = await until(
            taskContext,
            (c) => !c.lead?.pendingDecision,
            "the plan approved",
            15_000,
          ).then(
            () => true,
            () => false,
          );
          if (approved) break;
          if (attempt === 4) throw new Error("The revised plan could not be approved");
          findings.push(`Approve plan refused on try ${attempt}; clicked again`);
        }
      }
      const asks = (ctx?.lead?.needs ?? []).filter((need) => need.kind === "question");
      if (asks.length && !answered) {
        answered = true;
        findings.push(`waiting for ${what}, the lead asked: ${JSON.stringify(asks).slice(0, 400)}`);
        await page.getByRole("tab", { name: /Chat/ }).click();
        await screenshot("lead-asks");
        const composer = page.getByPlaceholder(/Message the lead|Send follow-up instructions/);
        await composer.fill("Decide this yourself and continue.");
        await page.getByRole("button", { name: "Send", exact: true }).click();
      }
      if (Date.now() - started > TURN_MS * 2) throw new Error(`Timed out waiting for ${what}`);
      await sleep(2000);
    }
  };

  try {
    await api("PATCH", "/api/settings/providers", { enabled: ["codex", "claude"] });
    const imported = await api<{ project: { id: string } }>("POST", "/api/projects", {
      mode: "import",
      path: project,
    });
    const projectId = imported.project.id;
    // The lead: the test model only, the one enabled project agent (no other agent can be picked).
    const agent = await api<{ id: string }>("POST", `/api/projects/${projectId}/agents`, {
      name: `Live ${runtime}`,
      runtime,
      model,
      reasoningEffort: "low",
      enabled: true,
      isDefault: true,
    });
    for (const other of await api<Array<{ id: string }>>(
      "GET",
      `/api/projects/${projectId}/agents`,
    ))
      if (other.id !== agent.id)
        await api("PATCH", `/api/projects/${projectId}/agents/${other.id}`, { enabled: false });

    // 1. The task, created with plan approval asked, and its lead started (as Create does with
    // "Start right away" ticked).
    const selection = { runtime, model, reasoningEffort: "low", provider: null, profileId: null };
    const task = await api<{ id: string }>("POST", "/api/lead/tasks", {
      task: { projectId, title: M4_TITLE, prompt: M4_PROMPT, selection, agentId: agent.id },
      policy: {
        leadAgentId: agent.id,
        leadSelection: selection,
        taskEffort: true,
        continueAutomatically: false,
        permissionLevel: "workspace",
        maxWallClockMs: 30 * 60_000,
      },
    });
    taskId = task.id;
    await api("POST", `/api/lead/tasks/${taskId}/start`, {
      text: "",
      requestId: crypto.randomUUID(),
    });
    await page.goto(`${base}/`);
    await page.evaluate((id) => {
      localStorage.setItem("kith.view", JSON.stringify({ name: "task", id }));
      localStorage.setItem(`kith.task.${id}.tab`, "chat");
    }, taskId);
    await page.reload();

    // 2. The lead's plan: Approve plan in the screen.
    const proposed = await time("plan", () =>
      follow(
        taskContext,
        (ctx) => Boolean(ctx.lead?.pendingDecision?.decision?.plan?.length),
        "the plan",
      ),
    );
    const plan = proposed.lead!.pendingDecision!.decision!.plan!;
    log(`proposed plan ${JSON.stringify(plan.map((s) => `${s.title}: ${s.details ?? ""}`))}`);
    const approveButton = page.getByRole("button", { name: "Approve plan" }).first();
    await approveButton.waitFor({ timeout: 60_000 });
    await screenshot("plan-proposed");
    await approveButton.click();
    await until(taskContext, (ctx) => !ctx.lead?.pendingDecision, "the plan approved", 60_000);
    await screenshot("plan-approved");

    // 3. The page: a version made by this task.
    const v1List = await time("page v1", () =>
      follow(
        made,
        (list) => list.some((p) => (p.latestVersion ?? 0) >= 1),
        "a page of the task",
        true,
      ),
    );
    const made1 = v1List.find((p) => (p.latestVersion ?? 0) >= 1)!;
    const pageId = made1.id;
    const row = app.pages.get(pageId)!;
    expect(row.taskId, "the page row names the task").toBe(taskId);
    log(`page ${pageId} "${made1.title}" v${made1.latestVersion} step ${made1.stepId ?? "(lead)"}`);
    const madeBy = made1.stepId
      ? `the step "${plan.find((s) => s.id === made1.stepId)?.title ?? made1.stepId}"`
      : "the lead (no step)";
    const v1Html = app.pages.readVersionHtml(pageId, 1);
    const v1Tables = tablesOf(v1Html);
    const missing = M4_OPTIONS.filter((name) => !v1Tables.text.includes(name));
    log(
      `v1 table headers ${JSON.stringify(v1Tables.headers)}; options missing ${JSON.stringify(missing)}`,
    );
    expect(missing, "the page's table names cli.py's real options").toEqual([]);

    // The card in the task's Chat.
    await page.getByRole("tab", { name: /Chat/ }).click();
    const card = page.locator(".task-page-card");
    await card.first().waitFor({ timeout: 30_000 });
    expect(await card.first().textContent()).toContain(`❏ ${made1.title}`);
    await card.first().scrollIntoViewIfNeeded();
    await screenshot("chat-card");

    // The task's Pages tab, opened from the card, lists the page and shows it.
    await card.first().getByRole("button", { name: "Open in Pages tab ›" }).click();
    expect(await page.getByRole("tab", { name: /Pages/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await expect
      .poll(() => page.locator(".task-pages-list").textContent(), { timeout: 30_000 })
      .toContain(made1.title);
    const frame = page.frameLocator(".task-pages-frame .page-frame");
    await frame.locator("table").first().waitFor({ timeout: 30_000 });
    await screenshot("pages-tab-v1");

    // 4. Wait until the task's agents are done with their turn, then comment on one table row.
    await time("lead idle after v1", () =>
      until(
        taskContext,
        (ctx) =>
          !app.coordinator.isActive(taskId) &&
          ["awaiting_review", "needs_attention", "awaiting_approval", "done", "paused"].includes(
            ctx.lead?.run.phase ?? "",
          ),
        "the lead to finish its turn",
        TURN_MS * 2,
      ),
    );
    const phaseBefore = (await taskContext()).lead?.run.phase;
    log(`phase before the comment: ${phaseBefore}`);
    const rows = frame.locator("tr");
    const index = await frame.locator("html").evaluate(() => {
      const all = Array.from(document.querySelectorAll("tr"));
      return all.findIndex((tr) => /--delimiter|\bdelimiter\b/i.test(tr.textContent ?? ""));
    });
    const target = index >= 0 ? rows.nth(index) : frame.locator("table td").first();
    if (index < 0) findings.push("no table row names --delimiter: commented on the first cell");
    await target.scrollIntoViewIfNeeded();
    await target.click();
    const box = page.locator(".page-comment");
    await box.waitFor({ timeout: 10_000 });
    const quote = await box.locator(".page-comment-quote").textContent();
    await box.locator("textarea").fill(M4_COMMENT);
    await screenshot("comment");
    const messagesBefore = app.coordinator.transcript.list(taskId).length;
    const commentedAt = Date.now();
    await box.getByRole("button", { name: "Send now" }).click();
    const sent = await until(
      async () =>
        app.coordinator.transcript
          .list(taskId)
          .find((m) => m.role === "user" && (m.payload as any)?.pageComments),
      (m) => Boolean(m),
      "the comment in the task's Chat",
      30_000,
    );
    const parts = (sent!.payload as any).pageComments.parts as Array<{
      part: { label: string | null; text: string; version: number };
      comment: string;
    }>;
    log(`quote ${JSON.stringify(quote)}; part sent ${JSON.stringify(parts)}`);
    expect(parts.map((p) => p.comment)).toEqual([M4_COMMENT]);
    expect(parts[0]!.part.version).toBe(1);

    // 5. The lead: v2 with a type column, or an answer in the Chat.
    const outcome = await time("after the comment", () =>
      follow(
        async () => {
          const list = await made();
          const v2 = list.find((p) => p.id === pageId && (p.latestVersion ?? 0) >= 2);
          if (v2) return { kind: "v2" as const };
          const ctx = await taskContext();
          const later = app.coordinator.transcript.list(taskId).slice(messagesBefore);
          const answer = later.find((m) => m.role === "assistant" && m.kind === "message");
          const idle =
            !app.coordinator.isActive(taskId) &&
            ["awaiting_review", "needs_attention", "done", "paused"].includes(
              ctx.lead?.run.phase ?? "",
            );
          if (answer && idle && Date.now() - commentedAt > 10_000)
            return { kind: "answer" as const, text: answer.text };
          return undefined;
        },
        (value) => value !== undefined,
        "v2 or the lead's answer",
      ),
    );
    log(`after the comment: ${JSON.stringify(outcome).slice(0, 600)}`);
    let v2Headers: string[] = [];
    if (outcome?.kind === "v2") {
      const v2Tables = tablesOf(app.pages.readVersionHtml(pageId, 2));
      v2Headers = v2Tables.headers;
      log(`v2 table headers ${JSON.stringify(v2Headers)}`);
      expect(
        v2Headers.some((cell) => /\btype\b/.test(cell)),
        "v2's table has a type column",
      ).toBe(true);
      const v2Missing = M4_OPTIONS.filter((name) => !v2Tables.text.includes(name));
      if (v2Missing.length) findings.push(`v2's table lost ${v2Missing.join(", ")}`);
      // The Pages tab (an approved revised plan leaves the Chat open) follows the new version.
      await page.getByRole("tab", { name: /Pages/ }).click();
      await expect
        .poll(() => page.locator(".task-pages-list").textContent(), { timeout: 30_000 })
        .toContain(`${made1.title} · v2`);
      await expect
        .poll(
          () =>
            frame
              .locator("th")
              .allTextContents()
              .then((c) => c.join(" ")),
          {
            timeout: 30_000,
          },
        )
        .toMatch(/type/i);
      await screenshot("pages-tab-v2");
      await page.getByRole("tab", { name: /Chat/ }).click();
      await expect.poll(() => card.count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
      await card.last().scrollIntoViewIfNeeded();
      await screenshot("chat-card-v2");
    } else {
      findings.push(
        `the lead answered in the Chat without a new version: ${outcome?.text.slice(0, 300)}`,
      );
      await page.getByRole("tab", { name: /Chat/ }).click();
      await screenshot("chat-answer");
    }

    // 6. The Pages list: the page, "from task <title>".
    await page.getByRole("button", { name: "Pages", exact: true }).first().click();
    const listed = page.getByText(`from task ${M4_TITLE}`);
    await listed.first().waitFor({ timeout: 30_000 });
    await screenshot("pages-list");

    // 7. Back to the task; cancel it (its work is not merged).
    await page.evaluate((id) => {
      localStorage.setItem("kith.view", JSON.stringify({ name: "task", id }));
      localStorage.setItem(`kith.task.${id}.tab`, "chat");
    }, taskId);
    await page.reload();
    acceptDialogs = true;
    await page.getByLabel("Task actions").click();
    await page.getByRole("button", { name: "Cancel task" }).click();
    await until(
      taskContext,
      (ctx) => ctx.task.status === "cancelled" && (!ctx.lead || ctx.lead.run.phase === "cancelled"),
      "the task to stop",
      60_000,
    );
    acceptDialogs = false;
    await page.keyboard.press("Escape");
    await screenshot("cancelled");
    // The page stays the task's after the task is cancelled.
    expect(app.pages.get(pageId)?.taskId).toBe(taskId);

    log(
      `summary ${JSON.stringify({
        timings,
        plan: plan.map((s) => s.title),
        madeBy,
        pageTitle: made1.title,
        v1Headers: v1Tables.headers,
        afterComment: outcome?.kind,
        v2Headers,
        phaseBefore,
        findings,
      })}`,
    );
  } catch (error) {
    failed = true;
    await screenshot("failed").catch(() => {});
    if (taskId)
      log(`transcript at the failure:\n${JSON.stringify(transcript(), null, 1).slice(-20_000)}`);
    throw error;
  } finally {
    await context.close();
    await app.shutdown();
    if (failed && process.env.KITH_LIVE_KEEP === "1") log(`kept ${dir}`);
    else if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

/// <reference lib="dom" />
/**
 * The lead's questions in the task Chat, in a real browser (Chromium via Playwright) against the
 * built web app: the cards, Needs you jumping to them, the step that waits, answering on the card
 * and with the Chat box.
 *
 * Without Chromium the file skips, unless KITH_REQUIRE_BROWSER=1 (`npm run test:pages-browser`).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LeadDecision } from "@kith/contracts";
import { type Browser, chromium, type Locator } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
const REQUIRE_BROWSER = process.env.KITH_REQUIRE_BROWSER === "1";
/** Where the screenshots of the open and answered cards go, when set. */
const SCREENSHOTS = process.env.KITH_LEAD_QUESTION_SCREENSHOTS;

let browser: Browser | null = null;
try {
  browser = await chromium.launch();
} catch {
  browser = null;
}

if (!browser && REQUIRE_BROWSER) {
  describe("lead questions in a real browser", () => {
    it("has Chromium", () => {
      throw new Error("Install the browser: npx playwright install chromium");
    });
  });
}

type Question = NonNullable<LeadDecision["questions"]>[number];
const QUESTIONS: Question[] = [
  {
    id: "goal",
    text: "What should make the game distinctive?",
    options: [
      { label: "Bridge-building challenge", detail: "Two islands and just enough blocks." },
      { label: "Exploration goal", detail: "Hidden places across a larger map." },
    ],
    suggested: 0,
    waits: ["work-1"],
  },
  {
    id: "platform",
    text: "Which platform should come first?",
    options: [
      { label: "Browser", detail: "Easier to share." },
      { label: "Mobile", detail: "Touch controls from the start." },
    ],
    suggested: 0,
    waits: "nothing",
  },
];

/**
 * The fake lead: its first plan (work-0, work-1) asks both questions. It answers every user
 * message with update_plan (the same plan), each message answered.
 */
function lead() {
  let ids: string[] = [];
  let asked = false;
  return {
    onLeadTurn: async (text: string) => {
      const match = text.match(/^Message IDs in order: (.+)$/m);
      if (match) ids = JSON.parse(match[1]!);
    },
    onDecision: (decision: LeadDecision) => {
      if (decision.action !== "propose_work" || asked) return;
      asked = true;
      decision.questions = QUESTIONS;
    },
    onMessages: (_messages: string[], state: { plan: LeadDecision["plan"] }) => ({
      action: "update_plan" as const,
      reason: "Took the answer.",
      plan: state.plan,
      message: "Thanks, going on.",
      messageOutcomes: ids.map((messageId) => ({ messageId, kind: "answered" as const })),
    }),
  };
}

describe.skipIf(!browser)("lead questions in a real browser", () => {
  let dir = "";
  let webDistDir = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "kith-lead-questions-browser-"));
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

  it("cards in the Chat, Needs you jumps to them, the step waits, answered on the card and in the Chat box", async () => {
    const ctx = await fixture({ delegate: true, ...lead() }, {}, false, 0, { webDistDir });
    await ctx.app.coordinator.start(ctx.taskId);
    const workflow = () => ctx.app.coordinator.workflows.get(ctx.taskId);
    await until(() => (workflow()?.questions?.length ?? 0) === 2);

    const context = await (browser as Browser).newContext({
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript((taskId) => {
      localStorage.setItem("kith.view", JSON.stringify({ name: "task", id: taskId }));
      localStorage.setItem(`kith.task.${taskId}.tab`, "chat");
    }, ctx.taskId);
    const page = await context.newPage();
    /** A card's picture, taken in a tall window so the whole card shows above Needs you. */
    const shoot = async (card: Locator, name: string) => {
      await page.setViewportSize({ width: 1280, height: 1800 });
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ path: join(SCREENSHOTS!, name), animations: "disabled" });
      await page.setViewportSize({ width: 1280, height: 800 });
    };
    try {
      await page.goto(`${ctx.origin}/`);
      const cards = page.locator('section[aria-label="Question from the lead"]');
      await expect.poll(() => cards.count(), { timeout: 15_000 }).toBe(2);
      const first = cards.nth(0);
      const second = cards.nth(1);
      expect(await first.textContent()).toContain("1 of 2");
      expect(await second.textContent()).toContain("2 of 2");
      expect(await first.textContent()).toContain("The lead asks");
      expect(
        await first.getByRole("radio", { name: "Bridge-building challenge" }).isChecked(),
      ).toBe(true);
      expect(await first.textContent()).toContain("Waiting for this: step 2 only");
      if (SCREENSHOTS) await shoot(first, "task-6-card-open.png");

      // Needs you lists both; Answer ↓ shows the card and puts the focus on its first option.
      const needs = page.locator('section[aria-label="Needs you"]');
      const rows = needs.locator(".need-row", { hasText: "The lead asks" });
      expect(await rows.count()).toBe(2);
      expect(await rows.nth(1).textContent()).toContain("Which platform should come first?");
      await second.evaluate((element) => {
        element.closest(".transcript")?.scrollTo({ top: 0 });
      });
      // The jump focuses the chosen option: pick Mobile first.
      await second.getByRole("radio", { name: /^Mobile/ }).check();
      await rows.nth(1).getByRole("button", { name: "Answer ↓" }).click();
      const inView = () =>
        second.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= window.innerHeight;
        });
      await expect.poll(inView).toBe(true);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const focused = document.activeElement as HTMLInputElement | null;
            return focused?.checked ? focused.closest("label")?.textContent : null;
          }),
        )
        .toContain("Mobile");
      // An option's accessible name carries its hint.
      expect(
        await second
          .getByRole("radio", { name: /^Mobile.*Touch controls from the start\.$/ })
          .count(),
      ).toBe(1);

      // The step the first question holds.
      await page.getByRole("tab", { name: /Plan & progress/ }).click();
      const step = page.locator(".plan-step", { hasText: "Build result1" });
      await expect
        .poll(() => step.textContent(), { timeout: 10_000 })
        .toContain("Waits for your answer");
      await page.getByRole("tab", { name: /Chat/ }).click();

      // The composer says what a message does while questions are open.
      const composer = page.locator(".conversation-pane .composer");
      expect(await composer.textContent()).toContain(
        "While questions are open, a message you send here answers the oldest one.",
      );

      // Something else, in your own words, on the card.
      await first.getByPlaceholder("Type your own answer…").fill("A timed tower");
      expect(await first.getByRole("radio", { name: "Something else" }).isChecked()).toBe(true);
      await first.getByRole("button", { name: "Answer", exact: true }).click();
      await expect
        .poll(() => first.textContent(), { timeout: 10_000 })
        .toContain('You: Something else — "A timed tower"');
      expect(await first.textContent()).toContain("✓ Answered");
      await expect.poll(() => rows.count()).toBe(1);
      expect(await rows.first().textContent()).toContain("Which platform should come first?");
      if (SCREENSHOTS) await shoot(first, "task-6-card-answered.png");
      await expect
        .poll(() => composer.textContent())
        .toContain("While a question is open, a message you send here answers it.");

      // The Chat box answers the one left.
      await composer.locator("textarea").fill("Desktop");
      await composer.getByRole("button", { name: "Send", exact: true }).click();
      await expect
        .poll(() => second.textContent(), { timeout: 15_000 })
        .toContain('You: Something else — "Desktop"');
      expect(await second.textContent()).toContain("✓ Answered");
      await expect
        .poll(() => needs.locator(".need-row", { hasText: "The lead asks" }).count())
        .toBe(0);
      expect(await composer.textContent()).not.toContain("While a question is open");
      expect(await composer.textContent()).not.toContain("While questions are open");
      // The answer shows on the card, not again as a message of its own.
      expect(await page.locator(".conversation-pane .transcript").textContent()).not.toContain(
        "Answer to your question",
      );
    } finally {
      await context.close();
    }
  }, 90_000);
});

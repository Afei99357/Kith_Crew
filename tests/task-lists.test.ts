import type { HistoryPage, Interaction, ListEntry } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { TaskHistoryService } from "../apps/server/src/services/task-history-service.js";
import { helper, historyWorld, step } from "./fixtures/history-world.js";
import { closeInboxFixtures } from "./fixtures/inbox-db.js";

afterEach(closeInboxFixtures);

/** Every page of a list, newest page first, as the page reads them while you scroll. */
function allPages<T>(read: (before?: string) => HistoryPage<ListEntry<T>>) {
  const pages: Array<HistoryPage<ListEntry<T>>> = [];
  let before: string | undefined;
  for (;;) {
    const page = read(before);
    pages.push(page);
    if (!page.olderCursor) return pages;
    before = page.olderCursor;
  }
}

describe("Task page lists, paged (Task 8b)", () => {
  it("decisions: newest first in pages, each with its number; all pages = the whole list", () => {
    const w = historyWorld();
    for (let i = 0; i < 230; i++) w.decide(w.make(`d${i}`, { action: "reply" }));
    const pages = allPages((before) =>
      w.service.list(w.taskId, "decisions", { limit: 100, ...(before ? { before } : {}) }),
    );
    expect(pages.map((page) => page.items.length)).toEqual([100, 100, 30]);
    const all = pages.flatMap((page) => page.items).reverse();
    const whole = w.core.decisions(w.taskId);
    expect(all.map((entry) => entry.value)).toEqual(
      whole.map((entry, index) => ({ ...entry, number: index + 1 })),
    );
    // Catch-up re-reads the newest page (a pending decision's approval can change there).
    const after = w.service.list(w.taskId, "decisions", { after: "0" });
    expect(after.complete).toBe(true);
    expect(after.items[0]!.value).toMatchObject({ number: 230 });
  });

  it("check runs: newest first in pages; all pages = the whole list in started order", () => {
    const w = historyWorld();
    const base = Date.parse("2026-11-01T10:00:00.000Z");
    for (let i = 0; i < 120; i++)
      w.verification.recordVerification({
        parentTaskId: w.taskId,
        subtaskId: null,
        commandRef: "test",
        commandDisplay: "pnpm test",
        exitCode: i % 3 ? 0 : 1,
        result: i % 3 ? "passed" : "failed",
        // Pairs share a start time: the order still matches the whole-list read.
        startedAt: new Date(base + Math.floor(i / 2) * 1000).toISOString(),
        endedAt: new Date(base + Math.floor(i / 2) * 1000 + 500).toISOString(),
        stdoutDigest: null,
        stdoutExcerpt: "",
        stderrDigest: null,
        stderrExcerpt: "",
        artifactPath: null,
      } as never);
    const pages = allPages((before) =>
      w.service.list(w.taskId, "checks", { limit: 50, ...(before ? { before } : {}) }),
    );
    const all = pages.flatMap((page) => page.items).reverse();
    expect(all.map((entry) => entry.value)).toEqual(w.verification.listVerification(w.taskId));
    expect(new Set(all.map((entry) => entry.n)).size).toBe(120);
  });

  it("helpers and plan revisions: pages of the workflow's lists, revisions with what they added", () => {
    const w = historyWorld();
    w.mutate((state) => {
      for (let i = 0; i < 130; i++)
        state.helpers.push(
          helper(`h${i}`, {
            number: i + 1,
            askedAt: new Date(Date.parse("2026-11-01T10:00:00.000Z") + i * 1000).toISOString(),
            askedBy: { role: "lead", planning: true },
          }),
        );
    });
    const steps = [step("a", "A")];
    for (let i = 0; i < 110; i++) {
      steps.push(step(`s${i}`, `S${i}`));
      w.revise(`r${i}`, [...steps], { at: "2026-11-01T10:00:00.000Z" });
    }
    const helpers = allPages((before) =>
      w.service.list(w.taskId, "helpers", before ? { before } : {}),
    )
      .flatMap((page) => page.items)
      .reverse();
    expect(helpers.map((entry) => entry.value)).toEqual(w.workflows.get(w.taskId)!.helpers);
    const revisions = allPages((before) =>
      w.service.list(w.taskId, "plan-revisions", before ? { before } : {}),
    )
      .flatMap((page) => page.items)
      .reverse();
    expect(revisions.map((entry) => entry.n)).toEqual(
      Array.from({ length: 110 }, (_, index) => index),
    );
    // A revision says which steps it added, even with the revision before it on another page.
    expect(revisions[100]!.value).toMatchObject({ addedStepIds: ["s100"] });
    expect(revisions[0]!.value).toMatchObject({ addedStepIds: ["a", "s0"] });
  });

  it("reads through indexes: decisions by (task_id, revision), checks by (parent_task_id, started_at)", () => {
    const w = historyWorld();
    const plan = (sql: string) =>
      (
        w.db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("t", 1, 1, 1, 10) as Array<{
          detail: string;
        }>
      )
        .map((row) => row.detail)
        .join(" | ");
    expect(plan(w.service.listSql("decisions"))).toContain("orchestration_decisions_task_revision");
    expect(plan(w.service.listSql("checks"))).toContain("verification_runs_parent_started");
  });

  it("a permission Chat item carries its interaction (no task-wide interaction list)", () => {
    const w = historyWorld();
    const interaction = { id: "i1", status: "pending", allowedResponses: ["once"] } as Interaction;
    const service = new TaskHistoryService({
      database: w.db,
      inbox: w.workflows.leadInbox,
      verification: w.verification,
      workflow: (id) => w.workflows.get(id),
      agents: () => [],
      interaction: (id) => (id === "i1" ? interaction : null),
    });
    w.conversations.createMessage({
      taskId: w.taskId,
      role: "system",
      kind: "permission",
      text: "May I write?",
      payload: { interactionId: "i1" },
    });
    const page = service.chat(w.taskId, { limit: 10 });
    expect(page.items.find((item) => item.kind === "permission")?.interaction).toEqual(interaction);
  });

  it("catch-up re-reads loaded entries still open, by key, even far behind the newest page", () => {
    const w = historyWorld();
    w.mutate((state) => {
      for (let i = 0; i < 150; i++)
        state.helpers.push(
          helper(`h${i}`, {
            number: i + 1,
            status: i === 0 ? "running" : "answered",
            askedAt: "2026-11-01T10:00:00.000Z",
            askedBy: { role: "lead", planning: true },
          }),
        );
    });
    w.mutate((state) => {
      state.helpers[0] = { ...state.helpers[0]!, status: "answered" };
    });
    const page = w.service.list(w.taskId, "helpers", { after: "0", ids: ["h0"] });
    expect(page.items.length).toBe(101);
    expect(page.items.find((entry) => (entry.value as { id: string }).id === "h0")).toMatchObject({
      n: 0,
      value: { status: "answered" },
    });
    for (let i = 0; i < 120; i++) w.decide(w.make(`d${i}`, { action: "reply" }));
    const decisions = w.service.list(w.taskId, "decisions", { after: "0", ids: ["d0"] });
    expect(decisions.items.at(-1)).toMatchObject({ n: 1, value: { number: 1 } });
  });
});

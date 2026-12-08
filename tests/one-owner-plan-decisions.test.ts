import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { HarnessError } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { decisionBody, decisionPayloadHash } from "../apps/server/src/db/decision-records.js";
import { emptyWorkflow } from "../apps/server/src/orchestration/workflow-store.js";
import { historyWorld } from "./fixtures/history-world.js";
import { closeInboxFixtures } from "./fixtures/inbox-db.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);
afterEach(closeInboxFixtures);

const isInboxTurn = (text: string) => text.includes("MESSAGES FROM THE USER");

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const TEMP_PATH = new RegExp(
  `(?:${[...new Set(["/tmp", tmpdir(), realpathSync(tmpdir())])].map(escapeRegex).join("|")})/[^"\\\\\\s]*`,
  "g",
);

/** Stable text for a snapshot: times, generated ids and temp folders replaced. */
function normalize(value: unknown): unknown {
  const ids = new Map<string, string>();
  const text = JSON.stringify(value)
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[a-z]{2,5}_[0-9a-f]{16}\b/g,
      (id) => {
        if (!ids.has(id)) ids.set(id, `<id${ids.size + 1}>`);
        return ids.get(id)!;
      },
    )
    // This machine's Node and temp folder (/tmp on Linux, /var/folders/… or /private/var/… on
    // macOS) are not part of what is compared.
    .replaceAll(process.execPath, "<node>")
    .replace(TEMP_PATH, "<tmp>")
    .replace(/\b[0-9a-f]{40,64}\b/g, "<sha>")
    .replace(/task-[0-9a-f]{8}-/g, "task-<n>-")
    .replace(/(durationMs|elapsedMs|consumedMs)(\\*"):\d+/g, "$1$2:0");
  return JSON.parse(text);
}

/**
 * A lead task with two plan revisions: the proposal, then a revision the user asked for (one
 * step dropped, one added because you asked). It waits for approval of the revised proposal.
 */
async function revisedTask() {
  let requestId = "";
  const ctx = await fixture(
    {
      multiStep: true,
      onLeadTurn: async (text) => {
        if (isInboxTurn(text))
          [requestId] = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
      },
      onMessages: (_messages, state) => ({
        action: "update_plan",
        reason: "The user asked for a README line.",
        message: "I added the README step.",
        messageOutcomes: [{ messageId: requestId, kind: "scheduled", stepIds: ["asked"] }],
        plan: [
          ...state.plan.filter(({ id }) => id !== "tests"),
          {
            id: "asked",
            title: "Add the requested README line",
            dependsOn: [],
            status: "pending",
            outcome: null,
          },
        ],
      }),
    },
    { continueAutomatically: false },
  );
  await ctx.app.coordinator.start(ctx.taskId);
  await finished(ctx.app, ctx.taskId);
  const run = ctx.app.coordinator.core.get(ctx.taskId)!;
  await ctx.app.coordinator.revise(
    ctx.taskId,
    run.generation,
    run.revision,
    "Please add a README line.",
  );
  await until(() => ctx.app.coordinator.context(ctx.taskId)!.inbox[0]?.status === "answered");
  await finished(ctx.app, ctx.taskId);
  return ctx;
}

const get = async (origin: string, path: string) => {
  const response = await fetch(origin + path);
  expect(response.status, path).toBe(200);
  return response.json() as Promise<Record<string, any>>;
};

/** Everything the task page and the lead read about plan revisions and decisions. */
async function views(ctx: Awaited<ReturnType<typeof revisedTask>>) {
  const { origin, taskId, app } = ctx;
  const lead = await get(origin, `/api/lead/tasks/${taskId}`);
  const page = await get(origin, `/api/tasks/${taskId}/context`);
  return {
    prompt: app.coordinator.supervisorPrompt(taskId),
    leadRevisions: lead.workflow.planRevisions,
    leadDecisions: lead.decisions,
    summaryRevisions: page.lead.workflow.planRevisions,
    askedStepIds: page.lead.askedStepIds,
    lastDecision: page.lead.lastDecision,
    pendingDecision: page.lead.pendingDecision,
    counts: {
      planRevisions: page.counts.planRevisions,
      droppedSteps: page.counts.droppedSteps,
      decisions: page.counts.decisions,
    },
    revisionList: await get(origin, `/api/tasks/${taskId}/lists/plan-revisions`),
    decisionList: await get(origin, `/api/tasks/${taskId}/lists/decisions`),
    timeline: await get(origin, `/api/lead/tasks/${taskId}/history?view=timeline`),
    chat: await get(origin, `/api/tasks/${taskId}/messages?limit=50`),
  };
}

describe("plan revisions and decision bodies have one owner (golden)", () => {
  it("the task page, Chat, What happened and the lead's prompt read the same as before", async () => {
    const ctx = await revisedTask();
    const seen = await views(ctx);
    // The strings the user sees for a revision they asked for.
    const text = JSON.stringify(seen);
    expect(seen.leadRevisions).toHaveLength(2);
    expect(seen.askedStepIds).toEqual(["asked"]);
    expect(text).toContain("Revision 2");
    expect(seen.prompt).toContain('"planRevisions":[{"decisionId":');
    expect(normalize(seen)).toMatchSnapshot();
  });
});

describe("current-plan guards read the current revision, not the history", () => {
  it("the saved state keeps only the current revision", () => {
    expect(emptyWorkflow()).not.toHaveProperty("planRevisions");
    expect(emptyWorkflow().latestRevision).toBeNull();
  });

  it("at the limit: revision 200 is accepted and keeps a finished step frozen; revision 201 is refused", async () => {
    let requestId = "";
    let title = "Build storage";
    const { app, taskId } = await fixture(
      {
        multiStep: true,
        onLeadTurn: async (text) => {
          if (isInboxTurn(text))
            [requestId] = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
        },
        // The lead rewrites the first step's title and adds a step for the request.
        onMessages: (_messages, state) => {
          const added = `extra-${state.plan.length}`;
          return {
            action: "update_plan",
            message: "Revised.",
            messageOutcomes: [{ messageId: requestId, kind: "scheduled", stepIds: [added] }],
            plan: [
              ...state.plan.map((step) => (step.id === "storage" ? { ...step, title } : step)),
              { id: added, title: "Extra", dependsOn: [], status: "pending", outcome: null },
            ],
          };
        },
      },
      { continueAutomatically: false },
    );
    await app.coordinator.start(taskId);
    await finished(app, taskId);
    const revisionsOf = () =>
      (
        app.db.raw
          .prepare(
            "SELECT json_extract(payload_json, '$.revision') AS revision, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'plan_revised' ORDER BY id",
          )
          .all(taskId) as Array<{ revision: number; payload_json: string }>
      ).map((row) => ({ revision: row.revision, fact: JSON.parse(row.payload_json) }));
    expect(revisionsOf().map(({ revision }) => revision)).toEqual([1]);
    // As if 198 more revisions had been made; the first step is finished (locked).
    const start = app.coordinator.core.get(taskId)!;
    app.coordinator.workflows.mutate(taskId, start.generation, (state) => {
      state.latestRevision = { revision: 199, decisionId: state.latestRevision!.decisionId };
      state.plan[0]!.status = "completed";
    });
    title = "Rewritten";
    let run = app.coordinator.core.get(taskId)!;
    await app.coordinator.revise(taskId, run.generation, run.revision, "Change it.");
    await finished(app, taskId);
    const accepted = app.coordinator.workflows.get(taskId)!;
    expect(accepted.latestRevision).toMatchObject({ revision: 200 });
    expect(accepted.plan[0]).toMatchObject({ id: "storage", title: "Build storage" });
    expect(revisionsOf().map(({ revision }) => revision)).toEqual([1, 200]);
    expect(revisionsOf()[1]!.fact.steps[0]).toMatchObject({ title: "Build storage" });

    run = app.coordinator.core.get(taskId)!;
    await app.coordinator.revise(taskId, run.generation, run.revision, "Again.");
    const refused = await finished(app, taskId);
    expect(refused.blocker).toContain("Plan revision limit reached; request human input.");
    expect(app.coordinator.workflows.get(taskId)!.latestRevision).toEqual(accepted.latestRevision);
    expect(revisionsOf().map(({ revision }) => revision)).toEqual([1, 200]);
  });
});

describe("decision content has one owner: the decision_accepted fact", () => {
  const rows = (w: ReturnType<typeof historyWorld>) =>
    w.db.raw
      .prepare(
        "SELECT decision_id, payload_hash, approval FROM orchestration_decisions WHERE task_id = ? ORDER BY revision",
      )
      .all(w.taskId) as Array<{ decision_id: string; payload_hash: string; approval: string }>;
  const journalCount = (w: ReturnType<typeof historyWorld>) =>
    (w.db.raw.prepare("SELECT COUNT(*) AS n FROM orchestration_journal").get() as { n: number }).n;

  it("the fact carries the whole decision; the row keeps identity, approval and the runtime's hash", () => {
    const w = historyWorld();
    const decision = w.make("d1", {
      action: "propose_work",
      plan: [{ id: "s1", title: "S1", dependsOn: [], status: "pending", outcome: null }],
      criteria: [{ criterion: "AC1", outcome: "met", evidence: ["a"], reason: "ok" }],
      message: "Here is the plan.",
    });
    w.decide(decision);
    const body = decisionBody(w.db.raw, w.taskId, "d1");
    expect(body).toEqual(JSON.parse(JSON.stringify(decision)));
    const [row] = rows(w);
    expect(row).toMatchObject({ decision_id: "d1", approval: "pending" });
    // The hash the runtime stored is the one migration 47 computes from the same content.
    expect(row!.payload_hash).toBe(decisionPayloadHash(body));
    expect(row!.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(w.core.decisions(w.taskId)).toEqual([
      expect.objectContaining({ decision: decision, approval: "pending" }),
    ]);
  });

  it("same id, same content -> no-op (transport context and key order ignored)", () => {
    const w = historyWorld();
    const decision = w.make("d1", { action: "reply" });
    expect(w.decide(decision)).toBe(true);
    const before = { rows: rows(w), journal: journalCount(w) };
    const reordered = Object.fromEntries(Object.entries(decision).reverse()) as typeof decision;
    expect(
      w.decide({ ...reordered, expectedRevision: 42, answersMessageIds: ["x"] }, () => {
        throw new Error("a retry must not apply");
      }),
    ).toBe(false);
    expect({ rows: rows(w), journal: journalCount(w) }).toEqual(before);
  });

  it("same id, different content -> the existing VALIDATION_ERROR", () => {
    const w = historyWorld();
    w.decide(w.make("d1", { action: "reply" }));
    const before = journalCount(w);
    let error: unknown;
    try {
      w.decide(w.make("d1", { action: "reply", reason: "Different reason." }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HarnessError);
    expect(error).toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Command ID was reused with different content.",
    });
    expect(journalCount(w)).toBe(before);
  });

  it("approving the pending proposal works; Chat's pending plan reads the fact's body", async () => {
    const ctx = await revisedTask();
    const { app, taskId, origin } = ctx;
    const page = await get(origin, `/api/tasks/${taskId}/context`);
    const pending = page.lead.pendingDecision;
    expect(pending.approval).toBe("pending");
    expect(pending.decision).toEqual(decisionBody(app.db.raw, taskId, pending.decision.id));
    expect(pending.decision.plan.map(({ id }: { id: string }) => id)).toContain("asked");
    const run = app.coordinator.core.get(taskId)!;
    await app.coordinator.approve(taskId, run.generation, run.revision, pending.decision.id);
    await until(() => app.coordinator.workflows.get(taskId)!.approved);
    const after = await get(origin, `/api/tasks/${taskId}/context`);
    expect(after.lead.pendingDecision).toBeNull();
    expect(
      app.coordinator.core
        .decisions(taskId)
        .find(({ decision }) => decision.id === pending.decision.id)?.approval,
    ).toBe("approved");
    // Assignments and other rows still reference their decisions.
    expect(app.db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("a dropped step keeps the title it had when dropped", () => {
  it("a step Kith inserted outside a revision (base-update conflict) is dropped by the next revision: every view shows its title", async () => {
    let requestId = "";
    const { app, taskId, origin } = await fixture(
      {
        multiStep: true,
        onLeadTurn: async (text) => {
          if (isInboxTurn(text))
            [requestId] = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
        },
        onMessages: (_messages, state) => ({
          action: "update_plan",
          message: "Dropped the conflict step.",
          messageOutcomes: [{ messageId: requestId, kind: "scheduled", stepIds: ["later"] }],
          plan: [
            ...state.plan.filter(({ id }) => !id.startsWith("update-from-")),
            { id: "later", title: "Later", dependsOn: [], status: "pending", outcome: null },
          ],
        }),
      },
      { continueAutomatically: false },
    );
    await app.coordinator.start(taskId);
    await finished(app, taskId);
    // As the coordinator's base-update conflict path does: a step pushed straight into the plan.
    const title = "Bring in the latest main and resolve the conflicts in README.md";
    const start = app.coordinator.core.get(taskId)!;
    app.coordinator.workflows.mutate(taskId, start.generation, (value) => {
      value.plan.push({
        id: "update-from-main-1",
        title,
        dependsOn: [],
        status: "pending",
        outcome: null,
      });
    });
    const run = app.coordinator.core.get(taskId)!;
    await app.coordinator.revise(taskId, run.generation, run.revision, "Drop it.");
    await until(() => app.coordinator.context(taskId)!.inbox[0]?.status === "answered");
    await finished(app, taskId);
    const expected = [{ id: "update-from-main-1", title }];
    expect(app.coordinator.context(taskId)!.planRevisions.at(-1)!.dropped).toEqual(expected);
    const lead = await get(origin, `/api/lead/tasks/${taskId}`);
    expect(lead.workflow.planRevisions.at(-1).dropped).toEqual(expected);
    const page = await get(origin, `/api/tasks/${taskId}/context`);
    expect(page.lead.workflow.planRevisions.at(-1).dropped).toEqual(expected);
    expect(page.counts.droppedSteps).toBe(1);
    const list = await get(origin, `/api/tasks/${taskId}/lists/plan-revisions`);
    expect(list.items[0].value.dropped).toEqual(expected);
  });
});

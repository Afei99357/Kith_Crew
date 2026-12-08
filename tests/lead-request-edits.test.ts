/**
 * Two Chat messages that change the same waiting step: the lead edits that step for each and the
 * task keeps going (Kith_Harness-tan: the second edit was refused until the lead gave up).
 */
import type { LeadDecision, LeadStep } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Step = LeadStep;

describe("Chat changes to a waiting step", () => {
  it("each edit of the step is accepted and the task keeps running", async () => {
    let workers: string[] = [];
    let ids: string[] = [];
    let turns = 0;
    const step = (id: string, title: string, dependsOn: string[] = []): Step =>
      ({
        id,
        title,
        status: "pending",
        dependsOn,
        outcome: null,
        scope: [`${id}.txt`],
        agent: workers[1],
      }) as unknown as Step;
    const titles = ["Build the login form (email)", "Build the login form (email, remember me)"];
    const ctx = await fixture({
      delegate: true,
      // Step 1's worker keeps going, so step 2 waits while the messages arrive.
      delay: 60_000,
      onLeadTurn: async (text: string) => {
        const match = text.match(/^Message IDs in order: (.+)$/m);
        ids = match ? JSON.parse(match[1]!) : [];
      },
      onDecision: (decision: LeadDecision) => {
        if (decision.action !== "propose_work") return;
        decision.plan = [
          step("api", "Set up the sign-in API"),
          step("form", "Build the login form", ["api"]),
        ];
        decision.request = [{ id: "r1", part: "A login page", steps: ["api", "form"] }] as never;
      },
      onMessages: (_messages: string[], state: { plan: Step[] }) => {
        const title = titles[turns++] ?? titles[1]!;
        return {
          action: "update_plan",
          reason: "Apply the change to the form step.",
          plan: state.plan.map((s) => (s.id === "form" ? { ...s, title } : s)),
          request: [
            { id: "r1", part: "A login page", steps: ["api", "form"] },
            { id: `r${turns + 1}`, part: title, steps: ["form"] },
            ...(turns > 1 ? [{ id: "r2", part: titles[0], steps: ["form"] }] : []),
          ],
          message: `Changed the form step: ${title}.`,
          messageOutcomes: ids.map((messageId) => ({
            messageId,
            kind: "scheduled" as const,
            stepIds: ["form"],
          })),
        } as never;
      },
    });
    workers = ctx.behavior.workers;
    await ctx.app.coordinator.start(ctx.taskId);
    const workflow = () => ctx.app.coordinator.workflows.get(ctx.taskId)!;
    await until(() => workflow().plan?.some((s) => s.status === "running") === true, 15_000);
    await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, {
      text: "Use email instead of username.",
    });
    await until(() => workflow().plan.find((s) => s.id === "form")?.title === titles[0], 15_000);
    await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, {
      text: "Also add a Remember me box.",
    });
    await until(() => workflow().plan.find((s) => s.id === "form")?.title === titles[1], 15_000);
    expect(turns).toBe(2);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).not.toBe("needs_attention");
    const inbox = ctx.app.coordinator.workflows.leadInbox.list(ctx.taskId);
    expect(inbox.map((m) => m.outcome)).toEqual([
      { kind: "scheduled", stepIds: ["form"] },
      { kind: "scheduled", stepIds: ["form"] },
    ]);
  }, 60_000);
});

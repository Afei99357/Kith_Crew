/**
 * A permission a worker reports as refused, which the task has by now (allowed after the refusal):
 * Kith doesn't stop to ask again; the step goes back to work and is told it may retry. And an
 * agent session sees a site allowed after it started without asking again.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { jobSiteDecision } from "../apps/server/src/sandbox/host-rules.js";
import { networkAsk } from "../apps/server/src/sandbox/session-preparation.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

describe("access the task already has", () => {
  it("a blocker for a folder allowed by now doesn't stop the task; the step retries", async () => {
    const folder = mkdtempSync(join(tmpdir(), "kith-cache-"));
    try {
      const ctx = await fixture({ delegate: true, blockFirstWorkerOn: folder });
      // The user allowed it already (as on 8893: the answer came after the refusal it reports).
      const task = ctx.app.repos.getTask(ctx.taskId)!;
      ctx.app.repos.addPermissionRule(task.projectId, {
        kind: "folder",
        value: folder,
        action: "allow",
      });
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId);
      expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_review");
      expect(state.blocker ?? null).toBeNull();
      expect(state.workers.every((worker) => worker.report?.outcome === "done")).toBe(true);
      // Told it may retry, in its next turn.
      const retried = (ctx.behavior.workerPrompts ?? []).filter(
        (text) => text.includes("Build result0") && text.includes(folder),
      );
      expect(retried.length).toBeGreaterThan(0);
      // Nothing was asked of the user.
      expect(state.accessAnswers ?? []).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("a blocker for access still missing stops the task as before", async () => {
    const folder = mkdtempSync(join(tmpdir(), "kith-cache-"));
    try {
      const ctx = await fixture({ delegate: true, blockFirstWorkerOn: folder });
      await ctx.app.coordinator.start(ctx.taskId);
      const until = async () => {
        for (let i = 0; i < 400; i++) {
          if (ctx.app.repos.getTask(ctx.taskId)!.status === "needs_attention") return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      await until();
      expect(ctx.app.coordinator.workflows.get(ctx.taskId)!.blockerAction).toMatchObject({
        kind: "permission",
        access: [{ kind: "folder", value: folder }],
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("an agent session sees a site allowed after it started, without asking again", async () => {
    let network = { internet: false, allowed: [] as string[], denied: [], noLocalServices: false };
    const asked: string[] = [];
    const ask = networkAsk({
      runtime: "codex",
      requestInteraction: async (request) => {
        asked.push(request.resource ?? "");
        return { response: "deny" };
      },
      grantForTask: () => {},
      saveRule: () => {},
      internetAllowed: () => network.internet,
      siteNow: (target) => jobSiteDecision(network, { ...target, site: target.host }),
    });
    expect(await ask({ id: "1", kind: "network", host: "example.org", port: 443 })).toMatchObject({
      allow: false,
    });
    expect(asked).toEqual(["example.org"]);
    // "Always allow example.org" is saved while the session runs.
    network = { ...network, allowed: ["example.org"] };
    expect(await ask({ id: "2", kind: "network", host: "example.org", port: 443 })).toMatchObject({
      allow: true,
    });
    expect(asked).toEqual(["example.org"]);
  });
});

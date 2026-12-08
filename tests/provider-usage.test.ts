import type { RuntimeTokenUsage, UsageIdentity } from "@kith/adapter-contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import { createLogger } from "../apps/server/src/logger.js";
import { ProviderUsage } from "../apps/server/src/services/provider-usage.js";

const work = {
  taskId: "task-a",
  attemptId: "attempt-a",
  projectId: "project-a",
  agentId: "agent-a",
  role: "worker",
} as const;

function codex(
  input: number,
  output: number,
  cacheRead: number,
  overrides: Record<string, unknown> = {},
): RuntimeTokenUsage {
  return {
    runtime: "codex",
    kind: "cumulative",
    nativeSessionId: "thread-a",
    model: "gpt-6-luna",
    billing: "subscription",
    tokens: { input, output, cacheRead, cacheWrite: 0 },
    last: null,
    resumed: false,
    replay: false,
    ...overrides,
  };
}

describe("provider usage", () => {
  let db: Database;
  let usage: ProviderUsage;

  beforeEach(() => {
    db = new Database(":memory:", createLogger({ toStdout: false }));
    usage = new ProviderUsage(db);
  });

  afterEach(() => db.close());

  const hold = (
    runtime: "codex" | "claude",
    projectId: string,
    identity: UsageIdentity | null = null,
  ) => usage.hold(runtime, projectId, runtime, `${runtime}:default`, identity);

  it("records new increments only while reconciling Codex replays and a resumed turn", () => {
    usage.record(work, codex(100, 10, 40));
    usage.record(work, codex(100, 10, 40));
    const resumed = { ...work, attemptId: "attempt-b" };
    // A new service instance still uses the previous committed checkpoint.
    usage = new ProviderUsage(db);
    usage.record(resumed, codex(100, 10, 40, { resumed: true, replay: true }));
    usage.record(resumed, codex(160, 16, 80, { resumed: true }));
    usage.record(work, codex(130, 14, 60));
    for (const group of ["project", "task", "agent"] as const) {
      const { totals, rows } = usage.summary("codex", group, 0, null);
      expect(totals).toMatchObject({
        inputTokens: 160,
        outputTokens: 16,
        cacheReadTokens: 80,
        records: 2,
      });
      expect(rows[0]).toMatchObject(totals);
    }
  });

  it("does not attribute historical Codex usage when tracking starts on a resumed thread", () => {
    usage.record(work, codex(10_000, 1200, 8500, { resumed: true, replay: true }));
    usage.record(work, codex(10_200, 1210, 8550, { resumed: true }));
    expect(usage.summary("codex", "task", 0, work.taskId).totals).toMatchObject({
      inputTokens: 200,
      outputTokens: 10,
      cacheReadTokens: 50,
      records: 1,
    });
  });

  it("differences Claude Code's cumulative per-model totals across resume, interruption and model changes", () => {
    const claude = (
      model: string,
      input: number,
      output: number,
      usd: number,
      overrides: Partial<Extract<RuntimeTokenUsage, { kind: "cumulative" }>> = {},
    ): RuntimeTokenUsage => ({
      runtime: "claude",
      kind: "cumulative",
      nativeSessionId: "session-a",
      model,
      billing: "api-key",
      tokens: { input, output, cacheRead: 0, cacheWrite: 0 },
      last: null,
      resumed: false,
      replay: false,
      cost: { usd, basis: "list" },
      ...overrides,
    });
    const haiku = "claude-haiku-4-5";
    usage.record(work, claude(haiku, 100, 10, 0.001));
    usage.record(work, claude(haiku, 100, 10, 0.001)); // repeated result
    // An interrupted turn's late result and the next turn's still difference correctly.
    usage.record(work, claude(haiku, 150, 20, 0.0016));
    // The model changes mid-session: the new model starts from zero.
    usage.record(work, claude("claude-sonnet-4-6", 40, 5, 0.0004));
    usage.record(work, claude(haiku, 150, 20, 0.0016));
    // A retry resumes the same session: its first result carries the transcript's totals.
    usage = new ProviderUsage(db);
    usage.record(
      { ...work, attemptId: "attempt-b" },
      claude(haiku, 200, 30, 0.0021, { resumed: true }),
    );
    // A crashed result reports zeros; it is not a reset.
    usage.record(work, claude(haiku, 0, 0, 0));
    // /clear restarts the running total.
    usage.record(work, claude(haiku, 20, 2, 0.0002));
    const totals = usage.summary("claude", "task", 0, work.taskId).totals;
    expect(totals).toMatchObject({
      inputTokens: 260,
      outputTokens: 37,
      unpricedRecords: 0,
      records: 5,
    });
    expect(totals.estimatedApiCostUsd).toBeCloseTo(0.0027, 9);
    // Managed or unknown price tables and untracked resumed sessions are not verified prices.
    usage.record(
      { ...work, taskId: "task-m" },
      claude(haiku, 10, 1, 0.5, { cost: { usd: 0.5, basis: "managed" } }),
    );
    usage.record(
      { ...work, taskId: "task-r" },
      claude(haiku, 900, 90, 0.9, {
        resumed: true,
        last: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 },
      }),
    );
    const all = usage.summary("claude", "task", 0, null).totals;
    expect(all.unpricedRecords).toBe(2);
    expect(all.inputTokens).toBe(260 + 10 + 50);
  });

  it("counts the same work in the project and workspace and refills them independently", () => {
    const second = { ...work, taskId: "task-b", projectId: "project-b", role: "helper" } as const;
    usage.changeAllowance("codex", "", { action: "set", metric: "tokens", limit: 100 });
    usage.changeAllowance("codex", work.projectId, { action: "set", metric: "tokens", limit: 30 });
    usage.record(work, codex(20, 10, 0));
    usage.record(second, codex(50, 20, 0));
    expect(hold("codex", work.projectId)).toMatch(/workspace token/);
    expect(hold("codex", second.projectId)).toMatch(/workspace token/);
    expect(hold("claude", work.projectId)).toBeNull();

    const workspaceRefill = usage.changeAllowance("codex", "", {
      action: "refill",
      metric: "tokens",
    });
    expect(workspaceRefill.workspace.tokens).toMatchObject({ used: 0, remaining: 100 });
    expect(workspaceRefill.lifetime).toMatchObject({ inputTokens: 70, outputTokens: 30 });
    expect(hold("codex", work.projectId)).toMatch(/project token/);
    expect(hold("codex", second.projectId)).toBeNull();

    usage.record(work, codex(20, 10, 0)); // Replayed telemetry cannot spend the new balance.
    usage.record(second, codex(60, 20, 0));
    const projectRefill = usage.changeAllowance("codex", work.projectId, {
      action: "refill",
      metric: "tokens",
    });
    expect(projectRefill.project?.tokens).toMatchObject({ used: 0, remaining: 30 });
    expect(projectRefill.workspace.tokens).toMatchObject({ used: 10, remaining: 90 });
    expect(hold("codex", work.projectId)).toBeNull();
  });

  it("keeps individual USD allowances workspace-scoped and estimates using the executing model", () => {
    const priced = codex(1000, 10, 500, { billing: "api-key" });
    usage.changeAllowance("codex", "", { action: "set", metric: "cost", limit: 10_000 });
    usage.changeAllowance("codex", "", {
      action: "set",
      metric: "cost",
      model: "gpt-6-luna",
      limit: 4000,
    });
    usage.changeAllowance("codex", work.projectId, { action: "set", metric: "cost", limit: 3000 });
    usage.record(work, priced);
    usage.record(work, codex(1200, 15, 550, { billing: "api-key", model: "unpriced" }));
    const project = usage.allowances("codex", work.projectId);
    expect(project.lifetime.unpricedRecords).toBe(1);
    expect(project.modelCosts).toEqual([]);
    expect(project.workspace.cost.used).toBeCloseTo(0.00006, 10);
    expect(project.project?.cost.used).toEqual(project.workspace.cost.used);
    const workspace = usage.allowances("codex", "");
    expect(workspace.modelRates.map((row) => row.model)).toEqual(["gpt-6-luna"]);
    expect(workspace.modelCosts[0]?.balance).toMatchObject({ limit: 40, enforced: true });
    usage.changeAllowance("codex", "", { action: "refill", metric: "cost", model: "gpt-6-luna" });
    expect(usage.allowances("codex", "").modelCosts[0]?.balance.used).toBe(0);
    expect(usage.allowances("codex", "").workspace.cost.used).toBeCloseTo(0.00006, 10);
  });

  describe("dollar limits", () => {
    const apiKey = { billing: "api-key", model: "gpt-6-luna" } as const;
    const spend = (projectId: string, input: number, session = "thread-a") =>
      usage.record(
        { ...work, projectId, taskId: `task-${projectId}` },
        codex(input, 0, 0, { billing: "api-key", nativeSessionId: session }),
      );
    const set = (projectId: string, cents: number | null, model?: string) =>
      usage.changeAllowance("codex", projectId, {
        action: "set",
        metric: "cost",
        limit: cents,
        ...(model ? { model } : {}),
      });
    // gpt-6-luna input is $0.10 per million tokens: 100,000 input tokens cost 1 cent (below the
    // 272k long-context threshold, which is unpriced).

    it("checks every finite scope independently and Unlimited leaves the others in effect", () => {
      set("", 2);
      set("project-a", 1);
      set("", 10, "gpt-6-luna");
      expect(hold("codex", "project-a", apiKey)).toBeNull();
      spend("project-a", 100_000);
      expect(hold("codex", "project-a", apiKey)).toMatch(/project dollar limit/);
      expect(hold("codex", "project-b", apiKey)).toBeNull();
      spend("project-b", 100_000);
      expect(hold("codex", "project-b", apiKey)).toMatch(/workspace dollar limit/);
      set("", null); // workspace Unlimited: project and model limits stay
      expect(hold("codex", "project-b", apiKey)).toBeNull();
      expect(hold("codex", "project-a", apiKey)).toMatch(/project dollar limit/);
      set("", 2, "gpt-6-luna");
      expect(hold("codex", "project-b", apiKey)).toMatch(/gpt-6-luna model dollar limit/);
      // A model limit does not apply to another model, but the project limit does, and that
      // model has no verified price.
      const terra = { billing: "api-key", model: "gpt-6.1-terra" } as const;
      expect(hold("codex", "project-b", terra)).toBeNull();
      expect(hold("codex", "project-c", terra)).toBeNull();
      set("project-c", 50);
      expect(hold("codex", "project-c", terra)).toMatch(/no verified price for gpt-6.1-terra/);
    });

    it("ignores dollar limits for subscriptions and holds unknown billing", () => {
      set("", 1);
      spend("project-a", 100_000);
      expect(
        hold("codex", "project-a", { billing: "subscription", model: "gpt-6-luna" }),
      ).toBeNull();
      expect(hold("codex", "project-a", { billing: "unknown", model: "gpt-6-luna" })).toMatch(
        /could not verify whether this agent is billed by API key or subscription/,
      );
      // Token limits apply to subscription work too.
      usage.changeAllowance("codex", "", { action: "set", metric: "tokens", limit: 10 });
      spend("project-a", 100, "thread-c");
      expect(hold("codex", "project-a", { billing: "subscription", model: "gpt-6-luna" })).toMatch(
        /workspace token allowance/,
      );
    });

    it("lets an in-flight turn settle above the limit and holds the next one", () => {
      set("project-a", 1);
      spend("project-a", 90_000);
      expect(hold("codex", "project-a", apiKey)).toBeNull();
      spend("project-a", 250_000, "thread-b"); // the admitted turn overshoots
      const balance = usage.allowances("codex", "project-a").project!.cost;
      expect(balance.used).toBeCloseTo(0.034, 9);
      expect(balance.remaining).toBe(0);
      expect(hold("codex", "project-a", apiKey)).toMatch(/project dollar limit/);
    });

    it("holds when API usage in the window has no verified price, until a refill", () => {
      set("", 1000);
      usage.record(work, codex(1000, 10, 0, { billing: "api-key", model: "gpt-6.1-terra" }));
      expect(hold("codex", "project-a", apiKey)).toMatch(/no verified price.*Refresh/);
      usage.changeAllowance("codex", "", { action: "refill", metric: "cost" });
      expect(hold("codex", "project-a", apiKey)).toBeNull();
    });

    it("refills one scope while another stays exhausted, keeping lifetime history", () => {
      set("", 1);
      set("project-a", 1);
      spend("project-a", 100_000);
      usage.changeAllowance("codex", "", { action: "refill", metric: "cost" });
      expect(hold("codex", "project-a", apiKey)).toMatch(/project dollar limit/);
      expect(hold("codex", "project-b", apiKey)).toBeNull();
      const after = usage.allowances("codex", "project-a");
      expect(after.workspace.cost.used).toBe(0);
      expect(after.lifetime.estimatedApiCostUsd).toBeCloseTo(0.01, 9);
    });

    it("uses the last identity for the account before a session opens, and waits without one", () => {
      set("", 1);
      spend("project-a", 100_000);
      expect(hold("codex", "project-a")).toBeNull();
      expect(hold("codex", "project-a", apiKey)).toMatch(/workspace dollar limit/);
      expect(hold("codex", "project-a")).toMatch(/workspace dollar limit/);
    });

    it("keeps a limit from before enforcement reporting-only until a refill", () => {
      set("", 1);
      db.raw.prepare("UPDATE provider_allowances SET enforced_after = NULL").run();
      spend("project-a", 100_000);
      expect(usage.allowances("codex", "").workspace.cost).toMatchObject({
        enforced: false,
        refillToEnforce: true,
      });
      expect(hold("codex", "project-a", apiKey)).toBeNull();
      usage.changeAllowance("codex", "", { action: "set", metric: "cost", limit: 2 });
      expect(usage.allowances("codex", "").workspace.cost.enforced).toBe(false);
      usage.changeAllowance("codex", "", { action: "refill", metric: "cost" });
      expect(usage.allowances("codex", "").workspace.cost).toMatchObject({
        enforced: true,
        refillToEnforce: false,
      });
    });

    it("matches a Claude alias limit to its dated model", () => {
      usage.changeAllowance("claude", "", {
        action: "set",
        metric: "cost",
        model: "haiku",
        limit: 1,
      });
      usage.record(work, {
        runtime: "claude",
        kind: "cumulative",
        nativeSessionId: "s",
        model: "claude-haiku-4-5-20251001",
        billing: "api-key",
        tokens: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
        last: null,
        resumed: false,
        replay: false,
        cost: { usd: 0.02, basis: "list" },
      });
      expect(hold("claude", "project-a", { billing: "api-key", model: "haiku" })).toMatch(
        /haiku model dollar limit/,
      );
    });
  });
});

describe("Claude Code billing from session account metadata", () => {
  it("separates API keys, subscriptions and unknown billing", async () => {
    const { claudeBilling } = await import("../apps/server/src/adapters/claude/claude-adapter.js");
    const first = { apiProvider: "firstParty" };
    expect(claudeBilling({ ...first, apiKeySource: "ANTHROPIC_API_KEY" })).toBe("api-key");
    expect(claudeBilling({ ...first, apiKeySource: "apiKeyHelper" })).toBe("api-key");
    expect(claudeBilling({ ...first, apiKeySource: "/login managed key" })).toBe("api-key");
    expect(claudeBilling({ ...first, apiKeySource: "none", subscriptionType: "max" })).toBe(
      "subscription",
    );
    // "none" alone may be a bearer token or gateway; "oauth" is a legacy value.
    expect(claudeBilling({ ...first, apiKeySource: "none" })).toBe("unknown");
    expect(claudeBilling({ ...first, apiKeySource: "oauth" })).toBe("unknown");
    expect(claudeBilling({ apiProvider: "bedrock", apiKeySource: "ANTHROPIC_API_KEY" })).toBe(
      "unknown",
    );
    expect(claudeBilling({ apiKeySource: "ANTHROPIC_API_KEY" })).toBe("unknown");
    expect(claudeBilling(undefined)).toBe("unknown");
  });
});

describe("allowance holds in waiting reasons", () => {
  it("reads every hold the turn gate writes, so the task page can offer its fix", async () => {
    const { parseAllowanceHold } = await import("@kith/contracts");
    const db = new Database(":memory:", createLogger({ toStdout: false }));
    const usage = new ProviderUsage(db);
    const work = {
      taskId: "t",
      attemptId: "a",
      projectId: "p",
      agentId: null,
      role: "worker",
    } as const;
    const spend = (billing: "api-key" | "subscription", model = "gpt-6-luna") =>
      usage.record(work, {
        runtime: "codex",
        kind: "cumulative",
        nativeSessionId: `s-${Math.random()}`,
        model,
        billing,
        tokens: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        last: null,
        resumed: false,
        replay: false,
      });
    const label = "Codex";
    const hold = (identity: { billing: "api-key" | "unknown" | "subscription"; model: string }) =>
      usage.hold("codex", "p", label, "k", identity);
    usage.changeAllowance("codex", "p", { action: "set", metric: "tokens", limit: 10 });
    spend("subscription");
    expect(parseAllowanceHold(hold({ billing: "subscription", model: "gpt-6-luna" }))).toEqual({
      runtime: "codex",
      scope: "project",
      model: null,
      metric: "tokens",
      kind: "reached",
    });
    usage.changeAllowance("codex", "p", { action: "set", metric: "tokens", limit: null });
    usage.changeAllowance("codex", "", {
      action: "set",
      metric: "cost",
      model: "gpt-6-luna",
      limit: 1,
    });
    spend("api-key");
    expect(parseAllowanceHold(hold({ billing: "api-key", model: "gpt-6-luna" }))).toMatchObject({
      scope: "model",
      model: "gpt-6-luna",
      metric: "cost",
      kind: "reached",
    });
    expect(parseAllowanceHold(hold({ billing: "unknown", model: "gpt-6-luna" }))).toMatchObject({
      scope: "model",
      metric: "cost",
      kind: "unverified",
    });
    usage.changeAllowance("codex", "", {
      action: "set",
      metric: "cost",
      model: "gpt-6-luna",
      limit: null,
    });
    usage.changeAllowance("codex", "", { action: "set", metric: "cost", limit: 500 });
    spend("api-key", "gpt-6.1-terra");
    expect(parseAllowanceHold(hold({ billing: "api-key", model: "gpt-6-luna" }))).toMatchObject({
      scope: "workspace",
      metric: "cost",
      kind: "unverified",
    });
    expect(parseAllowanceHold("Waiting: free memory is below the memory reserve")).toBeNull();
    db.close();
  });
});

describe("OpenCode turn usage", () => {
  it("counts tokens for every source, prices only metered API use, and never prices local models", () => {
    const db = new Database(":memory:", createLogger({ toStdout: false }));
    const usage = new ProviderUsage(db);
    const work = {
      taskId: "t",
      attemptId: "a",
      projectId: "p",
      agentId: null,
      role: "worker",
    } as const;
    const turn = (
      reportId: string,
      model: string,
      billing: "api-key" | "subscription" | "local" | "unknown",
      costUsd: number | null,
    ): RuntimeTokenUsage => ({
      runtime: "opencode",
      kind: "turn",
      nativeSessionId: "s",
      reportId,
      model,
      billing,
      tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
      costUsd,
    });
    usage.record(work, turn("t1", "openrouter/x", "api-key", 0.004));
    usage.record(work, turn("t1", "openrouter/x", "api-key", 0.004)); // repeated report
    usage.record(work, turn("t2", "opencode-go/y", "subscription", 0.01));
    usage.record(work, turn("t3", "intuition/z", "local", null));
    usage.record(work, turn("t4", "opencode/w", "api-key", null));
    const totals = usage.summary("opencode", "task", 0, null).totals;
    expect(totals).toMatchObject({ inputTokens: 400, outputTokens: 40, records: 4 });
    expect(totals.estimatedApiCostUsd).toBeCloseTo(0.004, 9);
    // Only the metered turn without a cost is unpriced; subscription and local are not.
    expect(totals.unpricedRecords).toBe(1);
    // Token limits now apply to OpenCode; dollar limits stay reporting-only.
    const allowances = usage.allowances("opencode", "");
    expect(allowances.workspace.tokens.enforced).toBe(true);
    expect(allowances.workspace.cost.enforced).toBe(false);
    db.close();
  });
});

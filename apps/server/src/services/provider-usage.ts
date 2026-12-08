import type { RuntimeTokenUsage, UsageIdentity } from "@kith/adapter-contract";
import type {
  AllowanceBalance,
  AllowanceChange,
  AllowanceMetric,
  ProviderAllowances,
  ProviderUsageSummary,
  RuntimeName,
  UsageGroup,
} from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { Database } from "../db/database.js";

export function tokenCounts(
  input: unknown,
  output: unknown,
  cacheRead: unknown = 0,
  cacheWrite: unknown = 0,
) {
  if (
    typeof input !== "number" ||
    !Number.isSafeInteger(input) ||
    input < 0 ||
    typeof output !== "number" ||
    !Number.isSafeInteger(output) ||
    output < 0 ||
    typeof cacheRead !== "number" ||
    !Number.isSafeInteger(cacheRead) ||
    cacheRead < 0 ||
    typeof cacheWrite !== "number" ||
    !Number.isSafeInteger(cacheWrite) ||
    cacheWrite < 0 ||
    cacheRead + cacheWrite > input
  )
    return null;
  return { input, output, cacheRead, cacheWrite };
}

type Counts = NonNullable<ReturnType<typeof tokenCounts>>;
type Work = {
  taskId: string;
  attemptId: string;
  projectId: string;
  agentId: string | null;
  role: "supervisor" | "implementation" | "preparation" | "worker" | "helper";
};

const zero: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function difference(total: Counts, previous: Counts) {
  return tokenCounts(
    total.input - previous.input,
    total.output - previous.output,
    total.cacheRead - previous.cacheRead,
    total.cacheWrite - previous.cacheWrite,
  );
}

// Standard first-party text rates, in USD per million tokens. The rate used is stored
// with the record so upgrading the table does not reprice earlier work.
function ratesFor(runtime: RuntimeName, model: string | null, counts: Counts) {
  if (runtime === "codex" && model === "gpt-6-luna" && !counts.cacheWrite) {
    return {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0,
      source: "https://developers.openai.com/api/docs/models/gpt-6-luna",
    };
  }
  return null;
}

const metricExpressions = {
  tokens: "input_tokens + output_tokens",
  cost: "estimated_cost_nanos",
} as const;
const amountMultiplier = { tokens: 1, cost: 100 };
const usageDivisor = { tokens: 1, cost: 1_000_000_000 };
const supportsTokenLimits = (runtime: RuntimeName) =>
  runtime === "codex" || runtime === "claude" || runtime === "opencode" || runtime === "pi";
/** Runtimes whose billing mode and per-model cost Kith can verify before and after a turn. */
const supportsCostLimits = (runtime: RuntimeName) => runtime === "codex" || runtime === "claude";
const CLAUDE_ALIASES = new Set(["haiku", "sonnet", "opus"]);

/** Whether Kith can price this model before sending a turn. */
export function pricingSupported(runtime: RuntimeName, model: string | null): boolean {
  if (!model) return false;
  if (runtime === "codex") return model === "gpt-6-luna";
  // Claude Code prices its own first-party models from its built-in list; a result whose
  // price table was not found ('unknown') stays unpriced and holds later turns.
  if (runtime === "claude") return CLAUDE_ALIASES.has(model) || model.startsWith("claude-");
  return false;
}

/** SQL matching a model allowance; a Claude alias covers that family's dated ids. */
function modelMatch(runtime: RuntimeName, model: string) {
  return runtime === "claude" && CLAUDE_ALIASES.has(model)
    ? { sql: "(model = ? OR model LIKE ?)", params: [model, `claude-${model}-%`] }
    : { sql: "model = ?", params: [model] };
}

function modelApplies(runtime: RuntimeName, allowance: string, model: string) {
  return (
    allowance === model ||
    (runtime === "claude" &&
      CLAUDE_ALIASES.has(allowance) &&
      model.startsWith(`claude-${allowance}-`)) ||
    (runtime === "claude" && CLAUDE_ALIASES.has(model) && allowance.startsWith(`claude-${model}-`))
  );
}

type Checkpoint = { tokens: Counts; costUsd?: number | null };

const totalsSql = `
  COALESCE(SUM(input_tokens), 0) AS inputTokens,
  COALESCE(SUM(output_tokens), 0) AS outputTokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
  SUM(estimated_cost_nanos) / 1000000000.0 AS estimatedApiCostUsd,
  COUNT(*) FILTER (WHERE billing NOT IN ('subscription', 'local') AND estimated_cost_nanos IS NULL) AS unpricedRecords,
  COUNT(*) AS records
`;

const groups = {
  provider: ["u.runtime", "u.runtime", "NULL"],
  project: ["u.project_id", "p.name", "p.id"],
  task: ["u.task_id", "t.title", "t.id"],
  agent: [
    "COALESCE(u.agent_id, 'helper:' || COALESCE(u.model, 'unknown'))",
    "COALESCE(a.name, CASE WHEN u.agent_id IS NULL THEN 'Helper agents' || COALESCE(' · ' || u.model, '') END)",
    "a.id",
  ],
} as const;

/** Durable usage separate from the live event stream. Store deltas and move the checkpoint atomically. */
export class ProviderUsage {
  constructor(private readonly database: Database) {}

  record(work: Work, report: RuntimeTokenUsage) {
    this.database.transaction((db) => {
      // Claude Code reports each model's running total separately.
      const key = JSON.stringify(
        report.runtime === "claude"
          ? [report.runtime, work.taskId, report.nativeSessionId, report.model]
          : [report.runtime, work.taskId, report.nativeSessionId],
      );
      if (report.kind === "turn") {
        // Reported once per turn, so the report id deduplicates it; no checkpoint needed.
        const turn = report.tokens;
        if (!turn.input && !turn.output) return;
        const priced =
          report.billing === "api-key" && typeof report.costUsd === "number" && report.costUsd >= 0;
        this.insert(
          db,
          work,
          report,
          JSON.stringify([key, report.reportId]),
          turn,
          priced ? Math.round(report.costUsd! * 1e9) : null,
          priced ? { source: "OpenCode's own cost estimate" } : null,
        );
        return;
      }
      const counts: Counts = report.tokens;
      // A crashed or failed start can report zeroed totals; they are not a reset.
      if (report.runtime === "claude" && !counts.input && !counts.output) return;
      const row = db
        .prepare("SELECT tokens_json FROM provider_usage_checkpoints WHERE session_key = ?")
        .get(key) as { tokens_json: string } | undefined;
      const parsed = row ? JSON.parse(row.tokens_json) : undefined;
      const previous: Checkpoint | undefined = parsed
        ? "tokens" in parsed
          ? parsed
          : { tokens: parsed }
        : undefined;
      // A historical snapshot received when opening a session initializes the checkpoint.
      // A resumed session we never tracked attributes only its most recent request.
      let estimatedBaseline = false;
      let baseline: Checkpoint;
      if (previous) baseline = previous;
      else if (report.replay) baseline = { tokens: counts, costUsd: report.cost?.usd ?? null };
      else if (report.resumed) {
        estimatedBaseline = true;
        baseline = { tokens: (report.last && difference(counts, report.last)) ?? counts };
      } else baseline = { tokens: zero, costUsd: 0 };
      let delta = difference(counts, baseline.tokens);
      // Claude Code restarts its running totals after /clear: what follows is new usage.
      if (!delta && report.runtime === "claude" && previous) {
        baseline = { tokens: zero, costUsd: 0 };
        delta = counts;
      }
      if (!delta || (previous && delta.input === 0 && delta.output === 0)) return;
      db.prepare(`
        INSERT INTO provider_usage_checkpoints (session_key, tokens_json) VALUES (?, ?)
        ON CONFLICT (session_key) DO UPDATE SET tokens_json = excluded.tokens_json
      `).run(key, JSON.stringify({ tokens: counts, costUsd: report.cost?.usd ?? null }));
      if (report.replay || (!delta.input && !delta.output)) return;
      const source = JSON.stringify([key, counts]);
      let costNanos: number | null = null;
      let rates: object | null = null;
      if (report.billing === "api-key" && report.runtime === "codex") {
        // Long-context requests are priced higher; a delta within the standard window
        // guarantees every request in it was.
        const table = delta.input <= 272_000 ? ratesFor(report.runtime, report.model, delta) : null;
        if (table) {
          rates = table;
          costNanos = Math.round(
            1000 *
              ((delta.input - delta.cacheRead - delta.cacheWrite) * table.input +
                delta.output * table.output +
                delta.cacheRead * table.cacheRead +
                delta.cacheWrite * table.cacheWrite),
          );
        }
      }
      if (report.billing === "api-key" && report.runtime === "claude") {
        // The SDK prices cache writes by lifetime and long context itself. Only its own list
        // prices are a verified estimate; a managed or unmatched price table is not.
        const before = baseline.costUsd;
        if (
          !estimatedBaseline &&
          report.cost?.basis === "list" &&
          typeof before === "number" &&
          report.cost.usd >= before
        ) {
          costNanos = Math.round((report.cost.usd - before) * 1e9);
          rates = { source: "Claude Code list prices (Agent SDK costUSD)" };
        }
      }
      this.insert(db, work, report, source, delta, costNanos, rates);
    });
  }

  private insert(
    db: Database["raw"],
    work: Work,
    report: RuntimeTokenUsage,
    source: string,
    delta: Counts,
    costNanos: number | null,
    rates: object | null,
  ) {
    db.prepare(`
        INSERT INTO provider_usage_records (
          source_id, recorded_at, project_id, task_id, attempt_id, agent_id, role, runtime,
          model, billing, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          estimated_cost_nanos, rates_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_id) DO NOTHING
      `).run(
      source,
      Date.now(),
      work.projectId,
      work.taskId,
      work.attemptId,
      work.agentId,
      work.role,
      report.runtime,
      report.model,
      report.billing,
      delta.input,
      delta.output,
      delta.cacheRead,
      delta.cacheWrite,
      costNanos,
      rates ? JSON.stringify(rates) : null,
    );
  }

  summary(
    runtime: RuntimeName | null,
    group: UsageGroup,
    since: number,
    taskId: string | null,
  ): ProviderUsageSummary {
    const [id, label, target] = groups[group];
    const where =
      "WHERE (? IS NULL OR u.runtime = ?) AND u.recorded_at >= ? AND (? IS NULL OR u.task_id = ?)";
    const params = [runtime, runtime, since, taskId, taskId] as const;
    return this.database.read((db) => ({
      totals: db
        .prepare(`SELECT ${totalsSql} FROM provider_usage_records u ${where}`)
        .get(...params) as unknown as ProviderUsageSummary["totals"],
      rows: db
        .prepare(`
        SELECT ${id} AS id, COALESCE(${label}, ${id}) AS label, ${target} AS targetId, ${totalsSql}
        FROM provider_usage_records u
        LEFT JOIN projects p ON p.id = u.project_id
        LEFT JOIN tasks t ON t.id = u.task_id
        LEFT JOIN project_agents a ON a.id = u.agent_id
        ${where}
        GROUP BY ${id}, ${label}, ${target}
        ORDER BY inputTokens + outputTokens DESC, label, id
      `)
        .all(...params) as unknown as ProviderUsageSummary["rows"],
    }));
  }

  private used(
    runtime: RuntimeName,
    projectId: string,
    model: string,
    metric: AllowanceMetric,
    after: number,
  ): number {
    const row = this.database.raw
      .prepare(`
      SELECT COALESCE(SUM(${metricExpressions[metric]}), 0) AS amount
      FROM provider_usage_records
      WHERE runtime = ? AND rowid > ?
        ${projectId ? "AND project_id = ?" : ""}
        ${model ? `AND ${modelMatch(runtime, model).sql}` : ""}
    `)
      .get(
        runtime,
        after,
        ...(projectId ? [projectId] : []),
        ...(model ? modelMatch(runtime, model).params : []),
      ) as {
      amount: number;
    };
    return row.amount / usageDivisor[metric];
  }

  private limit(runtime: RuntimeName, projectId: string, model: string, metric: AllowanceMetric) {
    return this.database.raw
      .prepare(`
      SELECT limit_units, refilled_after, enforced_after FROM provider_allowances
      WHERE runtime = ? AND project_id = ? AND model = ? AND metric = ?
    `)
      .get(runtime, projectId, model, metric) as
      | { limit_units: number; refilled_after: number; enforced_after: number | null }
      | undefined;
  }

  private balance(
    runtime: RuntimeName,
    projectId: string,
    model: string,
    metric: AllowanceMetric,
  ): AllowanceBalance {
    const rule = this.limit(runtime, projectId, model, metric);
    const limit = rule ? rule.limit_units / amountMultiplier[metric] : null;
    const after = rule?.refilled_after ?? 0;
    const used = this.used(runtime, projectId, model, metric, after);
    const unpricedRecords =
      metric === "cost"
        ? (
            this.database.raw
              .prepare(`
      SELECT COUNT(*) AS count FROM provider_usage_records
      WHERE runtime = ? AND rowid > ? AND billing NOT IN ('subscription', 'local') AND estimated_cost_nanos IS NULL
      ${projectId ? "AND project_id = ?" : ""}
      ${model ? `AND (${modelMatch(runtime, model).sql} OR model IS NULL)` : ""}
    `)
              .get(
                runtime,
                after,
                ...(projectId ? [projectId] : []),
                ...(model ? modelMatch(runtime, model).params : []),
              ) as { count: number }
          ).count
        : 0;
    return {
      limit,
      used,
      unpricedRecords,
      remaining: limit === null || unpricedRecords > 0 ? null : Math.max(0, limit - used),
      // A cost limit set before enforcement existed counts history Kith cannot verify; it
      // stays reporting-only until a refill starts a verified window.
      enforced:
        metric === "tokens"
          ? supportsTokenLimits(runtime)
          : supportsCostLimits(runtime) && (!rule || rule.enforced_after !== null),
      refillToEnforce:
        metric === "cost" && supportsCostLimits(runtime) && !!rule && rule.enforced_after === null,
    };
  }

  allowances(runtime: RuntimeName, projectId: string): ProviderAllowances {
    return this.database.read((db) => {
      const scope = (id: string) => ({
        cost: this.balance(runtime, id, "", "cost"),
        tokens: this.balance(runtime, id, "", "tokens"),
      });
      const modelCosts = (
        db
          .prepare(`
        SELECT model FROM provider_allowances
        WHERE runtime = ? AND project_id = '' AND model != '' AND metric = 'cost'
        ORDER BY model
      `)
          .all(runtime) as { model: string }[]
      ).map(({ model }) => ({ model, balance: this.balance(runtime, "", model, "cost") }));
      const lifetime = db
        .prepare(`
        SELECT ${totalsSql} FROM provider_usage_records
        WHERE runtime = ? ${projectId ? "AND project_id = ?" : ""}
      `)
        .get(
          runtime,
          ...(projectId ? [projectId] : []),
        ) as unknown as ProviderAllowances["lifetime"];
      const priced = db
        .prepare(`
        SELECT model, rates_json, SUM(estimated_cost_nanos) / 1000000000.0 AS estimateUsd
        FROM provider_usage_records
        WHERE runtime = ? AND rates_json IS NOT NULL ${projectId ? "AND project_id = ?" : ""}
        GROUP BY model, rates_json
        ORDER BY model
      `)
        .all(runtime, ...(projectId ? [projectId] : [])) as {
        model: string;
        rates_json: string;
        estimateUsd: number;
      }[];
      return {
        workspace: scope(""),
        project: projectId ? scope(projectId) : null,
        modelCosts: projectId ? [] : modelCosts,
        lifetime,
        modelRates: priced.map(({ model, rates_json, estimateUsd }) => ({
          model,
          rates: JSON.parse(rates_json),
          estimateUsd,
        })),
      };
    });
  }

  changeAllowance(runtime: RuntimeName, projectId: string, change: AllowanceChange) {
    const model = change.model ?? "";
    if (model && (projectId || change.metric !== "cost"))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Individual model cost limits are workspace-wide.",
      );
    if (change.metric === "tokens" && !supportsTokenLimits(runtime))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "This provider does not report reliable token usage.",
      );
    this.database.transaction((db) => {
      const current = this.limit(runtime, projectId, model, change.metric);
      if (change.action === "refill" && !current)
        throw new HarnessError("VALIDATION_ERROR", "Set a limit before refreshing it.");
      if (change.action === "set" && change.limit === null) {
        db.prepare(`
          DELETE FROM provider_allowances WHERE runtime = ? AND project_id = ? AND model = ? AND metric = ?
        `).run(runtime, projectId, model, change.metric);
        return;
      }
      const boundary = (
        db
          .prepare("SELECT COALESCE(MAX(rowid), 0) AS latest FROM provider_usage_records")
          .get() as { latest: number }
      ).latest;
      db.prepare(`
        INSERT INTO provider_allowances
          (runtime, project_id, model, metric, limit_units, refilled_after, enforced_after)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (runtime, project_id, model, metric) DO UPDATE SET
          limit_units = excluded.limit_units, refilled_after = excluded.refilled_after,
          enforced_after = excluded.enforced_after
      `).run(
        runtime,
        projectId,
        model,
        change.metric,
        change.action === "refill" ? current!.limit_units : change.limit!,
        change.action === "refill" ? boundary : (current?.refilled_after ?? boundary),
        // A new limit or a refill starts a window Kith can verify; editing keeps the window.
        change.action === "refill" || !current ? boundary : current.enforced_after,
      );
    });
    return this.allowances(runtime, projectId);
  }

  private readonly identities = new Map<string, UsageIdentity>();

  /**
   * Why the next turn for this provider must wait, or null. Token limits apply to all work;
   * dollar limits only to API-key work. Every finite allowance is checked on its own, so an
   * Unlimited one leaves the others in effect. `identity` comes from the open session; before
   * a session opens, the last one seen for the same account stands in, and without one the
   * dollar checks wait for the session to report its billing.
   */
  hold(
    runtime: RuntimeName,
    projectId: string,
    label: string,
    accountKey: string,
    identity?: UsageIdentity | null,
  ): string | null {
    if (identity) this.identities.set(accountKey, identity);
    if (supportsTokenLimits(runtime))
      for (const scope of ["workspace", "project"] as const) {
        const id = scope === "project" ? projectId : "";
        const rule = this.limit(runtime, id, "", "tokens");
        if (rule && this.used(runtime, id, "", "tokens", rule.refilled_after) >= rule.limit_units)
          return `Waiting: ${label} reached its ${scope} token allowance. Refresh the allowance to continue.`;
      }
    if (!supportsCostLimits(runtime)) return null;
    const known = identity ?? this.identities.get(accountKey) ?? null;
    const model = known?.model ?? null;
    const scopes = [
      { name: "workspace", projectId: "", model: "" },
      { name: "project", projectId, model: "" },
      ...(
        this.database.raw
          .prepare(`
        SELECT model FROM provider_allowances
        WHERE runtime = ? AND project_id = '' AND model != '' AND metric = 'cost'
      `)
          .all(runtime) as { model: string }[]
      )
        // An unknown model could be any of them.
        .filter((rule) => !model || modelApplies(runtime, rule.model, model))
        .map((rule) => ({ name: `${rule.model} model`, projectId: "", model: rule.model })),
    ]
      .map((scope) => ({
        ...scope,
        rule: this.limit(runtime, scope.projectId, scope.model, "cost"),
      }))
      .filter((scope) => scope.rule && scope.rule.enforced_after !== null);
    if (!scopes.length || !known || known.billing === "subscription" || known.billing === "local")
      return null;
    const first = scopes[0]!.name;
    if (known.billing === "unknown")
      return `Waiting: ${label} has an active ${first} dollar limit, and Kith could not verify whether this agent is billed by API key or subscription. Remove the limit or use a verified login to continue.`;
    if (!pricingSupported(runtime, model))
      return `Waiting: ${label} has an active ${first} dollar limit, and Kith has no verified price for ${model ?? "the model this agent uses"}. Remove the limit or choose a priced model to continue.`;
    for (const scope of scopes) {
      const rule = scope.rule!;
      const balance = this.balance(runtime, scope.projectId, scope.model, "cost");
      if (balance.unpricedRecords > 0)
        return `Waiting: ${label}'s ${scope.name} dollar limit cannot be checked because API usage since its last refresh has no verified price. Refresh it to start a verified window.`;
      if (balance.used * 100 >= rule.limit_units)
        return `Waiting: ${label} reached its ${scope.name} dollar limit. Refresh the allowance to continue.`;
    }
    return null;
  }
}

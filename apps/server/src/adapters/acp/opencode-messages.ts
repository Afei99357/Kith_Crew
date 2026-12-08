import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tokenCounts } from "../../services/provider-usage.js";

/** OpenCode keeps its sessions in the user's XDG data folder, sandboxed or not. */
export function opencodeDatabasePath(): string {
  const data = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(data, "opencode", "opencode.db");
}

export interface OpenCodeMessageUsage {
  id: string;
  /** "provider/model", the form Kith selects models in. */
  model: string | null;
  tokens: NonNullable<ReturnType<typeof tokenCounts>>;
  cost: number | null;
}

/**
 * Each assistant message (one per model step) with its own model, tokens and cost. ACP's
 * prompt response only carries the last step's usage, so a turn that called tools would be
 * undercounted; the stored messages cover every step. Read-only, and null when unavailable
 * (another OpenCode version, a missing or locked database), so callers can fall back.
 */
export function readAssistantUsage(
  databasePath: string,
  sessionId: string,
  since: number,
): OpenCodeMessageUsage[] | null {
  if (!existsSync(databasePath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    const v2 = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'session_v2'").get());
    const rows = db
      .prepare(
        v2
          ? "SELECT id, data FROM session_message WHERE session_id = ? AND time_created >= ? AND type = 'assistant' ORDER BY time_created, id"
          : "SELECT id, data FROM message WHERE session_id = ? AND time_created >= ? ORDER BY time_created, id",
      )
      .all(sessionId, since) as Array<{ id: string; data: string }>;
    const usage: OpenCodeMessageUsage[] = [];
    for (const row of rows) {
      const message = JSON.parse(row.data) as {
        role?: string;
        providerID?: string;
        modelID?: string;
        model?: { providerID?: string; id?: string };
        cost?: unknown;
        tokens?: {
          input?: number;
          output?: number;
          reasoning?: number;
          cache?: { read?: number; write?: number };
        };
      };
      if ((!v2 && message.role !== "assistant") || !message.tokens) continue;
      const read = message.tokens.cache?.read ?? 0;
      const write = message.tokens.cache?.write ?? 0;
      // OpenCode counts input without cache and reasoning apart from output; Kith stores input
      // with cache included and bills reasoning as output.
      const tokens = tokenCounts(
        (message.tokens.input ?? 0) + read + write,
        (message.tokens.output ?? 0) + (message.tokens.reasoning ?? 0),
        read,
        write,
      );
      if (!tokens || (!tokens.input && !tokens.output)) continue;
      const provider = message.model?.providerID ?? message.providerID;
      const model = message.model?.id ?? message.modelID;
      usage.push({
        id: row.id,
        model: provider && model ? `${provider}/${model}` : null,
        tokens,
        cost: typeof message.cost === "number" && message.cost >= 0 ? message.cost : null,
      });
    }
    return usage;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

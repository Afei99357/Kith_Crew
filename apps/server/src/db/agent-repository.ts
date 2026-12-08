import type { ProjectAgent, RuntimeName } from "@kith/contracts";
import type { Database } from "./database.js";
import { nowIso } from "./database.js";
import { newId } from "./repositories.js";

interface AgentRow {
  id: string;
  project_id: string;
  name: string;
  runtime: string;
  profile_id: string | null;
  provider: string | null;
  model: string | null;
  reasoning_effort: string | null;
  enabled: number;
  is_default: number;
  color: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function mapAgent(row: AgentRow): ProjectAgent {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    runtime: row.runtime as RuntimeName,
    profileId: row.profile_id,
    provider: row.provider,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    enabled: row.enabled === 1,
    isDefault: row.is_default === 1,
    color: row.color,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AgentRepository {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.raw;
  }

  list(projectId: string): ProjectAgent[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM project_agents WHERE project_id = ? ORDER BY is_default DESC, sort_order, name",
        )
        .all(projectId) as unknown as AgentRow[]
    ).map(mapAgent);
  }

  get(id: string): ProjectAgent | null {
    const row = this.db.prepare("SELECT * FROM project_agents WHERE id = ?").get(id) as
      | AgentRow
      | undefined;
    return row ? mapAgent(row) : null;
  }

  findByProject(projectId: string, name: string): ProjectAgent | null {
    const row = this.db
      .prepare("SELECT * FROM project_agents WHERE project_id = ? AND name = ?")
      .get(projectId, name) as AgentRow | undefined;
    return row ? mapAgent(row) : null;
  }

  create(input: {
    projectId: string;
    name: string;
    runtime: RuntimeName;
    profileId: string | null;
    provider: string | null;
    model: string | null;
    reasoningEffort: string | null;
    enabled: boolean;
    isDefault: boolean;
    color: string;
  }): ProjectAgent {
    const id = newId("agt");
    const now = nowIso();
    return this.database.transaction(() => {
      if (input.isDefault) {
        this.db
          .prepare("UPDATE project_agents SET is_default = 0, updated_at = ? WHERE project_id = ?")
          .run(now, input.projectId);
      }
      const orderRow = this.db
        .prepare(
          "SELECT COALESCE(MAX(sort_order), 0) AS value FROM project_agents WHERE project_id = ?",
        )
        .get(input.projectId) as { value: number };
      this.db
        .prepare(
          `INSERT INTO project_agents (id, project_id, name, runtime, profile_id, provider, model,
            reasoning_effort, enabled, is_default, color, sort_order, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          input.projectId,
          input.name,
          input.runtime,
          input.profileId,
          input.provider,
          input.model,
          input.reasoningEffort,
          input.enabled ? 1 : 0,
          input.isDefault ? 1 : 0,
          input.color,
          orderRow.value + 1,
          now,
          now,
        );
      return this.get(id)!;
    });
  }

  update(
    id: string,
    patch: Partial<{
      name: string;
      runtime: RuntimeName;
      profileId: string | null;
      provider: string | null;
      model: string | null;
      reasoningEffort: string | null;
      enabled: boolean;
      isDefault: boolean;
      color: string;
    }>,
  ): ProjectAgent {
    const current = this.get(id);
    if (!current) throw new Error(`Agent ${id} not found`);
    const next = { ...current, ...patch, updatedAt: nowIso() };
    return this.database.transaction(() => {
      if (patch.isDefault === true) {
        this.db
          .prepare("UPDATE project_agents SET is_default = 0, updated_at = ? WHERE project_id = ?")
          .run(next.updatedAt, current.projectId);
      }
      this.db
        .prepare(
          `UPDATE project_agents SET name=?, runtime=?, profile_id=?, provider=?, model=?,
            reasoning_effort=?, enabled=?, is_default=?, color=?, updated_at=? WHERE id=?`,
        )
        .run(
          next.name,
          next.runtime,
          next.profileId,
          next.provider,
          next.model,
          next.reasoningEffort,
          next.enabled ? 1 : 0,
          next.isDefault ? 1 : 0,
          next.color,
          next.updatedAt,
          id,
        );
      return this.get(id)!;
    });
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM project_agents WHERE id = ?").run(id);
  }

  count(projectId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM project_agents WHERE project_id = ?")
      .get(projectId) as { count: number };
    return row.count;
  }
}

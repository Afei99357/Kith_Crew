import type { Skill, SkillRole, TaskSkillSnapshot } from "@kith/contracts";
import type { Database } from "./database.js";
import { nowIso } from "./database.js";
import { newId } from "./repositories.js";

interface SkillRow {
  id: string;
  project_id: string | null;
  name: string;
  description: string;
  directory: string;
  content_hash: string;
  built_in: number;
  roles_json: string | null;
  created_at: string;
  updated_at: string;
}

interface SnapshotRow {
  id: string;
  task_id: string;
  skill_id: string;
  name: string;
  project_id: string | null;
  content_hash: string;
  snapshot_directory: string;
  provisioned_paths_json: string;
  created_at: string;
}

function parseRoles(json: string | null): SkillRole[] | null {
  if (!json) return null;
  try {
    const roles = JSON.parse(json) as SkillRole[];
    return Array.isArray(roles) && roles.length > 0 ? roles : null;
  } catch {
    return null;
  }
}

function mapSkill(row: SkillRow): Skill {
  return {
    id: row.id,
    projectId: row.project_id,
    scope: row.project_id ? "project" : "global",
    name: row.name,
    description: row.description,
    directory: row.directory,
    contentHash: row.content_hash,
    builtIn: row.built_in === 1,
    roles: parseRoles(row.roles_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSnapshot(row: SnapshotRow): TaskSkillSnapshot {
  let provisionedPaths: string[] = [];
  try {
    provisionedPaths = JSON.parse(row.provisioned_paths_json) as string[];
  } catch {
    provisionedPaths = [];
  }
  return {
    id: row.id,
    taskId: row.task_id,
    skillId: row.skill_id,
    name: row.name,
    projectId: row.project_id,
    contentHash: row.content_hash,
    snapshotDirectory: row.snapshot_directory,
    provisionedPaths,
    createdAt: row.created_at,
  };
}

export class SkillRepository {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.raw;
  }

  create(input: {
    projectId: string | null;
    name: string;
    description: string;
    directory: string;
    contentHash: string;
    roles?: SkillRole[] | null;
  }): Skill {
    const id = newId("skl");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO skills (id, project_id, name, description, directory, content_hash, roles_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.name,
        input.description,
        input.directory,
        input.contentHash,
        input.roles?.length ? JSON.stringify(input.roles) : null,
        now,
        now,
      );
    return this.get(id)!;
  }

  /** Marks a skill that came with Kith as built-in: not edited in place. */
  markBuiltIn(id: string): void {
    this.db.prepare("UPDATE skills SET built_in = 1 WHERE id = ?").run(id);
  }

  /** The built-in skills, by name. */
  listBuiltIn(): Skill[] {
    return (
      this.db
        .prepare("SELECT * FROM skills WHERE built_in = 1 ORDER BY name COLLATE NOCASE")
        .all() as unknown as SkillRow[]
    ).map(mapSkill);
  }

  get(id: string): Skill | null {
    const row = this.db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as
      | SkillRow
      | undefined;
    return row ? mapSkill(row) : null;
  }

  findByName(projectId: string | null, name: string): Skill | null {
    const row = this.db
      .prepare("SELECT * FROM skills WHERE IFNULL(project_id,'') = IFNULL(?,'') AND name = ?")
      .get(projectId, name) as SkillRow | undefined;
    return row ? mapSkill(row) : null;
  }

  listGlobal(query = ""): Skill[] {
    const like = `%${query.toLowerCase()}%`;
    return (
      this.db
        .prepare(
          `SELECT * FROM skills WHERE project_id IS NULL
           AND (LOWER(name) LIKE ? OR LOWER(description) LIKE ?)
           ORDER BY name COLLATE NOCASE`,
        )
        .all(like, like) as unknown as SkillRow[]
    ).map(mapSkill);
  }

  listProject(projectId: string, query = ""): Skill[] {
    const like = `%${query.toLowerCase()}%`;
    return (
      this.db
        .prepare(
          `SELECT * FROM skills WHERE project_id = ?
           AND (LOWER(name) LIKE ? OR LOWER(description) LIKE ?)
           ORDER BY name COLLATE NOCASE`,
        )
        .all(projectId, like, like) as unknown as SkillRow[]
    ).map(mapSkill);
  }

  listAllProjectVisible(projectId: string, query = ""): Skill[] {
    return [...this.listGlobal(query), ...this.listProject(projectId, query)];
  }

  /** `roles`: null clears them (every role); left out, the stored ones are kept. */
  update(
    id: string,
    patch: Pick<Skill, "name" | "description" | "contentHash"> & { roles?: SkillRole[] | null },
  ): Skill {
    this.db
      .prepare(
        "UPDATE skills SET name = ?, description = ?, content_hash = ?, roles_json = CASE WHEN ? THEN ? ELSE roles_json END, updated_at = ? WHERE id = ?",
      )
      .run(
        patch.name,
        patch.description,
        patch.contentHash,
        patch.roles === undefined ? 0 : 1,
        patch.roles?.length ? JSON.stringify(patch.roles) : null,
        nowIso(),
        id,
      );
    return this.get(id)!;
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM skills WHERE id = ?").run(id);
  }

  createSnapshot(input: {
    taskId: string;
    skillId: string;
    name: string;
    projectId: string | null;
    contentHash: string;
    snapshotDirectory: string;
  }): TaskSkillSnapshot {
    const existing = this.getSnapshot(input.taskId, input.skillId);
    if (existing) return existing;
    const id = newId("snp");
    this.db
      .prepare(
        `INSERT INTO task_skill_snapshots (id, task_id, skill_id, name, project_id, content_hash,
          snapshot_directory, provisioned_paths_json, created_at) VALUES (?,?,?,?,?,?,?,'[]',?)`,
      )
      .run(
        id,
        input.taskId,
        input.skillId,
        input.name,
        input.projectId,
        input.contentHash,
        input.snapshotDirectory,
        nowIso(),
      );
    return this.getSnapshot(input.taskId, input.skillId)!;
  }

  getSnapshot(taskId: string, skillId: string): TaskSkillSnapshot | null {
    const row = this.db
      .prepare("SELECT * FROM task_skill_snapshots WHERE task_id = ? AND skill_id = ?")
      .get(taskId, skillId) as SnapshotRow | undefined;
    return row ? mapSnapshot(row) : null;
  }

  listSnapshots(taskId: string): TaskSkillSnapshot[] {
    return (
      this.db
        .prepare("SELECT * FROM task_skill_snapshots WHERE task_id = ? ORDER BY name")
        .all(taskId) as unknown as SnapshotRow[]
    ).map(mapSnapshot);
  }

  setSnapshotProvisionedPaths(snapshotId: string, paths: string[]): void {
    this.db
      .prepare("UPDATE task_skill_snapshots SET provisioned_paths_json = ? WHERE id = ?")
      .run(JSON.stringify(paths), snapshotId);
  }

  deleteSnapshot(taskId: string, skillId: string): void {
    this.db
      .prepare("DELETE FROM task_skill_snapshots WHERE task_id = ? AND skill_id = ?")
      .run(taskId, skillId);
  }
}

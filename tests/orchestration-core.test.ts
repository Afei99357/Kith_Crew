import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnginePolicySchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";

const fixtures: Array<{ dir: string; db: Database }> = [];
const logger = createLogger({ toStdout: false, level: "error" });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-lead-core-"));
  const config = loadConfig({ dataDir: join(dir, "data") });
  const db = new Database(config.dbPath, logger);
  fixtures.push({ dir, db });
  const repos = new Repositories(db);
  const project = repos.createProject({
    name: "Engine",
    canonicalPath: join(dir, "repo"),
    gitCommonDir: null,
    isGitRepo: true,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const task = repos.createTask({
    projectId: project.id,
    title: "Lead task",
    prompt: "Implement the feature",
    acceptanceCriteria: "Works",
    baseRef: "main",
    selection: FAKE_SELECTION,
    priority: 2,
  });
  return { config, db, repos, task, store: new OrchestrationStore(db) };
}
const policy = {
  leadAgentId: "lead",
  allowMultipleAgents: true,
  workerAgentIds: ["codex", "opencode"],
  allowInternalCommits: true,
};
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

describe("lead engine policy", () => {
  it("requires explicit commit policy and a worker pool for delegation, in either mode", () => {
    expect(EnginePolicySchema.safeParse({ ...policy, workspace: "project" }).success).toBe(true);
    expect(EnginePolicySchema.safeParse({ ...policy, allowInternalCommits: false }).success).toBe(
      false,
    );
    expect(EnginePolicySchema.safeParse({ ...policy, workerAgentIds: [] }).success).toBe(false);
    expect(
      EnginePolicySchema.parse({ leadAgentId: "lead", workspace: "project" }).allowMultipleAgents,
    ).toBe(false);
  });
  it("enforces backend bounds and unique worker identities", () => {
    expect(EnginePolicySchema.safeParse({ ...policy, maxRepairs: 31 }).success).toBe(false);
    expect(EnginePolicySchema.safeParse({ ...policy, maxRepairs: 30 }).success).toBe(true);
    expect(
      EnginePolicySchema.safeParse({ ...policy, workerAgentIds: ["same", "same"] }).success,
    ).toBe(false);
  });
});

describe("durable lead execution core", () => {
  it("leaves legacy history untouched and selects an immutable policy for a draft", () => {
    const { db, repos, task, store } = setup();
    expect(
      db.raw.prepare("SELECT engine_version FROM tasks WHERE id = ?").get(task.id),
    ).toMatchObject({ engine_version: "legacy" });
    expect(store.initialize(task.id, policy).phase).toBe("queued");
    expect(store.initialize(task.id, policy).revision).toBe(0);
    expect(() => store.initialize(task.id, { ...policy, maxRepairs: 3 })).toThrow(/immutable/);
    expect(repos.getTask(task.id)).toEqual({ ...task, engineVersion: "lead-v1" });
    expect(
      db.raw.prepare("SELECT engine_version FROM tasks WHERE id = ?").get(task.id),
    ).toMatchObject({ engine_version: "lead-v1" });
  });
  it("does not convert a running legacy task", () => {
    const { repos, task, store } = setup();
    repos.transitionTask(task.id, ["draft"], "running");
    expect(() => store.initialize(task.id, policy)).toThrow(/new draft/);
    expect(store.get(task.id)).toBeNull();
  });
  it("persists archived execution history across restart and fences old callbacks", () => {
    const { config, db, repos, task, store } = setup();
    store.initialize(task.id, policy);
    repos.setTaskArchivedAt(task.id, new Date().toISOString());
    const recovered = store.fenceForRecovery(task.id, 1, 0);
    expect(recovered).toMatchObject({ generation: 2, phase: "paused" });
    expect(() => store.fenceForRecovery(task.id, 1, recovered.revision)).toThrow(/Stale/);
    db.close();
    const reopened = new Database(config.dbPath, logger);
    fixtures[fixtures.length - 1]!.db = reopened;
    const restored = new OrchestrationStore(reopened);
    expect(restored.get(task.id)).toEqual(recovered);
    expect(restored.listAssignments(task.id)).toEqual([]);
    expect(new Repositories(reopened).getTask(task.id)?.archivedAt).toBeTruthy();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { TaskService } from "../apps/server/src/services/task-service.js";
import { taskVisible } from "../apps/web/src/taskFilters.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-task-archive-"));
  dirs.push(dir);
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const tasks = new TaskService(repos, events, null as never, null as never, null as never);
  const project = repos.createProject({
    name: "Archive",
    canonicalPath: join(dir, "repo"),
    gitCommonDir: null,
    isGitRepo: true,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const task = repos.createTask({
    projectId: project.id,
    title: "Archive target",
    prompt: "Archive me",
    acceptanceCriteria: null,
    baseRef: "main",
    selection: FAKE_SELECTION,
    priority: 2,
  });
  return { config, db, repos, events, tasks, project, task };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("task archiving", () => {
  it("defaults to unarchived and persists archive state across restart", () => {
    const ctx = setup();
    expect(ctx.repos.getTask(ctx.task.id)?.archivedAt).toBeNull();
    const archived = ctx.tasks.archiveTask(ctx.task.id);
    expect(archived.archivedAt).toBeTruthy();
    expect(archived.status).toBe(ctx.task.status);
    ctx.db.close();

    const reopened = new Database(ctx.config.dbPath, logger);
    const repos = new Repositories(reopened);
    expect(repos.getTask(ctx.task.id)?.archivedAt).toBe(archived.archivedAt);
    reopened.close();
  });

  it("archives any execution status without changing the status", () => {
    const ctx = setup();
    ctx.repos.transitionTask(ctx.task.id, ["draft"], "running");
    const archived = ctx.tasks.archiveTask(ctx.task.id);
    expect(archived.status).toBe("running");
    expect(archived.archivedAt).toBeTruthy();
    const unarchived = ctx.tasks.unarchiveTask(ctx.task.id);
    expect(unarchived.status).toBe("running");
    expect(unarchived.archivedAt).toBeNull();
    ctx.db.close();
  });

  it("is idempotent and keeps history records intact", () => {
    const ctx = setup();
    const first = ctx.tasks.archiveTask(ctx.task.id);
    const second = ctx.tasks.archiveTask(ctx.task.id);
    expect(second.archivedAt).toBe(first.archivedAt);
    const unarchived = ctx.tasks.unarchiveTask(ctx.task.id);
    const twice = ctx.tasks.unarchiveTask(ctx.task.id);
    expect(unarchived.archivedAt).toBeNull();
    expect(twice.archivedAt).toBeNull();
    expect(ctx.repos.getTask(ctx.task.id)?.prompt).toBe("Archive me");
    ctx.db.close();
  });

  it("hides archived tasks from default lists and includes them on request", () => {
    const ctx = setup();
    ctx.tasks.archiveTask(ctx.task.id);
    expect(ctx.repos.listTasks().some((task) => task.id === ctx.task.id)).toBe(false);
    expect(ctx.repos.listTasks(undefined, true).some((task) => task.id === ctx.task.id)).toBe(true);
    expect(ctx.repos.getTask(ctx.task.id)).not.toBeNull();
    ctx.db.close();
  });

  it("uses the shared visibility rule in frontend lists", () => {
    const ctx = setup();
    const archived = ctx.tasks.archiveTask(ctx.task.id);
    expect(taskVisible(archived, false)).toBe(false);
    expect(taskVisible(archived, true)).toBe(true);
    expect(taskVisible(ctx.tasks.unarchiveTask(ctx.task.id), false)).toBe(true);
    ctx.db.close();
  });
});

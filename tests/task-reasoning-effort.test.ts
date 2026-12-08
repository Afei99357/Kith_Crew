import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnginePolicyInputSchema, type ProjectAgent } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { AgentRepository } from "../apps/server/src/db/agent-repository.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { AgentService } from "../apps/server/src/services/agent-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { SettingsService } from "../apps/server/src/services/settings-service.js";
import { defaultEffort } from "../apps/web/src/reasoning.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data dir whose stored settings still carry the old global and agent effort. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-task-effort-"));
  dirs.push(dir);
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const settings = new SettingsService(config, repos);
  settings.updateProviders({
    enabled: ["codex"],
    defaultModels: [
      { runtime: "codex", provider: "openai", model: "gpt-6-luna", reasoningEffort: "xhigh" },
    ],
  });
  const agents = new AgentService(
    new AgentRepository(db),
    repos,
    new RuntimeRegistry(config, repos, logger),
    new EventStore(db),
    settings,
  );
  const lead = {
    id: "a1",
    projectId: "p1",
    name: "Codex",
    runtime: "codex",
    profileId: null,
    provider: null,
    model: null,
    reasoningEffort: "high",
    enabled: true,
    isDefault: true,
    color: "#6ea8fe",
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  } as ProjectAgent;
  return { db, agents, lead };
}

const selection = (reasoningEffort: string | null) => ({
  runtime: "codex" as const,
  profileId: null,
  provider: null,
  model: null,
  reasoningEffort,
});

describe("task reasoning effort", () => {
  it("defaults a new task to Low when the model offers it, else the model default", () => {
    expect(defaultEffort(["low", "medium", "high"])).toBe("low");
    expect(defaultEffort(["medium", "high"])).toBeNull();
    expect(defaultEffort([])).toBeNull();
  });

  it("accepts the taskEffort flag on a task policy", () => {
    const policy = EnginePolicyInputSchema.parse({ leadAgentId: "a1", taskEffort: true });
    expect(policy.taskEffort).toBe(true);
  });

  it("new tasks use the task's effort, not stored global or agent effort", () => {
    const { db, agents, lead } = setup();
    try {
      // The task's Low default is sent as is; the global model still fills in.
      expect(
        agents.leadSelectionOf({ taskEffort: true, leadSelection: selection("low") }, lead),
      ).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "low" });
      // "Model default" (null) stays null instead of inheriting the old global "xhigh".
      expect(
        agents.leadSelectionOf({ taskEffort: true, leadSelection: selection(null) }, lead)
          .reasoningEffort,
      ).toBeNull();
      // No lead selection: the agent's stored "high" is not used either.
      expect(agents.leadSelectionOf({ taskEffort: true }, lead).reasoningEffort).toBeNull();
    } finally {
      db.close();
    }
  });

  it("older tasks without the flag keep their saved resolution", () => {
    const { db, agents, lead } = setup();
    try {
      expect(agents.leadSelectionOf({ leadSelection: selection(null) }, lead).reasoningEffort).toBe(
        "xhigh",
      );
      expect(agents.leadSelectionOf({}, lead).reasoningEffort).toBe("high");
      // Legacy stored fields stay readable.
      expect(agents.selectionOf(lead).reasoningEffort).toBe("high");
    } finally {
      db.close();
    }
  });
});

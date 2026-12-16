import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { detectTestCommand } from "../apps/server/src/services/test-command-detector.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-detect-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

describe("test command detection", () => {
  it("suggests nothing for tests that belong to repositories inside the folder", () => {
    // A folder of client repositories: each client's tests need its own command, in its folder.
    const folder = project({
      "client-a/.git/HEAD": "ref: refs/heads/main\n",
      "client-a/tests/test_a.py": "",
      "client-b/.git/HEAD": "ref: refs/heads/main\n",
      "client-b/test_b.py": "",
    });
    expect(detectTestCommand(folder)).toBeNull();
    // Tests of the folder's own, outside those repositories, are still found.
    writeFileSync(join(folder, "test_root.py"), "");
    expect(detectTestCommand(folder)).toEqual({
      command: "python -m unittest",
      reason: "Found test_root.py",
    });
  });
  it("suggests unittest for plain Python test files", () => {
    expect(detectTestCommand(project({ "test_temperature.py": "", "temperature.py": "" }))).toEqual(
      {
        command: "python -m unittest",
        reason: "Found test_temperature.py",
      },
    );
  });
  it("suggests pytest when the project uses it", () => {
    expect(
      detectTestCommand(project({ "tests/test_a.py": "", "pyproject.toml": "[tool.pytest]" }))
        ?.command,
    ).toBe("python -m pytest");
  });
  it("uses a discovery pattern for *_test.py files", () => {
    expect(detectTestCommand(project({ "pkg/convert_test.py": "" }))?.command).toBe(
      'python -m unittest discover -p "*_test.py"',
    );
  });
  it("suggests npm test only for a real test script", () => {
    expect(
      detectTestCommand(project({ "package.json": '{"scripts":{"test":"vitest run"}}' }))?.command,
    ).toBe("npm test");
    expect(
      detectTestCommand(
        project({ "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\""}}' }),
      ),
    ).toBeNull();
  });
  it("recognizes Rust and Go projects", () => {
    expect(detectTestCommand(project({ "Cargo.toml": "" }))?.command).toBe("cargo test");
    expect(detectTestCommand(project({ "go.mod": "" }))?.command).toBe("go test ./...");
  });
  it("suggests nothing for a project without tests, and ignores dependencies", () => {
    expect(detectTestCommand(project({ "README.md": "# x" }))).toBeNull();
    expect(detectTestCommand(project({ "node_modules/lib/test_x.py": "" }))).toBeNull();
  });
});

describe("test command endpoints", () => {
  it("suggests without storing, then stores only what the user accepts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-test-cmd-"));
    dirs.push(dir);
    const app = await createApp(
      { dataDir: join(dir, "data"), port: 0, projectsRoot: dir },
      {
        skipDiscovery: true,
        inventory: {
          runtimes: [fakeInstallation("opencode")],
          refreshedAt: new Date().toISOString(),
        },
      },
    );
    apps.push(app);
    await app.startup;
    app.settings.updateProviders({ enabled: ["opencode"] });
    const base = `http://127.0.0.1:${app.config.port}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(base + path, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
    const repo = join(dir, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "test_temperature.py"), "");
    const imported = await call("POST", "/api/projects", {
      mode: "import",
      path: repo,
      initializeGit: true,
      createInitialCommit: true,
    });
    const projectId = imported.body.project.id as string;
    const agents = (await call("GET", `/api/projects/${projectId}/agents`)).body as Array<{
      id: string;
      runtime: string;
    }>;
    const lead = agents.find((agent) => agent.runtime === "opencode")!;
    const task = await call("POST", "/api/lead/tasks", {
      task: { projectId, title: "t", prompt: "p" },
      policy: { leadAgentId: lead.id },
    });
    expect(task.body).toMatchObject({ id: expect.any(String) });
    const taskId = task.body.id as string;

    const suggested = await call("GET", `/api/lead/tasks/${taskId}/test-suggestion`);
    expect(suggested.body).toEqual({
      configured: false,
      suggestion: { command: "python -m unittest", reason: "Found test_temperature.py" },
    });
    expect(app.repos.getProject(projectId)!.verificationCommands).toEqual([]);

    await call("POST", `/api/lead/tasks/${taskId}/test-command`, { command: "python -m unittest" });
    const stored = app.repos.getProject(projectId)!.verificationCommands;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      argv: ["/bin/bash", "-lc", "python -m unittest"],
      kind: "test",
      enabled: true,
    });
    expect((await call("GET", `/api/lead/tasks/${taskId}/test-suggestion`)).body.configured).toBe(
      true,
    );

    expect(app.coordinator.core.get(taskId)!.policy.maxNoProgress).toBe(10);
    // The slot limits read the global Agents at once setting live.
    expect(app.coordinator.slotLimits().maxLeadWorkerAgents).toBe(2);
    await call("PATCH", "/api/settings/execution", { maxLeadWorkerAgents: 3 });
    expect(app.coordinator.slotLimits().maxLeadWorkerAgents).toBe(3);
  });
});

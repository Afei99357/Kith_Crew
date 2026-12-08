import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProjectAgent, RuntimeProfile } from "@kith/contracts";
import { expect, it } from "vitest";
import { openCodeSignInCommand } from "../apps/server/src/adapters/acp/opencode-installation.js";
import { readAssistantUsage } from "../apps/server/src/adapters/acp/opencode-messages.js";
import { createApp } from "../apps/server/src/app.js";
import { parseOpenCodeLogins } from "../apps/server/src/services/runtime-discovery.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";

it("keeps the legacy OpenCode agent and its model when a project adds and defaults to OpenCode 2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kith-opencode-versions-"));
  const projectsRoot = join(dir, "projects");
  mkdirSync(projectsRoot);
  const v1 = join(dir, "opencode1");
  writeFileSync(v1, "#!/bin/sh\nprintf '1.19.5\\n'\n");
  chmodSync(v1, 0o755);
  const v2 = join(dir, "opencode2");
  const fixture = join(process.cwd(), "tests/fixtures/fake-acp-agent.mjs");
  writeFileSync(
    v2,
    `#!/bin/sh
case "$1" in
  --version) printf 'opencode v2.3.2\\n' ;;
  auth) [ "$2 $3" = "list --standalone" ] || exit 2; printf 'OpenCode Go       OPENCODE_API_KEY            environment\\n' ;;
  acp) FAKE_ACP_CONFIG_OPTIONS=1 exec node "${fixture}" "$@" ;;
esac
`,
  );
  chmodSync(v2, 0o755);
  const app = await createApp(
    { dataDir: join(dir, "data"), port: 0, projectsRoot },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [{ ...fakeInstallation("opencode"), version: "1.19.5", executablePath: v1 }],
        refreshedAt: new Date().toISOString(),
      },
    },
  );
  const request = async <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    status = 200,
  ) => {
    const response = await fetch(`http://127.0.0.1:${app.config.port}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result as T;
  };
  try {
    await app.startup;
    await request("PATCH", "/settings/providers", { enabled: ["opencode"] });
    const { project } = await app.projects.createProject({
      name: "Versions",
      parentDir: projectsRoot,
      slug: "versions",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const agentPath = `/projects/${project.id}/agents`;
    const [original] = await request<ProjectAgent[]>("GET", agentPath);
    if (!original) throw new Error("Legacy OpenCode agent was not created.");
    const added = await request<RuntimeProfile>(
      "POST",
      "/opencode-installations",
      { executable: v2 },
      201,
    );
    expect(added.openCode?.installation.version).toBe("opencode v2.3.2");
    expect(added.openCode?.installation.account.logins).toMatchObject([{ name: "OpenCode Go" }]);
    const profiles = await request<RuntimeProfile[]>("GET", "/runtime-profiles");
    expect(
      profiles.find((profile) => profile.id === added.id)?.openCode?.installation.signInCommand,
    ).toContain(`'${v2}' auth login --standalone`);
    const model = added.openCode!.installation.models[0]!.id;
    await request("PATCH", `/opencode-installations/${added.id}`, { model });
    await request("POST", `/runtime-profiles/${added.id}/default`);
    expect(await request<ProjectAgent[]>("GET", agentPath)).toEqual([original]);
    const versionPath = `/projects/${project.id}/opencode-installations/${added.id}`;
    const enabled = await request("PATCH", versionPath, { enabled: true, isDefault: true });
    expect(enabled).toMatchObject({ profileId: added.id, isDefault: true, enabled: true });
    expect(
      (await request<{ defaultSelection: { profileId: string } }>("GET", `/projects/${project.id}`))
        .defaultSelection.profileId,
    ).toBe(added.id);
    const agents = await request<ProjectAgent[]>("GET", agentPath);
    expect(agents).toHaveLength(2);
    expect(agents[1]).toMatchObject({
      id: original.id,
      profileId: original.profileId,
      enabled: true,
    });
    await request("PATCH", versionPath, { model: "other-installation/model" }, 400);
    await request("PATCH", versionPath, { enabled: false });
    const [fallback] = await request<ProjectAgent[]>("GET", agentPath);
    expect(fallback).toMatchObject({ id: original.id, isDefault: true });
    const touched = join(dir, "new-major-started");
    writeFileSync(
      v1,
      `#!/bin/sh
if [ "$1" = "--version" ]; then printf '2.0.0\\n'; else touch "${touched}"; fi
`,
    );
    const legacy = await request<{ available: boolean }>("POST", "/runtimes/opencode/refresh");
    expect(legacy.available).toBe(false);
    writeFileSync(
      v2,
      `#!/bin/sh
if [ "$1" = "--version" ]; then printf '1.0.0\\n'; else touch "${touched}"; fi
`,
    );
    const checked = await request<RuntimeProfile>(
      "POST",
      `/opencode-installations/${added.id}/check`,
    );
    expect(checked.openCode?.installation).toMatchObject({
      available: false,
      version: "opencode v2.3.2",
    });
    expect(existsSync(touched)).toBe(false);
  } finally {
    await app.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reads tabular OpenCode 2 login sources without exposing credential values", () => {
  expect(
    parseOpenCodeLogins(
      [
        "Provider          Credential                Source",
        "OpenCode Go       OPENCODE_API_KEY          environment",
        "Test Provider     API key                   stored",
      ].join("\n"),
    ),
  ).toEqual([
    { name: "OpenCode Go", source: "api-key", variable: "OPENCODE_API_KEY" },
    { name: "Test Provider", source: "stored", variable: null },
  ]);
});

it("reads OpenCode 2 assistant steps without counting background requests", () => {
  const dir = mkdtempSync(join(tmpdir(), "kith-opencode2-usage-"));
  const filename = join(dir, "opencode.db");
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY);
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT
      );
    `);
    const data = JSON.stringify({
      model: { id: "coder", providerID: "smoke" },
      tokens: { input: 8, output: 4, reasoning: 2, cache: { read: 7, write: 1 } },
      cost: 0.2,
    });
    const insert = db.prepare("INSERT INTO session_message VALUES (?, 'session_1', ?, ?, ?)");
    insert.run("old", "assistant", 1, data);
    insert.run("new", "assistant", 2, data);
    insert.run("title", "synthetic", 2, data);
    expect(readAssistantUsage(filename, "session_1", 2)).toEqual([
      {
        id: "new",
        model: "smoke/coder",
        tokens: { input: 16, output: 6, cacheRead: 7, cacheWrite: 1 },
        cost: 0.2,
      },
    ]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("builds the legacy sign-in command from the executable and only its XDG paths", () => {
  const command = openCodeSignInCommand("/test/OpenCode 1/opencode", "1.19.5", {
    XDG_DATA_HOME: "/test/it's legacy",
    OPENCODE_API_KEY: "fixture-secret",
  });
  expect(command.split("\n")).toEqual([
    "XDG_DATA_HOME='/test/it'\"'\"'s legacy' " + "\\",
    "  '/test/OpenCode 1/opencode' auth login",
  ]);
});

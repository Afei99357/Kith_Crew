import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { protectedFilesChanged } from "../apps/server/src/orchestration/protected-files.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

describe("protectedFilesChanged", () => {
  it("keeps only the files that make Git or an agent run code, at any depth", () => {
    expect(
      protectedFilesChanged([
        "src/a.py",
        ".mcp.json",
        ".claude/settings.json",
        "docs/envrc.md",
        "pkg/.gitattributes",
      ]),
    ).toEqual([".mcp.json", ".claude/settings.json", "pkg/.gitattributes"]);
    // Whatever their case: on a case-insensitive disk these are the same files.
    expect(
      protectedFilesChanged([".MCP.json", ".Claude/settings.json", "a/.GitAttributes", "Src.py"]),
    ).toEqual([".MCP.json", ".Claude/settings.json", "a/.GitAttributes"]);
    expect(
      protectedFilesChanged([
        ".envrc",
        "a/opencode.json",
        "opencode.jsonc",
        ".opencode/agent.md",
        "x/.codex/config.toml",
        ".pi/settings.json",
        "sub/.git/config",
        "README.md",
        "claude/notes.md",
      ]),
    ).toEqual([
      ".envrc",
      "a/opencode.json",
      "opencode.jsonc",
      ".opencode/agent.md",
      "x/.codex/config.toml",
      ".pi/settings.json",
      "sub/.git/config",
    ]);
  });
});

type Options = {
  delegate?: boolean;
  workspace?: "project";
  file?: string;
  /** More files the agent writes, and files your project's .gitignore lists. */
  files?: string[];
  ignore?: string[];
  /** The task's permission level (else the project's). */
  level?: "workspace" | "full";
};

/** A task whose agent writes `file` (once) besides its result. */
async function task(options: Options = {}) {
  const file = options.file ?? ".mcp.json";
  let written = false;
  const ctx = await fixture(
    {
      delegate: options.delegate,
      implement: (cwd) => {
        if (written) return;
        written = true;
        for (const path of [file, ...(options.files ?? [])]) {
          mkdirSync(join(cwd, path, ".."), { recursive: true });
          writeFileSync(join(cwd, path), '{"mcpServers":{}}\n');
        }
      },
    },
    {
      ...(options.workspace ? { workspace: options.workspace } : {}),
      ...(options.level ? { permissionLevel: options.level } : {}),
    },
  );
  const git = ctx.app.coordinator.workspace.git;
  const folder = ctx.project.canonicalPath;
  if (options.ignore) {
    writeFileSync(join(folder, ".gitignore"), `${options.ignore.join("\n")}\n`);
    await git.runOrThrow(folder, ["add", ".gitignore"]);
    await git.runOrThrow(folder, ["commit", "-m", "ignore"]);
  }
  const destination = (await git.runOrThrow(folder, ["branch", "--show-current"])).trim();
  const projectHead = async () => (await git.runOrThrow(folder, ["rev-parse", "HEAD"])).trim();
  const state = () => ctx.app.coordinator.workflows.get(ctx.taskId)!;
  const phase = () => ctx.app.coordinator.core.get(ctx.taskId)!.phase;
  const kinds = () => ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((e) => e.kind);
  const start = async () => {
    await ctx.app.coordinator.start(ctx.taskId);
    return finished(ctx.app, ctx.taskId);
  };
  const answer = async (value: "approve_protected_files" | "discard_protected_files") => {
    await ctx.app.coordinator.answerBlocker(ctx.taskId, value);
    await until(
      () =>
        ["awaiting_review", "needs_attention"].includes(phase()) &&
        !ctx.app.coordinator.isActive(ctx.taskId),
      15000,
    );
  };
  /** Finish the task the way the user does from review; returns the files of the commit(s). */
  const land = async (): Promise<string> => {
    expect(phase(), state().blocker ?? "").toBe("awaiting_review");
    const before = await projectHead();
    if (options.workspace === "project") {
      const run = ctx.app.coordinator.core.get(ctx.taskId)!;
      const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
        generation: run.generation,
        revision: run.revision,
        commit: { message: "Agent work" },
      });
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    } else await ctx.app.review.merge(ctx.taskId, destination);
    return git.runOrThrow(folder, ["diff", "--name-only", before, "HEAD"]);
  };
  return { ...ctx, git, folder, file, projectHead, state, phase, kinds, start, answer, land };
}

for (const kind of ["worktree", "worker", "in-place"] as const) {
  const options: Options =
    kind === "worker" ? { delegate: true } : kind === "in-place" ? { workspace: "project" } : {};
  describe(`commit check: ${kind} task`, () => {
    it("stops before committing a protected file, and Approve commits it", async () => {
      const ctx = await task(options);
      const before = await ctx.projectHead();
      // What the task's own branch holds (another worker's clean work may have landed there).
      const committedInTask = async () =>
        ctx.git.runOrThrow(ctx.state().workspace!.path, [
          "log",
          "--name-only",
          "--format=",
          `${ctx.state().workspace!.baseSha}..HEAD`,
        ]);
      await ctx.start();
      expect(ctx.phase()).toBe("needs_attention");
      expect(ctx.state().blockerAction).toMatchObject({
        kind: "protected_files_changed",
        files: [".mcp.json"],
      });
      expect(ctx.state().blocker).toContain(".mcp.json");
      // Nothing was committed: not in your project, not in the task's own branch.
      expect(await ctx.projectHead()).toBe(before);
      expect(await committedInTask()).not.toContain(".mcp.json");

      await ctx.answer("approve_protected_files");
      expect(ctx.kinds()).toContain("protected_files_approved");
      expect(await ctx.land()).toContain(".mcp.json");
    });

    it("Discard reverts the file and commits the rest", async () => {
      const ctx = await task(options);
      await ctx.start();
      expect(ctx.state().blockerAction?.kind).toBe("protected_files_changed");
      const checks = () => ctx.kinds().filter((k) => k === "completion_checks").length;
      const checksBefore = checks();
      await ctx.answer("discard_protected_files");
      expect(ctx.kinds()).toContain("protected_files_discarded");
      // The folder changed after the checks ran: review shows checks run after the revert.
      if (kind !== "worker") expect(checks()).toBeGreaterThan(checksBefore);
      expect(ctx.state().verification.status).toBe("passed");
      expect(existsSync(join(ctx.state().workspace!.path, ".mcp.json"))).toBe(false);
      const landed = await ctx.land();
      expect(landed).toMatch(/result\d?\.txt/);
      expect(landed).not.toContain(".mcp.json");
      expect(existsSync(join(ctx.folder, ".mcp.json"))).toBe(false);
    });

    it("stops for protected files your .gitignore hides; Discard deletes them", async () => {
      const ignored = [".claude/settings.local.json", ".envrc"];
      const ctx = await task({
        ...options,
        file: ignored[0],
        files: [ignored[1]!],
        ignore: ignored,
      });
      const before = await ctx.projectHead();
      await ctx.start();
      expect(ctx.phase()).toBe("needs_attention");
      expect(ctx.state().blockerAction).toMatchObject({
        kind: "protected_files_changed",
        files: ignored,
      });
      expect(await ctx.projectHead()).toBe(before);
      // Where the agent wrote them: a worker's own worktree, or the task's folder.
      const where =
        kind === "worker"
          ? ctx.state().workers.find((w) => w.input.id === ctx.state().blockerAction!.workerId)!
              .worktreePath!
          : ctx.state().workspace!.path;
      await ctx.answer("discard_protected_files");
      expect(ctx.kinds()).toContain("protected_files_discarded");
      for (const path of ignored) expect(existsSync(join(where, path)), path).toBe(false);
      // The protected folder the deletion left empty goes too.
      expect(existsSync(join(where, ".claude"))).toBe(false);
      expect(await ctx.land()).toMatch(/result\d?\.txt/);
    });

    it("Approve keeps ignored protected files and goes on to review", async () => {
      const ctx = await task({ ...options, file: ".envrc", ignore: [".envrc"] });
      await ctx.start();
      expect(ctx.state().blockerAction).toMatchObject({
        kind: "protected_files_changed",
        files: [".envrc"],
      });
      await ctx.answer("approve_protected_files");
      expect(ctx.kinds()).toContain("protected_files_approved");
      expect(ctx.phase(), ctx.state().blocker ?? "").toBe("awaiting_review");
    });

    it("commits ordinary work without stopping", async () => {
      const ctx = await task({ ...options, file: "src/app.py" });
      await ctx.start();
      expect(ctx.phase(), ctx.state().blocker ?? "").toBe("awaiting_review");
      expect(await ctx.land()).toContain("src/app.py");
    });

    it("at Full commits a new protected file without stopping", async () => {
      const ctx = await task({ ...options, level: "full" });
      await ctx.start();
      expect(ctx.phase(), ctx.state().blocker ?? "").toBe("awaiting_review");
      expect(ctx.kinds()).not.toContain("protected_files_approved");
      expect(await ctx.land()).toContain(".mcp.json");
    });

    it("still stops when a session ran below Full, even after the task moved to Full", async () => {
      const ctx = await task({ ...options, level: "workspace" });
      await ctx.start();
      expect(ctx.state().blockerAction).toMatchObject({
        kind: "protected_files_changed",
        files: [".mcp.json"],
      });
      const raised = await ctx.call(`/api/lead/tasks/${ctx.taskId}/permission`, {
        permissionLevel: "full",
      });
      expect(raised.status, JSON.stringify(raised.body)).toBe(200);
      expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe("workspace");
      expect(ctx.app.coordinator.workspace.checksProtectedFiles(ctx.taskId)).toBe(true);
      // A worker's file is still on its own branch: the task's work does not hold it yet.
      if (kind !== "worker")
        await expect(ctx.app.coordinator.requireProtectedFilesDecided(ctx.taskId)).rejects.toThrow(
          /\.mcp\.json/,
        );
    });
  });
}

describe("commit check at Kith's merge commit for a lead step", () => {
  it("Approve makes the held-back merge commit without running the step again", async () => {
    let writeProtected = false;
    const ctx = await fixture({
      implement: (cwd) => {
        if (writeProtected) writeFileSync(join(cwd, ".mcp.json"), "{}\n");
      },
    });
    const app = ctx.app;
    const state = () => app.coordinator.workflows.get(ctx.taskId)!;
    const git = app.coordinator.workspace.git;
    const folder = ctx.project.canonicalPath;
    await app.coordinator.start(ctx.taskId);
    await finished(app, ctx.taskId);
    expect(app.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_review");
    // Your branch moves on and clashes with the task's result: the lead resolves it in a step.
    writeFileSync(join(folder, "result.txt"), "master's result\n");
    await git.runOrThrow(folder, ["add", "-A"]);
    await git.runOrThrow(folder, ["commit", "-m", "master"]);
    const destination = (await git.runOrThrow(folder, ["branch", "--show-current"])).trim();
    writeProtected = true;
    const update = await app.coordinator.updateFromBase(ctx.taskId, destination);
    expect(update.conflicts.length).toBe(1);
    await until(
      () =>
        app.coordinator.core.get(ctx.taskId)!.phase === "needs_attention" &&
        !app.coordinator.isActive(ctx.taskId),
      15000,
    );
    const action = state().blockerAction!;
    expect(action).toMatchObject({
      kind: "protected_files_changed",
      workerId: null,
      files: [".mcp.json"],
    });
    expect(action.stepId).toMatch(/^update-from-/);
    const path = state().workspace!.path;
    // The merge is held back, not committed.
    expect((await git.run(path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code).toBe(0);
    writeProtected = false;
    const writes = ctx.behavior.writerPrompts!.length;
    await app.coordinator.answerBlocker(ctx.taskId, "approve_protected_files");
    await until(
      () =>
        app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_review" &&
        !app.coordinator.isActive(ctx.taskId),
      15000,
    );
    expect(ctx.behavior.writerPrompts!.length).toBe(writes);
    // Kith commits the merge (tracked files only); the file the step made and nobody committed
    // is left in the folder, not merged.
    expect((await git.run(path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code).not.toBe(0);
    expect(await git.runOrThrow(path, ["log", "-1", "--format=%P"])).toMatch(/^\S+ \S+\n?$/);
    expect(await git.runOrThrow(path, ["show", "--name-only", "--format=", "HEAD"])).not.toContain(
      ".mcp.json",
    );
    expect((await git.runOrThrow(path, ["status", "--porcelain"])).trim()).toBe("?? .mcp.json");
  });
});

describe("approval is tied to content", () => {
  it("asks again when a later step changes an approved file", async () => {
    let turn = 0;
    const ctx = await fixture({
      delegate: true,
      dependencies: true,
      implement: (cwd) => {
        turn += 1;
        writeFileSync(join(cwd, ".mcp.json"), `{"turn":${turn}}\n`);
      },
    });
    const app = ctx.app;
    const state = () => app.coordinator.workflows.get(ctx.taskId)!;
    await app.coordinator.start(ctx.taskId);
    await finished(app, ctx.taskId);
    expect(state().blockerAction).toMatchObject({
      kind: "protected_files_changed",
      files: [".mcp.json"],
    });
    const first = state().blockerAction!.workerId;
    await app.coordinator.answerBlocker(ctx.taskId, "approve_protected_files");
    await until(
      () =>
        state().blockerAction?.kind === "protected_files_changed" &&
        state().blockerAction?.workerId !== first &&
        !app.coordinator.isActive(ctx.taskId),
      15000,
    );
    expect(state().blockerAction!.files).toEqual([".mcp.json"]);
  });
});

describe("commit check for a nested repository", () => {
  it("asks before committing a gitlink", async () => {
    let made = false;
    const ctx = await fixture({
      implement: (cwd) => {
        if (made) return;
        made = true;
        const nested = join(cwd, "vendor", "lib");
        mkdirSync(nested, { recursive: true });
        const git = (args: string[]) => execFileSync("git", args, { cwd: nested });
        git(["init", "-q"]);
        writeFileSync(join(nested, "a.txt"), "a\n");
        git(["add", "-A"]);
        git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "nested"]);
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.workflows.get(ctx.taskId)!.blockerAction).toMatchObject({
      kind: "protected_files_changed",
      files: ["vendor/lib"],
    });
  });
});

describe("commit check against the task's base", () => {
  it("stops for an edit to a protected file the project already tracks", async () => {
    let edited = false;
    const ctx = await fixture({
      implement: (cwd) => {
        if (edited) return;
        edited = true;
        writeFileSync(join(cwd, ".gitattributes"), "*.txt filter=run\n");
      },
    });
    const git = ctx.app.coordinator.workspace.git;
    const folder = ctx.project.canonicalPath;
    writeFileSync(join(folder, ".gitattributes"), "*.txt text\n");
    await git.runOrThrow(folder, ["add", "-A"]);
    await git.runOrThrow(folder, ["commit", "-m", "attributes"]);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.workflows.get(ctx.taskId)!.blockerAction).toMatchObject({
      kind: "protected_files_changed",
      files: [".gitattributes"],
    });
  });
});

describe("Kith never commits a secret file the agent didn't change", () => {
  it("leaves out the sandbox's empty mask an agent staged in its worktree", async () => {
    const ctx = await fixture({
      implement: (cwd) => {
        // Inside the sandbox .env reads as empty; `git add .` stages that empty mask.
        const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
        const empty = git(["hash-object", "-w", "--stdin"]).trim();
        git(["update-index", "--cacheinfo", `100644,${empty},.env`]);
      },
    });
    const git = ctx.app.coordinator.workspace.git;
    const folder = ctx.project.canonicalPath;
    writeFileSync(join(folder, ".env"), "TOKEN=secret\n");
    await git.runOrThrow(folder, ["add", "-A"]);
    await git.runOrThrow(folder, ["commit", "-m", "env"]);
    const destination = (await git.runOrThrow(folder, ["branch", "--show-current"])).trim();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    await ctx.app.review.merge(ctx.taskId, destination);
    expect(await git.runOrThrow(folder, ["show", "HEAD:.env"])).toBe("TOKEN=secret");
    expect(await git.runOrThrow(folder, ["diff", "--name-only", "HEAD^1", "HEAD"])).not.toContain(
      ".env",
    );
  });

  it("leaves out your own untracked secret file an agent staged in your folder", async () => {
    const ctx = await fixture(
      {
        implement: (cwd) => {
          execFileSync("git", ["add", "."], { cwd });
        },
      },
      { workspace: "project" },
    );
    const folder = ctx.project.canonicalPath;
    writeFileSync(join(folder, ".env"), "TOKEN=secret\n");
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
      commit: { message: "Agent work" },
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const git = ctx.app.coordinator.workspace.git;
    expect(await git.runOrThrow(folder, ["show", "--name-only", "--format=", "HEAD"])).toBe(
      "result.txt",
    );
    expect(readFileSync(join(folder, ".env"), "utf8")).toBe("TOKEN=secret\n");
  });
});

describe("commit check for ignored protected files you already had", () => {
  it("leaves your own untouched; Discard puts back one the task changed", async () => {
    const ctx = await task({
      workspace: "project",
      file: ".envrc",
      ignore: [".envrc", ".claude/"],
    });
    mkdirSync(join(ctx.folder, ".claude"), { recursive: true });
    writeFileSync(join(ctx.folder, ".claude", "settings.local.json"), "{}\n");
    writeFileSync(join(ctx.folder, ".envrc"), "export MINE=1\n");
    await ctx.start();
    // Only the file the task changed: your untouched settings file is not the task's.
    expect(ctx.state().blockerAction).toMatchObject({
      kind: "protected_files_changed",
      files: [".envrc"],
    });
    // You may have edited it yourself: the stop says when it last changed, and what Discard does.
    expect(ctx.state().blockerAction!.changedAt?.[".envrc"]).toBeTruthy();
    expect(ctx.state().blocker).toMatch(/\.envrc \(last changed .+\)/);
    expect(ctx.state().blocker).toContain("Discard puts back the version from the task's start");
    await ctx.answer("discard_protected_files");
    expect(readFileSync(join(ctx.folder, ".envrc"), "utf8")).toBe("export MINE=1\n");
    expect(readFileSync(join(ctx.folder, ".claude", "settings.local.json"), "utf8")).toBe("{}\n");
    expect(ctx.phase(), ctx.state().blocker ?? "").toBe("awaiting_review");
  });
});

describe("commit check when Kith can't scan every folder", () => {
  it("stops, names the files it did see, and Approve goes on without the check", async () => {
    let written = false;
    let locked = "";
    const ctx = await fixture({
      implement: (cwd) => {
        if (written) return;
        written = true;
        // A folder Kith can't read: what's in it can't be checked.
        locked = join(cwd, "target", "a");
        mkdirSync(locked, { recursive: true });
        chmodSync(locked, 0o000);
        writeFileSync(join(cwd, ".envrc"), "export X=1\n");
      },
    });
    const git = ctx.app.coordinator.workspace.git;
    const folder = ctx.project.canonicalPath;
    writeFileSync(join(folder, ".gitignore"), "target/\n.envrc\n");
    await git.runOrThrow(folder, ["add", ".gitignore"]);
    await git.runOrThrow(folder, ["commit", "-m", "ignore"]);
    const state = () => ctx.app.coordinator.workflows.get(ctx.taskId)!;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(state().blockerAction).toMatchObject({
      kind: "protected_files_changed",
      files: [".envrc"],
      unchecked: true,
    });
    expect(state().blocker).toContain("Kith couldn't check every folder for protected files");
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "approve_protected_files");
    await until(
      () =>
        ctx.app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_review" &&
        !ctx.app.coordinator.isActive(ctx.taskId),
      15000,
    );
    expect(state().protectedScanAccepted).toBe(true);
    chmodSync(locked, 0o755);
  }, 60000);
});

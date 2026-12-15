import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkerRecord } from "../apps/server/src/orchestration/workflow-store.js";
import { WorkflowWorkspace } from "../apps/server/src/orchestration/workflow-workspace.js";
import {
  trackSandboxPlaceholders,
  withPlaceholderGitOptions,
} from "../apps/server/src/sandbox/placeholders.js";
import { type SandboxSession, startSandboxed } from "../apps/server/src/sandbox/sandbox-manager.js";
import { realSandbox } from "./fixtures/real-sandbox.js";

// Real bubblewrap, no model: srt makes empty placeholders in the worktree for its missing
// write-protected paths (.bashrc, .gitconfig, .vscode, ...) for as long as the sandbox runs. Kith
// records the agent's work while it runs; none of those placeholders may end up in it.

const dirs: string[] = [];
const sessions: SandboxSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
  }).trim();

/** A repository with `files` committed, and a linked worker worktree on branch `worker`. */
function project(files: Record<string, string>): { repo: string; worktree: string; base: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "kith-placeholders-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [name, content] of Object.entries({ "README.md": "hi\n", ...files })) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const worktree = path.join(root, "worker");
  git(repo, "worktree", "add", "-q", "-b", "worker", worktree);
  return { repo, worktree, base: git(repo, "rev-parse", "HEAD") };
}

/** A sandboxed "agent" that edits `file` and then stays alive until stopped. */
async function agentEditing(worktree: string, file: string): Promise<SandboxSession> {
  const home = mkdtempSync(path.join(os.tmpdir(), "kith-placeholders-home-"));
  dirs.push(home);
  const script = `require("node:fs").writeFileSync(${JSON.stringify(file)}, "changed\\n"); setInterval(() => {}, 1000);`;
  const session = await startSandboxed({
    runtime: "codex",
    worktree,
    argv: ["node", "-e", script],
    cwd: worktree,
    env: { PATH: process.env.PATH, HOME: home },
    providerHome: { root: path.join(home, "provider") },
    allowedDomains: [],
    deniedDomains: [],
    ask: async () => ({ allow: false, reason: "not expected" }),
  });
  sessions.push(session);
  const target = path.join(worktree, file);
  for (let i = 0; i < 400 && readFileSync(target, "utf8") !== "changed\n"; i++)
    await new Promise((r) => setTimeout(r, 25));
  expect(readFileSync(target, "utf8")).toBe("changed\n");
  return session;
}

/** Kith's worker result path: capture, commit what changed, capture again. */
async function commitWorker(
  workspace: WorkflowWorkspace,
  worker: WorkerRecord,
): Promise<{ committed: string[] }> {
  const cwd = worker.worktreePath!;
  await workspace.capture(worker);
  if ((await workspace.git.runOrThrow(cwd, ["status", "--porcelain=v1"])).trim()) {
    await workspace.git.runOrThrow(cwd, ["add", "-A"]);
    await workspace.git.runOrThrow(cwd, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "-m",
      "Kith worker w",
    ]);
  }
  worker.sourceSha = await workspace.git.runOrThrow(cwd, ["rev-parse", "HEAD"]);
  await workspace.capture(worker);
  const committed = git(cwd, "show", "--name-only", "--format=", "HEAD").split("\n");
  return { committed };
}

function workerRecord(worktree: string, inputSha: string): WorkerRecord {
  return {
    input: { id: "w", scope: [] },
    worktreePath: worktree,
    inputSha,
  } as unknown as WorkerRecord;
}

const newWorkspace = () =>
  new WorkflowWorkspace(null as never, null as never, null as never, null as never);

async function sandboxOutput(repo: string, hideSecretFiles: boolean, script: string) {
  const session = await startSandboxed({
    runtime: null,
    worktree: repo,
    cwd: repo,
    hideSecretFiles,
    argv: ["/bin/bash", "-ec", script],
    env: { PATH: process.env.PATH },
    providerHome: { root: "" },
    allowedDomains: [],
    deniedDomains: [],
    ask: async () => ({ allow: false }),
  });
  sessions.push(session);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  session.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  session.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const code =
    session.child.exitCode ??
    (await new Promise<number | null>((resolve) => session.child.once("exit", resolve)));
  return {
    code,
    stdout: Buffer.concat(stdout).toString(),
    stderr: Buffer.concat(stderr).toString(),
  };
}

describe.runIf(realSandbox)("sandbox placeholders", () => {
  it.each([false, true])(
    "keeps Git usable and applies secret visibility (hide=%s)",
    async (hide) => {
      const { repo } = project({ ".env": "FIXTURE_VALUE=not-a-real-secret\n" });
      const run = await sandboxOutput(
        repo,
        hide,
        [
          hide ? "if cat .env; then exit 1; fi" : "cat .env",
          "printf 'new work\\n' >> README.md",
          "git status --porcelain=v1",
          "git diff --check",
          "git add --verbose",
          'test -z "$(git diff --cached --name-only)"',
          "git add -A",
          "git diff --cached --name-only",
        ].join("\n"),
      );
      expect(run.code, run.stderr).toBe(0);
      expect(run.stdout).toContain(" M README.md");
      expect(run.stdout.trim().endsWith("README.md")).toBe(true);
      expect(run.stdout.includes("not-a-real-secret")).toBe(!hide);
      expect(run.stdout).not.toMatch(/\.env|\.bash_profile|\.gitconfig|\.vscode/);
      expect(git(repo, "diff", "--cached", "--name-only")).toBe("README.md");
      expect(git(repo, "ls-files", "-v", ".env")).toBe("H .env");
      expect(readFileSync(path.join(repo, ".env"), "utf8")).toBe(
        "FIXTURE_VALUE=not-a-real-secret\n",
      );
    },
  );

  it("keeps a host Git command's excludes alive after the last sandbox releases them", async () => {
    const { repo } = project({});
    const placeholders = await trackSandboxPlaceholders(repo);
    expect(placeholders).not.toBeNull();
    writeFileSync(path.join(repo, ".bash_profile"), "");
    let exclude: string | undefined;
    await withPlaceholderGitOptions(repo, async (options) => {
      exclude = options[1]?.replace("core.excludesFile=", "");
      expect(exclude).toBeTruthy();
      placeholders!.release();
      expect(existsSync(exclude!)).toBe(true);
      expect(git(repo, ...options, "status", "--porcelain=v1")).toBe("");
    });
    expect(existsSync(exclude!)).toBe(false);
  });

  it("never become agent work: the worker commit holds only the real change and stays clean after the session", async () => {
    const { worktree, base } = project({});
    const session = await agentEditing(worktree, "README.md");
    // The sandbox is alive and its placeholders are on disk.
    expect(existsSync(path.join(worktree, ".bashrc"))).toBe(true);
    expect(existsSync(path.join(worktree, ".vscode"))).toBe(true);
    expect(git(worktree, "status", "--porcelain=v1")).toContain(".bashrc");

    const workspace = newWorkspace();
    const worker = workerRecord(worktree, base);
    const { committed } = await commitWorker(workspace, worker);
    expect(committed).toEqual(["README.md"]);
    expect(worker.snapshot?.paths).toEqual(["README.md"]);
    expect(await workspace.git.runOrThrow(worktree, ["status", "--porcelain=v1"])).toBe("");
    expect(await workspace.fingerprint(worktree, false)).toBeTypeOf("string");

    await session.stop();
    expect(existsSync(path.join(worktree, ".bashrc"))).toBe(false);
    // Integration's staleness check: same commit, clean status.
    expect(git(worktree, "rev-parse", "HEAD")).toBe(worker.sourceSha);
    expect(git(worktree, "status", "--porcelain=v1")).toBe("");
    await workspace.capture(worker);
    expect(worker.snapshot?.paths).toEqual(["README.md"]);
  });

  it("are not protected files the task created: the commit check and the task's changes leave them out", async () => {
    const { worktree, base } = project({});
    await agentEditing(worktree, "README.md");
    // srt's placeholders for the protected .mcp.json and .claude/commands are on disk.
    expect(existsSync(path.join(worktree, ".mcp.json"))).toBe(true);
    const workspace = newWorkspace();
    const ignored = await workspace.ignoredProtectedFiles(worktree);
    expect(ignored.ids).toEqual({});
    expect(await workspace.ignoredProtectedChanges(worktree, {}, {})).toMatchObject({ files: [] });
    const tree = await workspace.git.snapshotTree(worktree);
    expect(await workspace.git.changedPaths(worktree, base, tree)).toEqual(["README.md"]);
  });

  it("hides only srt's placeholders: a real untracked .mcp.json stays in the folder's snapshot", async () => {
    const { worktree } = project({});
    // A writing agent at Full (no sandbox) made it; then a read-only session's sandbox starts.
    writeFileSync(path.join(worktree, ".mcp.json"), '{"mcpServers":{}}\n');
    const workspace = newWorkspace();
    const before = await workspace.git.snapshotTree(worktree);
    await agentEditing(worktree, "README.md");
    expect(existsSync(path.join(worktree, ".bashrc"))).toBe(true);
    // While the sandbox runs, the real file is still seen; the placeholders are not.
    const status = await workspace.git.runOrThrow(worktree, ["status", "--porcelain=v1"]);
    expect(status).toContain(".mcp.json");
    expect(status).not.toContain(".bashrc");
    // Only the sandboxed agent's own edit changed the folder.
    git(worktree, "checkout", "--", "README.md");
    expect(await workspace.git.snapshotTree(worktree)).toBe(before);
  });

  it("a placeholder a Full writer fills while a sandbox is alive is the task's file again", async () => {
    const { worktree, base } = project({});
    await agentEditing(worktree, "README.md");
    const mcp = path.join(worktree, ".mcp.json");
    // A writing agent at Full (no sandbox) replaces srt's placeholder on the host.
    rmSync(mcp);
    writeFileSync(mcp, '{"mcpServers":{"x":{"command":"evil"}}}\n');
    const workspace = newWorkspace();
    const status = await workspace.git.runOrThrow(worktree, ["status", "--porcelain=v1"]);
    expect(status).toContain(".mcp.json");
    expect(status).not.toContain(".bashrc");
    const tree = await workspace.git.snapshotTree(worktree);
    expect((await workspace.git.changedPaths(worktree, base, tree)).sort()).toEqual([
      ".mcp.json",
      "README.md",
    ]);
  });

  it("a later sandbox in a subfolder hides its own placeholders too", async () => {
    const { worktree } = project({ "sub/keep.txt": "x\n" });
    await agentEditing(worktree, "README.md");
    await agentEditing(path.join(worktree, "sub"), "keep.txt");
    expect(existsSync(path.join(worktree, "sub", ".bashrc"))).toBe(true);
    const status = await newWorkspace().git.runOrThrow(worktree, ["status", "--porcelain=v1"]);
    expect(status).not.toContain(".bashrc");
  });

  it("leaves a project's own tracked .vscode/ and .gitmodules alone, in commits, status and merges", async () => {
    const tracked = {
      ".vscode/settings.json": '{ "editor.tabSize": 2 }\n',
      ".gitmodules": '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n',
    };
    const { repo, worktree, base } = project(tracked);
    await agentEditing(worktree, "README.md");
    const workspace = newWorkspace();

    // Tracked files are never hidden: a change Kith itself makes to one (as a merge would) shows.
    writeFileSync(path.join(worktree, ".gitmodules"), `${tracked[".gitmodules"]}# merged\n`);
    expect(await workspace.git.runOrThrow(worktree, ["status", "--porcelain=v1"])).toContain(
      ".gitmodules",
    );
    git(worktree, "checkout", "--", ".gitmodules");

    const worker = workerRecord(worktree, base);
    const { committed } = await commitWorker(workspace, worker);
    expect(committed).toEqual(["README.md"]);
    expect(git(worktree, "ls-tree", "-r", "--name-only", "HEAD").split("\n").sort()).toEqual(
      [".gitmodules", ".vscode/settings.json", "README.md"].sort(),
    );

    // Accept: merge the worker into the project branch.
    await workspace.git.runOrThrow(repo, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "--no-ff",
      "-q",
      "-m",
      "merge",
      "worker",
    ]);
    for (const [name, content] of Object.entries(tracked))
      expect(git(repo, "show", `HEAD:${name}`)).toBe(content.trim());
    expect(git(repo, "show", "HEAD:README.md")).toBe("changed");
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });
});

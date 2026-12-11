/**
 * A task's page skill copies, in Kith's real sandbox: real commands run with the options a real
 * task session gets (its captured request through `sessionSandboxOptions`). The session reads its
 * task's copies (references included), cannot change or add to them, cannot read another task's
 * copies, and can still write its own task folder. Skips where the sandbox (bubblewrap and socat)
 * is missing.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type SandboxSession,
  sandboxAvailable,
  startSandboxed,
} from "../apps/server/src/sandbox/sandbox-manager.js";
import {
  type SessionSandboxRequest,
  sessionSandboxOptions,
} from "../apps/server/src/sandbox/session-preparation.js";
import type { SkillsService } from "../apps/server/src/services/skills-service.js";
import { taskPageDraftsDir, taskPageSkillsDir } from "../apps/server/src/services/task-files.js";
import { cleanup, dirs, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
const available = process.platform === "linux" && (await sandboxAvailable()).ok;

const sessions: SandboxSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.stop()));
  await cleanup();
});

describe.runIf(available)("a task session in the real sandbox and its page skill copies", () => {
  it("reads its copies, never writes them, never reads another task's; its folder stays writable", async () => {
    const ctx = await fixture();
    const calls: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      calls.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    // The task's worker session (writable) and one of its read-only sessions.
    const worker = calls.find((call) => !call.readOnly)!;
    const readOnly = calls.find((call) => call.readOnly)!;
    expect(worker).toBeDefined();
    expect(readOnly).toBeDefined();
    const view = taskPageSkillsDir(ctx.app.config.dataDir, ctx.taskId);
    for (const call of calls) expect(call.pageSkillsView).toBe(view);

    // A user's page skill with a reference, as the project's page default (the built-in guide
    // has no references).
    const pkg = join(mkdtempSync(join(tmpdir(), "kith-page-skill-sbx-pkg-")), "team-look");
    dirs.push(dirname(pkg));
    mkdirSync(join(pkg, "references"), { recursive: true });
    writeFileSync(
      join(pkg, "SKILL.md"),
      "---\nname: team-look\ndescription: Our page look\n---\n\nSee [look](references/look.md).\n",
    );
    writeFileSync(join(pkg, "references", "look.md"), "# Look\nCalm.\n");
    const skills = (ctx.app.coordinator.taskPages as unknown as { skills: SkillsService }).skills;
    const look = skills.importPackage(null, pkg);
    skills.setProjectPageDefaults(ctx.project.id, [look.id]);

    // The real page_instructions path makes the copies.
    await ctx.app.coordinator.taskPages!.instructions(
      { id: ctx.taskId, projectId: ctx.project.id },
      worker.worktree,
    );
    const skill = join(view, "team-look");
    const reference = join(skill, "references", "look.md");
    const referenceText = readFileSync(reference, "utf8");
    const skillText = readFileSync(join(skill, "SKILL.md"), "utf8");
    expect(referenceText.length).toBeGreaterThan(0);

    // Another task's copies, in the same data folder.
    const theirs = join(taskPageSkillsDir(ctx.app.config.dataDir, "tsk_another"), "kith-pages");
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, "SKILL.md"), "another task's secret skill\n");

    const home = mkdtempSync(join(tmpdir(), "kith-page-skill-sbx-home-"));
    dirs.push(home);
    const run = async (request: SessionSandboxRequest, cmd: string) => {
      const options = sessionSandboxOptions({ ...request, profile: { nativeConfigRoot: home } });
      const session = await startSandboxed({
        ...options,
        argv: ["sh", "-c", cmd],
        cwd: request.worktree,
        env: process.env,
      });
      sessions.push(session);
      let stdout = "";
      let stderr = "";
      session.stdout.on("data", (d) => (stdout += d));
      session.stderr.on("data", (d) => (stderr += d));
      const code = await new Promise<number | null>((resolve) =>
        session.child.once("exit", (exit) => resolve(exit)),
      );
      return { stdout, stderr, code };
    };

    for (const request of [worker, readOnly]) {
      // 1. Its own copies are readable, references included.
      const read = await run(request, `cat '${reference}'`);
      expect(read.code, read.stderr).toBe(0);
      expect(read.stdout).toBe(referenceText);

      // 2. Neither an existing copy nor a new file can be written.
      const overwrite = await run(request, `echo x > '${join(skill, "SKILL.md")}'`);
      expect(overwrite.code).not.toBe(0);
      const created = await run(request, `echo x > '${join(skill, "references", "new.md")}'`);
      expect(created.code).not.toBe(0);
      const removed = await run(request, `rm -f '${reference}'`);
      expect(removed.code).not.toBe(0);
      expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe(skillText);
      expect(readFileSync(reference, "utf8")).toBe(referenceText);
      expect(() => readFileSync(join(skill, "references", "new.md"))).toThrow();

      // 3. Another task's copies stay hidden.
      const other = await run(request, `cat '${join(theirs, "SKILL.md")}'`);
      expect(other.code).not.toBe(0);
      expect(other.stdout).not.toContain("secret");
    }

    // 4. Control: the session's own task folder is writable.
    const own = await run(worker, `echo control > '${join(worker.worktree, "control.txt")}'`);
    expect(own.code, own.stderr).toBe(0);
    expect(readFileSync(join(worker.worktree, "control.txt"), "utf8")).toBe("control\n");
  }, 60000);

  it("reads its role's skill copies and writes its page drafts in Kith's data folder, nothing else there", async () => {
    const ctx = await fixture();
    const calls: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      calls.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const worker = calls.find((call) => !call.readOnly)!;
    const readOnly = calls.find((call) => call.readOnly)!;
    const dataDir = ctx.app.config.dataDir;
    const home = mkdtempSync(join(tmpdir(), "kith-role-skill-sbx-home-"));
    dirs.push(home);
    const run = async (request: SessionSandboxRequest, cmd: string) => {
      const options = sessionSandboxOptions({ ...request, profile: { nativeConfigRoot: home } });
      const session = await startSandboxed({
        ...options,
        argv: ["sh", "-c", cmd],
        cwd: request.worktree,
        env: process.env,
      });
      sessions.push(session);
      let stderr = "";
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      session.stderr.on("data", (d) => (stderr += d));
      const code = await new Promise<number | null>((resolve) =>
        session.child.once("exit", (exit) => resolve(exit)),
      );
      return { stdout, stderr, code };
    };

    // The role's skill copies: readable, never writable.
    const skillsFolder = worker.kithReads?.find((path) => path.includes("task-skills"));
    expect(skillsFolder, JSON.stringify(worker.kithReads)).toBeDefined();
    const [first] = readdirSync(skillsFolder!);
    const skillFile = join(skillsFolder!, first!, "SKILL.md");
    const skillText = readFileSync(skillFile, "utf8");
    const read = await run(worker, `cat '${skillFile}'`);
    expect(read.code, read.stderr).toBe(0);
    expect(read.stdout).toBe(skillText);
    expect((await run(worker, `echo x > '${skillFile}'`)).code).not.toBe(0);
    expect(readFileSync(skillFile, "utf8")).toBe(skillText);

    // The drafts folder: the writing session writes there; a read-only session cannot.
    expect(worker.pageDrafts).toBe(taskPageDraftsDir(dataDir, ctx.taskId, "lead"));
    const draft = join(worker.pageDrafts!, "results.html");
    const wrote = await run(worker, `echo '<p>draft</p>' > '${draft}'`);
    expect(wrote.code, wrote.stderr).toBe(0);
    expect(readFileSync(draft, "utf8")).toBe("<p>draft</p>\n");
    const blocked = await run(readOnly, `echo x > '${join(readOnly.pageDrafts!, "ro.html")}'`);
    expect(blocked.code).not.toBe(0);

    // The rest of Kith's data folder stays hidden and unwritable: another agent's drafts, its
    // database, and a new folder beside the drafts.
    const other = taskPageDraftsDir(dataDir, ctx.taskId, "w-another");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "theirs.html"), "another agent's draft");
    for (const cmd of [
      `cat '${join(other, "theirs.html")}'`,
      `echo x > '${join(other, "theirs.html")}'`,
      `cat '${ctx.app.config.dbPath}'`,
    ]) {
      const result = await run(worker, cmd);
      expect(result.code, cmd).not.toBe(0);
    }
    expect(readFileSync(join(other, "theirs.html"), "utf8")).toBe("another agent's draft");
    // Beside the drafts folder the session sees only the sandbox's empty stand-in for the hidden
    // data folder: what it makes there never reaches Kith's folder.
    const beside = join(dataDir, "task-page-drafts", ctx.taskId, "made-by-agent");
    await run(worker, `mkdir '${beside}' && echo x > '${join(beside, "f")}'`);
    expect(existsSync(beside)).toBe(false);
  }, 60000);
});

/**
 * The rule: Kith never writes its own files into a task's working folder. Its skill copies, page
 * skill copies and page drafts are in its data folder; the folder an agent works in (the user's
 * own checkout, or a worktree of it) holds only the project and the agent's own work, and the
 * repository's exclude file is never changed. Checked at every turn of a task, in both places.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandReply } from "../apps/server/src/orchestration/command-bridge.js";
import type { SessionSandboxRequest } from "../apps/server/src/sandbox/session-preparation.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;

const result = (reply: CommandReply) => {
  if (!reply.ok) throw new Error(JSON.stringify(reply.error));
  return reply.result as Record<string, unknown>;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

/** What a turn saw in its folder: Kith's names, if any, and the exclude file. */
interface Seen {
  role: string;
  cwd: string;
  kith: string[];
  exclude: string;
  ignored: string;
}

function look(role: string, cwd: string): Seen {
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
  const exclude = join(common, "info", "exclude");
  return {
    role,
    cwd,
    kith: readdirSync(cwd).filter((name) => name === ".kith" || name === ".agents"),
    exclude: existsSync(exclude) ? readFileSync(exclude, "utf8") : "",
    ignored: git(cwd, "status", "--porcelain", "--ignored"),
  };
}

describe("Kith writes nothing of its own in a task's folder", () => {
  for (const workspace of ["worktree", "project"] as const) {
    it(`in ${workspace === "project" ? "the user's own checkout" : "a worktree"}: every turn sees only the project`, async () => {
      const seen: Seen[] = [];
      const prompts: string[] = [];
      let exclude = "";
      const ctx: Ctx = await fixture(
        {
          onLeadTurn: async (text) => {
            prompts.push(text);
            const cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
            // The page instructions are asked for too: they make Kith's page folders.
            await submitWorkflowCommand(text, { page_instructions: {} });
            seen.push(look("lead", cwd));
          },
          onImplementationTurn: async (text) => {
            prompts.push(text);
            const cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
            await submitWorkflowCommand(text, { page_instructions: {} });
            seen.push(look("step", cwd));
          },
        },
        workspace === "project" ? { workspace: "project" } : {},
      );
      const project = ctx.project.canonicalPath;
      exclude = look("before", project).exclude;
      await ctx.app.coordinator.start(ctx.taskId);
      await finished(ctx.app, ctx.taskId);

      expect(seen.map((entry) => entry.role)).toContain("lead");
      expect(seen.map((entry) => entry.role)).toContain("step");
      for (const entry of seen) {
        expect(entry.kith, `${entry.role} in ${entry.cwd}`).toEqual([]);
        expect(entry.exclude, `${entry.role} in ${entry.cwd}`).toBe(exclude);
        expect(entry.ignored, `${entry.role} in ${entry.cwd}`).not.toMatch(/\.kith|\.agents/);
      }
      if (workspace === "project") expect(seen.every((entry) => entry.cwd === project)).toBe(true);
      // Afterwards too.
      expect(look("after", project).kith).toEqual([]);
      expect(look("after", project).exclude).toBe(exclude);
      // The task had skills: their copies are in Kith's data folder, and the prompt names them there.
      expect(
        prompts.some((prompt) => prompt.includes(join(ctx.app.config.dataDir, "task-skills"))),
      ).toBe(true);
    }, 60_000);
  }

  it("a write to the agent's drafts folder is part of the task: never asked", async () => {
    const replies: Array<string> = [];
    const ctx: Ctx = await fixture(
      {
        onImplementationTurn: async (text, context) => {
          if (replies.length) return;
          const reply = result(await submitWorkflowCommand(text, { page_instructions: {} }));
          const drafts = /Where to write: (\S+)\/<name>\.html/.exec(
            reply.instructions as string,
          )![1]!;
          const cwd = ctx.behavior.sessionInputs!.at(-1)!.cwd;
          const write = (file: string, id: string) => {
            const asked = new Promise<string>((resolve) =>
              setTimeout(() => resolve("asked"), 3000),
            );
            const answer = context
              .requestInteraction({
                kind: "permission",
                operation: "file_change",
                resource: file,
                nativeRequestId: id,
                nativeSessionId: "native",
                displaySummary: `Write ${file}`,
                details: { files: [file], sandboxed: true },
                allowedResponses: ["once", "always", "reject"],
              })
              .then((response) => response.response);
            return Promise.race([answer, asked]);
          };
          // The same answer as a write in the task's own folder.
          replies.push(await write(join(cwd, "notes.md"), "cwd-write"));
          replies.push(await write(join(drafts, "results.html"), "drafts-write"));
        },
      },
      { permissionLevel: "workspace" },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(replies).toEqual(["once", "once"]);
  }, 60_000);

  it("after a page is made, later sessions may read its saved versions and the lead is told the file", async () => {
    let pageId = "";
    const prompts: string[] = [];
    const ctx: Ctx = await fixture({
      onLeadTurn: async (text) => {
        prompts.push(text);
        if (pageId) return;
        const reply = result(await submitWorkflowCommand(text, { page_instructions: {} }));
        const drafts = /Where to write: (\S+)\/<name>\.html/.exec(
          reply.instructions as string,
        )![1]!;
        writeFileSync(join(drafts, "plan.html"), SAMPLE_PAGE);
        const submitted = result(
          await submitWorkflowCommand(text, {
            submit_page: { name: "plan", whatChanged: "First plan" },
          }),
        );
        if (submitted.ok !== true) throw new Error(JSON.stringify(submitted));
        pageId = submitted.pageId as string;
      },
    });
    const calls: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      calls.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(pageId).not.toBe("");
    const versions = join(ctx.app.config.dataDir, "pages", pageId, "versions");
    // The first session started before the page existed; a later one may read its versions.
    expect(calls[0]!.kithReads).not.toContain(versions);
    expect(calls.at(-1)!.kithReads).toContain(versions);
    expect(prompts.at(-1)).toContain(`"file":${JSON.stringify(join(versions, "1.html"))}`);
  }, 60_000);
});

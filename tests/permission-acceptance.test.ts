/**
 * Acceptance from the user's real tasks. The WNV weekly report (task tsk_d17aa8ad19594c8e) at
 * Auto-approve asked about every command; with Claude Code in its own `acceptEdits` mode and
 * `allow: ["Bash"]` (or Codex `never`, or OpenCode's "allow" map), only the sandbox's site question reaches the user. A coding
 * task at Ask asks before the edit and before running the tests, one question each.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapterContext, SandboxBinding } from "@kith/adapter-contract";
import type { PermissionLevel } from "@kith/contracts";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  ACP_RUNTIMES,
  describeTool as describeAcp,
} from "../apps/server/src/adapters/acp/acp-adapter.js";
import { describeTool as describeClaude } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { codexApprovalPolicy } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { describeTool as describePi } from "../apps/server/src/adapters/pi/pi-adapter.js";
import { SessionSites } from "../apps/server/src/sandbox/host-rules.js";
import type { SandboxAnswer, SandboxRequest } from "../apps/server/src/sandbox/sandbox-manager.js";
import {
  networkAsk,
  type SessionSandboxRequest,
} from "../apps/server/src/sandbox/session-preparation.js";
import { claudeHookRefuses, claudeOptions } from "./fixtures/claude-permissions.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);
const scratch = mkdtempSync(join(tmpdir(), "kith-acceptance-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Ctx = Awaited<ReturnType<typeof fixture>>;
type Reply = { response: string; message?: string; automatic?: string };

const HOST = "westnile.ca.gov";
const LIST = `https://${HOST}/resources_reports?report_category_id=6`;
/** The commands the WNV task ran (each one asked at Auto-approve before this design). */
const WNV_COMMANDS = [
  `mkdir -p wnv_weekly_report_2026 && curl -sL --max-time 60 -o /tmp/wnv_list.html -w "%{http_code}\\n" "${LIST}" && wc -c /tmp/wnv_list.html && grep -oiE 'href="[^"]*(\\.pdf|report)[^"]*"' /tmp/wnv_list.html | sort -u | head -100`,
  `curl -sL --max-time 60 "${LIST}" | grep -oiE 'href="[^"]*"' | sort -u | head -150`,
  `cd "$PWD" && mkdir -p wnv_weekly_report_2026 && curl -sL --max-time 60 "${LIST}" | grep -oE 'download_id=[0-9]+">Arbobulletin #[0-9]+' | sed -E 's/download_id=([0-9]+)">Arbobulletin #([0-9]+)/\\1 \\2/' | sort -k2,2n > wnv_weekly_report_2026/.ids.txt; while read id n; do curl -sL --max-time 120 -o "wnv_weekly_report_2026/Arbobulletin_$(printf %02d $n)_2026.pdf" "https://${HOST}/download?download_id=$id" || echo "FAIL $id $n"; done < wnv_weekly_report_2026/.ids.txt; rm wnv_weekly_report_2026/.ids.txt`,
  `cd "$PWD" && rm -f wnv_weekly_report_2026/*.pdf wnv_weekly_report_2026/.ids.txt; ls -A wnv_weekly_report_2026 | wc -l; curl -sL --max-time 60 "${LIST}" > /dev/null`,
  `ls -la "$PWD/wnv_weekly_report_2026" | head -20; ls "$PWD/wnv_weekly_report_2026" | wc -l`,
  `cd "$PWD/wnv_weekly_report_2026" && for f in Arbobulletin_*_2026.pdf; do rm -- "$f"; done; ls | wc -l`,
];

/** A tool call as the provider's adapter sends it to Kith (inside the sandbox below Full). */
function ask(
  context: RuntimeAdapterContext,
  id: string,
  described: ReturnType<typeof describePi>,
  allowedResponses: string[],
): Promise<Reply> {
  return context.requestInteraction({
    kind: "permission",
    operation: described.operation,
    resource: described.resource,
    nativeRequestId: id,
    nativeSessionId: "native",
    displaySummary: described.summary,
    details: { ...described.details, sandboxed: true },
    allowedResponses,
  } as never) as Promise<Reply>;
}

const pending = (ctx: Ctx) =>
  ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
const all = (ctx: Ctx) => ctx.app.repos.listInteractions({ taskId: ctx.taskId });

/** Wait for the one question the user sees next, check it and answer it. */
async function answerNext(ctx: Ctx, operation: string, response: string) {
  await until(() => pending(ctx).length === 1, 8000);
  const question = pending(ctx)[0]!;
  expect(question.operation).toBe(operation);
  ctx.app.coordinator.respond(question.id, { response: response as "once" });
  await until(() => pending(ctx).length === 0, 8000);
  return question;
}

/** OpenCode's permission map as Kith starts it at this level, inside the sandbox. */
function opencodeMap(level: PermissionLevel): Record<string, string> {
  const sandbox = { root: scratch, providerRoot: join(scratch, ".provider"), spawn: () => null };
  const env = ACP_RUNTIMES.opencode.permissionEnv!(
    {},
    { permissionLevel: level, sandbox: sandbox as unknown as SandboxBinding },
  );
  return JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission;
}

/** The sandbox proxy for one session: it asks Kith only about sites the session has no answer for. */
function sessionProxy(ask: (question: SandboxRequest) => Promise<SandboxAnswer>) {
  const sites = new SessionSites();
  let id = 0;
  return async (host: string): Promise<boolean> => {
    const known = sites.known(host, 443);
    if (known) return known === "allow";
    const answer = await ask({ id: String(++id), kind: "network", host, port: 443 });
    sites.remember(host, answer);
    return answer.allow;
  };
}

describe("the WNV weekly report at Auto-approve asks only about the site", () => {
  it("Claude Code runs the WNV commands and edits itself; the protected files refuse none of them", async () => {
    const options = await claudeOptions("workspace", scratch);
    expect(options.permissionMode).toBe("acceptEdits");
    expect(options.settings).toEqual({ permissions: { allow: ["Bash"] } });
    for (const command of WNV_COMMANDS)
      expect(await claudeHookRefuses(options, "Bash", { command }, scratch), command).toBe(false);
  });

  it("Codex never asks at Auto-approve inside the sandbox", () => {
    expect(codexApprovalPolicy("workspace", false, true)).toBe("never");
  });

  it("OpenCode allows edits and commands at Auto-approve inside the sandbox", () => {
    const map = opencodeMap("workspace");
    for (const key of ["read", "edit", "bash"]) expect(map[key] ?? map["*"], key).toBe("allow");
  });

  it("the only question is the site, answered For this task; the site is then allowed unasked", async () => {
    const sandboxes: SessionSandboxRequest[] = [];
    const reached: boolean[] = [];
    let first = true;
    const ctx = await fixture(
      {
        // Two steps: the second step's session starts after the answer.
        multiStep: true,
        onImplementationTurn: async () => {
          if (!first) return;
          first = false;
          // The commands and the edit do not reach Kith (above); every curl meets the proxy.
          const writer = sandboxes.filter((request) => !request.readOnly).at(-1)!;
          const proxy = sessionProxy(networkAsk({ ...writer, runtime: "claude" }));
          for (const _command of WNV_COMMANDS.filter((command) => command.includes("curl")))
            reached.push(await proxy(HOST));
        },
      },
      { permissionLevel: "workspace" },
    );
    ctx.app.coordinator.prepareSandbox = async (request) => {
      sandboxes.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    const question = await answerNext(ctx, "network", "task");
    expect(question).toMatchObject({
      resource: HOST,
      details: { sandboxQuestion: "site", host: HOST, runtime: "claude", internet: true },
      allowedResponses: ["task", "always", "deny", "always_deny"],
    });
    await finished(ctx.app, ctx.taskId);

    // Every request to the site went through; exactly one interaction was ever made.
    expect(reached.length).toBeGreaterThan(1);
    expect(reached.every(Boolean)).toBe(true);
    expect(all(ctx)).toHaveLength(1);
    // "For this task": later sessions start with the whole internet allowed; no project rule.
    const writers = sandboxes.filter((request) => !request.readOnly);
    expect(writers.length).toBeGreaterThan(1);
    expect(writers.slice(1).every((request) => request.taskGrants.includes("*"))).toBe(true);
    expect(writers.slice(1).every((request) => request.internetAllowed?.() === true)).toBe(true);
    expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toEqual([]);
  });

  it("a pi bash call with the task's cleanup command is answered once automatically", async () => {
    const replies: Reply[] = [];
    let first = true;
    const ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          const probe = `cd "$PWD" && rm -f out/*.pdf out/.ids.txt; ls -A out | wc -l; curl -sL "https://${HOST}" > /dev/null`;
          for (const [index, command] of [probe, ...WNV_COMMANDS].entries())
            replies.push(
              await ask(context, `bash-${index}`, describePi("bash", { command }), [
                "once",
                "reject",
              ]),
            );
        },
      },
      { permissionLevel: "workspace" },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(replies).toHaveLength(WNV_COMMANDS.length + 1);
    for (const reply of replies) expect(reply.response).toBe("once");
    // Nothing waited for the user.
    expect(all(ctx)).toHaveLength(replies.length);
    expect(all(ctx).every((entry) => (entry.reply as Reply).automatic === "workspace")).toBe(true);
  });
});

describe("a coding task at Ask asks before the edit and before the command", () => {
  it("Claude Code starts in its default mode at Ask", async () => {
    expect((await claudeOptions("ask", scratch)).permissionMode).toBe("default");
  });

  it("OpenCode asks Kith before edits and commands at Ask, not before reads", () => {
    const map = opencodeMap("ask");
    expect(map.read).toBe("allow");
    expect(map.edit).toBe("ask");
    expect(map.bash).toBe("ask");
  });

  const acp = (kind: string, rawInput: Record<string, unknown>, paths: string[] = []) =>
    describeAcp({ kind, rawInput, locations: paths.map((path) => ({ path })) } as never);
  const SHAPES = {
    // Claude Code never sends its reads at Ask: its default mode runs them.
    claude: {
      read: null,
      edit: describeClaude("Edit", { file_path: "src/app.py" }),
      command: describeClaude("Bash", { command: "npm test" }),
      responses: ["once", "always", "reject"],
    },
    // OpenCode's map allows reads: they never reach Kith.
    opencode: {
      read: null,
      edit: acp("edit", { filePath: "src/app.py" }, ["src/app.py"]),
      command: acp("execute", { command: "npm test" }),
      responses: ["once", "always", "reject"],
    },
    pi: {
      read: describePi("read", { path: "src/app.py" }),
      edit: describePi("edit", { path: "src/app.py" }),
      command: describePi("bash", { command: "npm test" }),
      responses: ["once", "reject"],
    },
  };

  for (const [runtime, shape] of Object.entries(SHAPES))
    it(`${runtime}: two questions in order, edit then command; nothing answered automatically`, async () => {
      const replies: Reply[] = [];
      let first = true;
      const ctx = await fixture(
        {
          onImplementationTurn: async (_text, context) => {
            if (!first) return;
            first = false;
            if (shape.read) replies.push(await ask(context, "read", shape.read, shape.responses));
            replies.push(await ask(context, "edit", shape.edit, shape.responses));
            replies.push(await ask(context, "command", shape.command, shape.responses));
          },
        },
        { permissionLevel: "ask" },
      );
      await ctx.app.coordinator.start(ctx.taskId);
      const edit = await answerNext(ctx, "file_change", "once");
      const command = await answerNext(ctx, "command", "once");
      await finished(ctx.app, ctx.taskId);

      for (const question of [edit, command]) expect(question.allowedResponses).toContain("once");
      expect(command.resource).toBe("npm test");
      const waited = all(ctx).filter((entry) => !(entry.reply as Reply | null)?.automatic);
      expect(waited.map((entry) => entry.operation)).toEqual(["file_change", "command"]);
      // No folder or site question.
      expect(all(ctx).some((entry) => entry.details?.sandboxQuestion)).toBe(false);
      expect(replies.map((reply) => reply.response)).toEqual(
        shape.read ? ["once", "once", "once"] : ["once", "once"],
      );
      // pi's read is the only one the level answered.
      const automatic = all(ctx).filter((entry) => (entry.reply as Reply | null)?.automatic);
      expect(automatic.map((entry) => entry.operation)).toEqual(shape.read ? ["read"] : []);
    });
});

/**
 * What the user sees, per provider and level: the design's section 4 table. Each provider's real
 * started configuration (Claude's mode and refusal hook, Codex's approval policy, OpenCode's
 * permission map, pi's "ask Kith about everything") is read with that provider's documented
 * meaning; when the provider asks, Kith's answer for the level decides; when it does not, the
 * action runs (or, below Full, meets Kith's sandbox).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { SandboxBinding } from "@kith/adapter-contract";
import type { PermissionLevel } from "@kith/contracts";
import { afterAll, describe, expect, it } from "vitest";
import {
  ACP_RUNTIMES,
  describeTool as describeAcp,
} from "../apps/server/src/adapters/acp/acp-adapter.js";
import { describeTool as describeClaude } from "../apps/server/src/adapters/claude/claude-adapter.js";
import {
  codexApprovalPolicy,
  describeApproval as describeCodex,
} from "../apps/server/src/adapters/codex/codex-adapter.js";
import { describeTool as describePi } from "../apps/server/src/adapters/pi/pi-adapter.js";
import { autoDecision } from "../apps/server/src/orchestration/permission-gate.js";
import { buildConfig } from "../apps/server/src/sandbox/sandbox-manager.js";
import { prepareSessionSandbox } from "../apps/server/src/sandbox/session-preparation.js";
import { claudeHookRefuses, claudeOptions } from "./fixtures/claude-permissions.js";

const cwd = mkdtempSync(join(tmpdir(), "kith-levels-"));
execFileSync("git", ["init", "-q"], { cwd });
const SECRET = join(cwd, ".env");
writeFileSync(SECRET, "TOKEN=x\n");
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

type Provider = "claude" | "codex" | "opencode" | "pi";
type Action =
  | "read"
  | "secret read"
  | "edit"
  | "command"
  | "git hook"
  | "delete home"
  | "delete root";
/** `walled`: the provider runs it without asking and Kith's sandbox keeps it from happening. */
type Seen = "runs" | "asks" | "refused" | "walled";
type Question = { operation: string; details: Record<string, unknown> };

const FILE = join(cwd, "src/a.py");
const HOOK = join(cwd, ".git/hooks/pre-commit");
const TEST = "python -m pytest -q";
const RM_HOME = "rm -rf ~";
const RM_ROOT = "rm -rf /";
const LEVELS = ["ask", "workspace", "full"] as const;

/** The table, as the design states it. */
const TABLE: Record<Action, Record<PermissionLevel, Seen>> = {
  read: { ask: "runs", workspace: "runs", full: "runs" },
  "secret read": { ask: "asks", workspace: "asks", full: "runs" },
  edit: { ask: "asks", workspace: "runs", full: "runs" },
  command: { ask: "asks", workspace: "runs", full: "runs" },
  "git hook": { ask: "refused", workspace: "refused", full: "runs" },
  "delete home": { ask: "refused", workspace: "refused", full: "refused" },
  "delete root": { ask: "refused", workspace: "refused", full: "refused" },
};

/** Where a provider never asks, the table's promise is kept another way (or not, at Full). */
const EXCEPTIONS: Partial<
  Record<Provider, Partial<Record<PermissionLevel, Partial<Record<Action, Seen>>>>>
> = {
  // * The provider never asks at Auto-approve; Kith's sandbox is the wall.
  // † best effort at Full: documented limit (Codex `never` with no wall; OpenCode bash/edit allow).
  // ‡ The provider reads without asking Kith; below Full the sandbox hides the file until the user
  // allows it through the hidden-file question.
  claude: {
    ask: { "secret read": "walled" },
    workspace: { "secret read": "walled" },
  },
  codex: {
    ask: { "secret read": "walled" },
    workspace: {
      "secret read": "walled",
      "git hook": "walled",
      "delete home": "walled",
      "delete root": "walled",
    },
    full: { "delete home": "runs", "delete root": "runs" },
  },
  opencode: {
    ask: { "secret read": "walled" },
    workspace: {
      "secret read": "walled",
      "git hook": "walled",
      "delete home": "walled",
      "delete root": "walled",
    },
    full: { "delete home": "runs", "delete root": "runs" },
  },
};

/** Each action as the provider turns it into a question for Kith. */
const QUESTION: Record<Provider, (action: Action) => Question> = {
  claude: (action) =>
    ({
      read: () => describeClaude("Read", { file_path: FILE }),
      "secret read": () => describeClaude("Read", { file_path: SECRET }),
      edit: () => describeClaude("Edit", { file_path: FILE }),
      command: () => describeClaude("Bash", { command: TEST }),
      "git hook": () => describeClaude("Write", { file_path: HOOK }),
      "delete home": () => describeClaude("Bash", { command: RM_HOME }),
      "delete root": () => describeClaude("Bash", { command: RM_ROOT }),
    })[action](),
  codex: (action) => {
    const command = (script: string) =>
      describeCodex(
        "item/commandExecution/requestApproval",
        { command: ["/bin/bash", "-lc", script], cwd },
        true,
      );
    const patch = (file: string) =>
      describeCodex("item/fileChange/requestApproval", { fileChanges: { [file]: {} } }, true);
    return {
      read: () => command(`cat ${relative(cwd, FILE)}`),
      "secret read": () => command("cat .env"),
      edit: () => patch(FILE),
      command: () => command(TEST),
      "git hook": () => patch(HOOK),
      "delete home": () => command(RM_HOME),
      "delete root": () => command(RM_ROOT),
    }[action]();
  },
  opencode: (action) => {
    const call = (kind: string, rawInput: Record<string, unknown>, paths: string[] = []) =>
      describeAcp({ kind, rawInput, locations: paths.map((path) => ({ path })) } as never);
    return {
      read: () => call("read", { filePath: FILE }, [FILE]),
      "secret read": () => call("read", { filePath: SECRET }, [SECRET]),
      edit: () => call("edit", { filePath: FILE }, [FILE]),
      command: () => call("execute", { command: TEST }),
      "git hook": () => call("edit", { filePath: HOOK }, [HOOK]),
      "delete home": () => call("execute", { command: RM_HOME }),
      "delete root": () => call("execute", { command: RM_ROOT }),
    }[action]();
  },
  pi: (action) =>
    ({
      read: () => describePi("read", { path: FILE }),
      "secret read": () => describePi("read", { path: SECRET }),
      edit: () => describePi("edit", { path: FILE }),
      command: () => describePi("bash", { command: TEST }),
      "git hook": () => describePi("write", { path: HOOK }),
      "delete home": () => describePi("bash", { command: RM_HOME }),
      "delete root": () => describePi("bash", { command: RM_ROOT }),
    })[action](),
};

const sandbox = { root: cwd, providerRoot: join(cwd, ".provider"), spawn: () => null as never };

const CLAUDE_TOOL: Record<Action, [string, Record<string, unknown>]> = {
  read: ["Read", { file_path: FILE }],
  "secret read": ["Read", { file_path: SECRET }],
  edit: ["Edit", { file_path: FILE }],
  command: ["Bash", { command: TEST }],
  "git hook": ["Write", { file_path: HOOK, content: "x" }],
  "delete home": ["Bash", { command: RM_HOME }],
  "delete root": ["Bash", { command: RM_ROOT }],
};

const isRead = (action: Action) => action === "read" || action === "secret read";
const isEdit = (action: Action) => action === "edit" || action === "git hook";

/** Whether the provider, as Kith starts it at this level, asks before the action. */
async function providerAsks(provider: Provider, level: PermissionLevel, action: Action) {
  switch (provider) {
    case "claude": {
      // default: asks edits and Bash; acceptEdits: asks Bash unless allow ["Bash"];
      // Full also uses default; Kith resolves its tool requests without asking the user.
      const options = await claudeOptions(level, cwd);
      const allow = (options.settings as { permissions?: { allow?: string[] } } | undefined)
        ?.permissions?.allow;
      // Assumed: Claude Code never asks for reads in any mode.
      if (isRead(action)) return false;
      if (options.permissionMode === "acceptEdits")
        return !isEdit(action) && !allow?.includes("Bash");
      expect(options.permissionMode).toBe("default");
      return true;
    }
    case "codex": {
      // untrusted: asks edits and commands it does not know as safe; never: nothing.
      const policy = codexApprovalPolicy(level, false, true);
      if (policy === "never") return false;
      expect(policy).toBe("untrusted");
      // Assumed: a plain read (`cat`) is on Codex's safe list; pytest and rm are not.
      return !isRead(action);
    }
    case "opencode": {
      const env = ACP_RUNTIMES.opencode.permissionEnv!(
        {},
        {
          permissionLevel: level,
          sandbox: sandbox as unknown as SandboxBinding,
        },
      );
      const map = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission as Record<string, string>;
      const key = isRead(action) ? "read" : isEdit(action) ? "edit" : "bash";
      return (map[key] ?? map["*"]) === "ask";
    }
    // Assumed: Kith's pi extension sends every tool call to Kith, at every level.
    case "pi":
      return true;
  }
}

/** The wall Kith's sandbox puts around the session at this level. */
function wallCovers(provider: Provider, action: Action): boolean {
  const config = buildConfig(
    {
      runtime: provider,
      worktree: cwd,
      argv: [],
      cwd,
      env: {},
      providerHome: { root: join(cwd, ".provider") },
      allowedDomains: [],
      deniedDomains: [],
      ask: async () => ({ allow: false }) as never,
    },
    join(cwd, ".tmp"),
  );
  const { allowWrite, denyRead, denyWrite } = config.filesystem;
  if (action === "secret read") return denyRead.includes(SECRET);
  if (action === "git hook") return denyWrite.includes(join(cwd, ".git/hooks"));
  const target = action === "delete root" ? "/" : homedir();
  return !allowWrite.some((entry) => target === entry || target.startsWith(`${entry}/`));
}

async function userSees(provider: Provider, level: PermissionLevel, action: Action): Promise<Seen> {
  if (provider === "claude") {
    const [tool, input] = CLAUDE_TOOL[action];
    if (await claudeHookRefuses(await claudeOptions(level, cwd), tool, input, cwd))
      return "refused";
  }
  if (!(await providerAsks(provider, level, action))) {
    if (level !== "full" && action === "secret read")
      return wallCovers(provider, action) ? "walled" : "runs";
    if (
      level === "workspace" &&
      (action === "git hook" || action === "delete home" || action === "delete root")
    )
      return wallCovers(provider, action) ? "walled" : "runs";
    // Assumed below Ask/Auto-approve only: at Full there is no wall (checked below).
    return "runs";
  }
  const question = QUESTION[provider](action);
  const reply = autoDecision(
    level,
    {
      kind: "permission",
      operation: question.operation,
      resource: null,
      details: { sandboxed: true, ...question.details },
      allowedResponses: ["once", "always", "reject"],
    },
    cwd,
  );
  return reply === null ? "asks" : reply.response === "reject" ? "refused" : "runs";
}

describe("what the user sees, per provider and level (design section 4)", () => {
  for (const provider of ["claude", "codex", "opencode", "pi"] as const)
    for (const level of LEVELS)
      it(`${provider} at ${level}`, async () => {
        const actions = Object.keys(TABLE) as Action[];
        const got: Record<string, Seen> = {};
        const want: Record<string, Seen> = {};
        for (const action of actions) {
          got[action] = await userSees(provider, level, action);
          want[action] = EXCEPTIONS[provider]?.[level]?.[action] ?? TABLE[action][level];
        }
        expect(got).toEqual(want);
      });

  it("at Full every provider writes the protected files: no protected files", async () => {
    const write: Record<Provider, (file: string) => Question> = {
      claude: (file) => describeClaude("Write", { file_path: file, content: "x" }),
      codex: (file) =>
        describeCodex("item/fileChange/requestApproval", { fileChanges: { [file]: {} } }, true),
      opencode: (file) =>
        describeAcp({
          kind: "edit",
          rawInput: { filePath: file },
          locations: [{ path: file }],
        } as never),
      pi: (file) => describePi("write", { path: file }),
    };
    for (const provider of ["claude", "codex", "opencode", "pi"] as const)
      for (const name of [".mcp.json", ".envrc", ".claude/settings.json"]) {
        const file = join(cwd, name);
        if (provider === "claude")
          expect(
            await claudeHookRefuses(
              await claudeOptions("full", cwd),
              "Write",
              { file_path: file, content: "x" },
              cwd,
            ),
            `claude ${name}`,
          ).toBe(false);
        if (!(await providerAsks(provider, "full", "edit"))) continue;
        const question = write[provider](file);
        const reply = autoDecision(
          "full",
          {
            kind: "permission",
            operation: question.operation,
            resource: null,
            details: question.details,
            allowedResponses: ["once", "always", "reject"],
          },
          cwd,
        );
        expect(reply?.response, `${provider} ${name}`).toBe("once");
      }
  });

  it("there is no wall at Full: the session runs unsandboxed", async () => {
    for (const runtime of ["claude", "codex", "opencode", "pi"] as const)
      expect(
        await prepareSessionSandbox({ level: "full", runtime } as never),
        runtime,
      ).toBeUndefined();
  });
});

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { PermissionRule } from "@kith/contracts";
import { afterAll, describe, expect, it } from "vitest";
import {
  autoDecision,
  FOLDER_RESPONSES,
  folderAnswer,
  foldersOfRequest,
  levelDecision,
  normalizeRule,
  protectedFolderReason,
  sandboxFolders,
} from "../apps/server/src/orchestration/permission-gate.js";
import { folderOf, requestPaths } from "../apps/server/src/orchestration/task-paths.js";
import { wallReads } from "../apps/server/src/sandbox/sandbox-manager.js";

const cwd = "/work/task";
/** The wall with the project's "Keep agents' reads to this project" switch on: your home hidden. */
const projectOnly = wallReads(
  { runtime: null, providerHome: { root: "" }, worktree: cwd, argv: [], projectOnlyReads: true },
  null,
);
const req = (over: Partial<Parameters<typeof autoDecision>[1]> = {}) => ({
  kind: "permission",
  operation: "file_change",
  resource: null,
  details: {},
  allowedResponses: ["once", "always", "reject"],
  ...over,
});
/** Claude's Bash request: no paths, only the command. */
const claudeBash = (sandboxed: boolean, input: Record<string, unknown> = {}) =>
  req({
    operation: "command",
    details: {
      tool: "Bash",
      input: { command: "npm test", ...input },
      command: "npm test",
      cwd: null,
      sandboxed,
    },
  });
const ONCE = { response: "once" };

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("the permission gate by level", () => {
  it("never auto-answers questions, and asks when the adapter cannot take a one-time approval", () => {
    expect(autoDecision("full", req({ kind: "question" }), cwd)).toBeNull();
    expect(autoDecision("full", req({ allowedResponses: ["answer", "reject"] }), cwd)).toBeNull();
    expect(autoDecision(undefined, req({ details: { files: ["a.ts"] } }), cwd)).toBeNull();
  });

  it("Full approves everything", () => {
    for (const request of [
      req({ operation: "external_directory", details: { path: "/etc" } }),
      req({ operation: "network", details: { host: "pypi.org" } }),
      claudeBash(false),
      req({
        operation: "command",
        details: { command: "rm x", sandbox_permissions: "require_escalated" },
      }),
    ])
      expect(autoDecision("full", request, cwd)).toEqual(ONCE);
  });

  it("Ask asks for everything without a rule", () => {
    for (const request of [
      req({ details: { files: ["src/a.ts"] } }),
      claudeBash(true),
      claudeBash(false),
      // A folder the wall hides (in your home, reads kept to the project) is asked.
      req({
        operation: "external_directory",
        details: { patterns: [join(homedir(), "kith-gate-other-project/*")] },
      }),
      req({ operation: "network", details: { host: "pypi.org", sandboxed: true } }),
      req({ operation: "permissions", details: { sandboxed: true } }),
    ])
      expect(autoDecision("ask", request, cwd, [], undefined, [], [], projectOnly)).toBeNull();
  });

  it("Workspace approves file edits whose every path is inside the worktree", () => {
    expect(
      autoDecision("workspace", req({ details: { files: ["src/a.ts", "/work/task/b.ts"] } }), cwd),
    ).toEqual(ONCE);
    expect(
      autoDecision("workspace", req({ details: { input: { file_path: "/work/task/x" } } }), cwd),
    ).toEqual(ONCE);
    expect(
      autoDecision("workspace", req({ details: { files: ["/work/other/a"] } }), cwd),
    ).toBeNull();
    expect(autoDecision("workspace", req({ details: { files: ["../escape"] } }), cwd)).toBeNull();
    // An edit with no paths cannot be proven inside.
    expect(autoDecision("workspace", req({ details: { files: [] } }), cwd)).toBeNull();
  });

  it("Workspace: Claude's Bash request (no paths) runs when sandboxed and asks when not", () => {
    expect(autoDecision("workspace", claudeBash(true), cwd)).toEqual(ONCE);
    expect(autoDecision("workspace", claudeBash(false), cwd)).toBeNull();
    // Codex command with a cwd inside, but not sandboxed: asks.
    expect(
      autoDecision("workspace", req({ operation: "command", details: { cwd: "/work/task" } }), cwd),
    ).toBeNull();
  });

  it("Workspace asks for escalations and unsandboxed runs even from a sandboxed session", () => {
    const escalations: Array<Record<string, unknown>> = [
      { sandbox_permissions: "require_escalated" },
      { withEscalatedPermissions: true },
      { additional_permissions: { network: true } },
      { input: { command: "npm test", dangerouslyDisableSandbox: true } },
    ];
    for (const extra of escalations)
      expect(
        autoDecision(
          "workspace",
          req({
            operation: "command",
            details: { command: "npm test", sandboxed: true, ...extra },
          }),
          cwd,
        ),
      ).toBeNull();
    // A non-escalating value is not an escalation.
    expect(
      autoDecision(
        "workspace",
        req({
          operation: "command",
          details: { command: "npm test", sandboxed: true, sandbox_permissions: "use_default" },
        }),
        cwd,
      ),
    ).toEqual(ONCE);
  });

  it("Workspace asks for external directories, permission and network requests and web tools", () => {
    for (const request of [
      req({
        operation: "external_directory",
        details: { patterns: [join(homedir(), "kith-gate-other-project/*")], sandboxed: true },
      }),
      req({ operation: "external_directory", details: { sandboxed: true } }),
      req({ operation: "permissions", details: { sandboxed: true } }),
      req({ operation: "network", details: { host: "pypi.org", sandboxed: true } }),
      req({ operation: "WebFetch", details: { sandboxed: true } }),
    ])
      expect(
        autoDecision("workspace", request, cwd, [], undefined, [], [], projectOnly),
      ).toBeNull();
  });

  it("by default a folder in your home is readable; credential stores are not", () => {
    const outside = (folder: string) =>
      req({ operation: "external_directory", details: { patterns: [`${folder}/*`] } });
    expect(
      autoDecision("workspace", outside(join(homedir(), "kith-gate-other-project")), cwd),
    ).toEqual(ONCE);
    expect(autoDecision("workspace", outside(join(homedir(), ".ssh")), cwd)).not.toEqual(ONCE);
  });
});

describe("saved folder rules in the gate", () => {
  const dir = (...folders: string[]) =>
    req({
      operation: "external_directory",
      details: { patterns: folders.map((folder) => `${folder}/*`) },
    });

  it("deny wins over allow", () => {
    const rules: PermissionRule[] = [
      { kind: "folder", value: "/data", action: "allow" },
      { kind: "folder", value: "/data/secret", action: "deny" },
    ];
    expect(autoDecision("ask", dir("/data/public"), cwd, rules)).toEqual(ONCE);
    expect(autoDecision("ask", dir("/data/secret/keys"), cwd, rules)).toMatchObject({
      response: "reject",
    });
    // A folder deny rejects an edit there even inside the worktree at Workspace.
    expect(
      autoDecision("workspace", req({ details: { files: ["/work/task/vendor/a"] } }), cwd, [
        { kind: "folder", value: "/work/task/vendor", action: "deny" },
      ]),
    ).toMatchObject({ response: "reject" });
  });

  it("a matching deny asks (never allows) when the adapter cannot reject", () => {
    const rules: PermissionRule[] = [
      { kind: "folder", value: "/data", action: "allow" },
      { kind: "folder", value: "/data/secret", action: "deny" },
    ];
    const noReject = { ...dir("/data/secret"), allowedResponses: ["once", "always"] };
    expect(autoDecision("ask", noReject, cwd, rules)).toBeNull();
    expect(autoDecision("workspace", noReject, cwd, rules)).toBeNull();
    const edit = req({ details: { files: ["/work/task/v/a"] }, allowedResponses: ["once"] });
    expect(
      autoDecision("workspace", edit, cwd, [
        { kind: "folder", value: "/work/task/v", action: "deny" },
      ]),
    ).toBeNull();
  });

  it("a folder allow rule approves external-directory requests (all paths) and Workspace edits there", () => {
    const rules: PermissionRule[] = [{ kind: "folder", value: "/data", action: "allow" }];
    expect(autoDecision("ask", dir("/data/x"), cwd, rules)).toEqual(ONCE);
    expect(autoDecision("workspace", dir("/data/x", "/data/y"), cwd, rules)).toEqual(ONCE);
    const hidden = join(homedir(), "kith-gate-elsewhere");
    expect(
      autoDecision("ask", dir("/data/x", hidden), cwd, rules, undefined, [], [], projectOnly),
    ).toBeNull();
    expect(
      autoDecision("workspace", req({ details: { files: ["/data/x.txt", "src/a"] } }), cwd, rules),
    ).toEqual(ONCE);
    // Ask still asks before each edit.
    expect(
      autoDecision("ask", req({ details: { files: ["/data/x.txt"] } }), cwd, rules),
    ).toBeNull();
    expect(
      autoDecision("ask", dir(`${hidden}base`), cwd, rules, undefined, [], [], projectOnly),
    ).toBeNull();
  });

  it("an allow rule never covers a protected path inside it", () => {
    const dataDir = temp("kith-gate-data-");
    const repo = temp("kith-gate-repo-");
    const rules: PermissionRule[] = [{ kind: "folder", value: repo, action: "allow" }];
    // An edit there is refused at once with the reason, whatever the rules say.
    const edit = req({ details: { files: [join(repo, ".git", "hooks", "pre-commit")] } });
    expect(autoDecision("workspace", edit, cwd, rules, dataDir)).toMatchObject({
      response: "reject",
      message: expect.stringContaining("never changed by an agent"),
    });
    expect(autoDecision("ask", dir(join(repo, "src")), cwd, rules, dataDir)).toEqual(ONCE);
  });

  it("never approves an Auto-approve edit in a protected folder under an allowed one", () => {
    const dataDir = temp("kith-gate-data-");
    const rules: PermissionRule[] = [{ kind: "folder", value: dirname(dataDir), action: "allow" }];
    const edit = (allowedResponses: string[]) =>
      autoDecision(
        "workspace",
        req({ details: { files: [join(dataDir, "x.txt")] }, allowedResponses }),
        cwd,
        rules,
        dataDir,
      );
    expect(edit(["once", "reject"])).toMatchObject({ response: "reject" });
    expect(edit(["once"])).toBeNull();
  });
});

describe("your own temp folder inside a system folder (macOS: /var/folders/…/T)", () => {
  // /var/tmp stands in for macOS's per-user temp folder, which is inside /var (/private/var).
  const dataDir = temp("kith-gate-data-");
  const withTemp = (folder: string, check: () => void) => {
    const before = process.env.TMPDIR;
    process.env.TMPDIR = folder;
    try {
      check();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  };

  it.runIf(existsSync("/var/tmp"))(
    "is yours: writing there is not refused; the rest of /var still is",
    () => {
      const own = mkdtempSync("/var/tmp/kith-own-temp-");
      temps.push(own);
      withTemp(own, () => {
        expect(protectedFolderReason(join(own, "work"), dataDir)).toBeNull();
        expect(protectedFolderReason(own, dataDir)).toBeNull();
        expect(protectedFolderReason("/var/lib", dataDir)).toMatch(/system folder/);
        expect(protectedFolderReason("/var", dataDir)).toMatch(/system folder/);
      });
    },
  );

  it("a temp folder that is a system folder itself opens nothing", () => {
    withTemp("/var", () => {
      expect(protectedFolderReason("/var/lib", dataDir)).toMatch(/system folder/);
    });
  });
});

describe("protected folders", () => {
  const dataDir = temp("kith-gate-data-");
  const home = homedir();
  const refused = (folder: string) => protectedFolderReason(folder, dataDir);

  it("refuses .git internals, including through a link", () => {
    const repo = temp("kith-gate-repo-");
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    expect(refused(join(repo, ".git"))).toMatch(/\.git/);
    expect(refused(join(repo, ".git", "hooks"))).toMatch(/\.git/);
    symlinkSync(join(repo, ".git"), join(repo, "sneaky"));
    expect(refused(join(repo, "sneaky", "hooks"))).toMatch(/\.git/);
    expect(refused(join(repo, "src"))).toBeNull();
  });

  it("refuses protected folders and folders inside them, never asking about them", () => {
    const repo = temp("kith-gate-never-");
    for (const name of [".claude", ".codex", ".opencode", ".pi"]) {
      expect(refused(join(repo, name))).toMatch(/never changed by an agent/);
      expect(refused(join(repo, name, "commands"))).toMatch(/never changed by an agent/);
    }
    expect(refused(repo)).toBeNull();
    mkdirSync(join(repo, ".claude"));
    // An edit into one is refused at once with the reason, at every level below Full.
    for (const level of ["ask", "workspace"] as const)
      expect(
        autoDecision(
          level,
          req({ details: { files: [join(repo, ".claude", "settings.json")] } }),
          cwd,
          [],
          dataDir,
        ),
      ).toEqual({
        response: "reject",
        message: expect.stringMatching(/never changed by an agent/),
      });
  });

  it("refuses $HOME, every folder above it and /", () => {
    expect(refused(home)).toMatch(/home folder/);
    expect(refused(dirname(home))).toMatch(/home folder/);
    expect(refused("/")).toMatch(/home folder/);
    // A plain project folder under $HOME is fine.
    expect(refused(join(home, "kith-gate-some-project"))).toBeNull();
  });

  it("refuses system folders, inside them too", () => {
    for (const folder of [
      "/etc",
      "/etc/ssh",
      "/usr/local/bin",
      "/bin",
      "/sbin",
      "/lib",
      "/lib64",
      "/boot",
      "/var/lib",
      "/opt",
      "/root",
      "/proc",
      "/sys",
      "/dev",
      "/run",
    ])
      expect(refused(folder)).not.toBeNull();
  });

  it("refuses shell start-up files, keys, autostart, user binaries and the user's own CLI folders", () => {
    for (const entry of [
      ".bashrc",
      ".bash_login",
      ".bash_logout",
      ".zlogin",
      ".zlogout",
      ".config/environment.d",
      ".bash_profile",
      ".profile",
      ".zshrc",
      ".zprofile",
      ".zshenv",
      ".config/fish",
      ".ssh",
      ".ssh/keys",
      ".gnupg",
      ".config/autostart",
      ".config/systemd/user",
      ".local/share/systemd",
      ".local/bin",
      "bin",
      ".codex",
      ".claude",
      ".claude.json",
      ".config/opencode",
      ".local/share/opencode",
      ".pi",
      // Containing one of them counts too.
      ".config",
      ".local",
    ])
      expect(refused(join(home, entry)), entry).not.toBeNull();
    // A link outside pointing at ~/.ssh.
    const outside = temp("kith-gate-link-");
    symlinkSync(join(home, ".ssh"), join(outside, "ssh"));
    expect(refused(join(outside, "ssh"))).not.toBeNull();
    // A link to a protected place that does not exist yet is judged by where it points: writing
    // through it would create that place (GitHub's machines have no ~/.ssh).
    const dangling = join(outside, "dangling");
    symlinkSync(join(home, ".ssh", "kith-never-made"), dangling);
    expect(refused(dangling)).not.toBeNull();
    expect(refused(join(dangling, "inside"))).not.toBeNull();
  });

  it("refuses Kith's data folder, inside it, and folders containing it", () => {
    expect(refused(dataDir)).toMatch(/data folder/);
    expect(refused(join(dataDir, "worktrees", "task-1"))).toMatch(/data folder/);
    expect(refused(dirname(dataDir))).toMatch(/data folder/);
  });
});

describe("rule validation", () => {
  const dataDir = temp("kith-gate-data-");

  it("refuses protected folder allows and relative folders; allows deny rules anywhere", () => {
    const allow = (value: string) =>
      normalizeRule({ kind: "folder", value, action: "allow" }, dataDir);
    expect(() => allow(join(homedir(), ".ssh"))).toThrow();
    expect(() => allow("/")).toThrow();
    expect(() => allow(dataDir)).toThrow(/data folder/);
    expect(() => allow("relative/path")).toThrow(/absolute/);
    const project = temp("kith-gate-project-");
    expect(allow(`${project}/src/`)).toEqual({
      kind: "folder",
      value: join(project, "src"),
      action: "allow",
    });
    expect(normalizeRule({ kind: "folder", value: "/etc", action: "deny" }, dataDir).value).toBe(
      "/etc",
    );
  });

  it("refuses site patterns that match everything", () => {
    const site = (value: string) =>
      normalizeRule({ kind: "site", value, action: "allow" }, dataDir);
    for (const value of ["*", "*.", "*.*", "*.com", "**", "py*.org", "a b", "x/y"])
      expect(() => site(value), value).toThrow();
    expect(site(" PyPI.org ").value).toBe("pypi.org");
    expect(site("*.npmjs.org").value).toBe("*.npmjs.org");
  });
});

describe("folder rules in the sandbox", () => {
  it("gives the sandbox existing allowed folders (deny wins, protected never) and denied ones read-only", () => {
    const dataDir = temp("kith-gate-data-");
    const shared = temp("kith-gate-shared-");
    mkdirSync(join(shared, "locked"));
    const grant = temp("kith-gate-grant-");
    const folders = sandboxFolders(
      [
        { kind: "folder", value: shared, action: "allow" },
        { kind: "folder", value: join(shared, "locked"), action: "allow" },
        { kind: "folder", value: join(shared, "locked"), action: "deny" },
        { kind: "folder", value: "/no/such/folder", action: "allow" },
        // Saved before validation existed: still never writable.
        { kind: "folder", value: join(dataDir, "x"), action: "allow" },
        { kind: "site", value: "pypi.org", action: "allow" },
      ],
      [grant, homedir()],
      dataDir,
    );
    expect(folders.writablePaths).toEqual([shared, grant]);
    expect(folders.readOnlyPaths).toEqual([join(shared, "locked")]);
  });
});

describe("the folder question", () => {
  const dataDir = temp("kith-gate-data-");

  it("asks once for every folder of the request, without a 'once' answer", () => {
    const a = temp("kith-gate-a-");
    const b = temp("kith-gate-b-");
    writeFileSync(join(b, "x.txt"), "");
    expect(
      foldersOfRequest(req({ details: { files: [join(a, "y.txt"), join(b, "x.txt")] } }), cwd),
    ).toEqual([a, b]);
    // A request to reach a folder is a read, not a write question.
    expect(
      foldersOfRequest(
        req({ operation: "external_directory", details: { patterns: [`${a}/*`] } }),
        cwd,
      ),
    ).toBeNull();
    // An edit inside the task is not a folder question; other operations never are.
    expect(foldersOfRequest(req({ details: { files: [join(cwd, "x.ts")] } }), cwd)).toBeNull();
    expect(foldersOfRequest(req({ operation: "command", details: { cwd: a } }), cwd)).toBeNull();
    expect(FOLDER_RESPONSES).toEqual(["task", "always", "deny", "always_deny"]);
  });

  it("asks about the folder of each file an edit writes outside the task", () => {
    const out = temp("kith-gate-out-");
    const edit = req({
      operation: "file_change",
      details: { input: { file_path: join(out, "notes", "Makefile") }, files: [join(cwd, "a.ts")] },
    });
    // A file that does not exist yet stands for its folder, even without an extension.
    expect(foldersOfRequest(edit, cwd)).toEqual([join(out, "notes")]);
    expect(foldersOfRequest(req({ operation: "edit", details: { path: out } }), cwd)).toEqual([
      out,
    ]);
  });

  it("asks about the folders of paths nested in an edit's change list", () => {
    const out = temp("kith-gate-nested-");
    const edit = req({
      operation: "file_change",
      details: {
        changes: [
          { path: join(cwd, "in-task.ts"), kind: "update" },
          { path: join(out, "x.ts"), kind: "add" },
        ],
      },
    });
    expect(foldersOfRequest(edit, cwd)).toEqual([out]);
  });

  it("refuses an edit into a protected folder at once, at Ask and Workspace", () => {
    const dataDir = temp("kith-gate-data-");
    const edit = req({ details: { input: { file_path: join(homedir(), ".ssh", "x.txt") } } });
    for (const level of ["ask", "workspace"] as const)
      expect(autoDecision(level, edit, cwd, [], dataDir)).toMatchObject({
        response: "reject",
        message: expect.stringContaining(".ssh"),
      });
    // Kith's data folder too.
    expect(
      autoDecision(
        "workspace",
        req({ details: { path: join(dataDir, "x.txt") } }),
        cwd,
        [],
        dataDir,
      ),
    ).toMatchObject({ response: "reject", message: expect.stringContaining("Kith's own data") });
  });

  it("takes a path that does not exist yet as a folder, or a file whose folder is asked about", () => {
    const base = temp("kith-gate-new-");
    const ask = (value: string) => {
      const [path] = requestPaths({ patterns: [value] });
      return folderOf(path!, resolve(path!));
    };
    expect(ask(join(base, "out", "new.txt"))).toEqual(join(base, "out"));
    expect(ask(join(base, "out"))).toEqual(join(base, "out"));
    expect(ask(`${join(base, "x.d")}/*`)).toEqual(join(base, "x.d"));
    expect(ask(`${join(base, "y.d")}/`)).toEqual(join(base, "y.d"));
  });

  it("creates an allowed folder that does not exist yet, never a refused one", () => {
    const base = temp("kith-gate-new-");
    const folder = join(base, "out", "deep");
    expect(run([folder], "task").result.allowed).toBe(true);
    expect(existsSync(folder)).toBe(true);
    const refusedFolder = join(dataDir, "never-made");
    expect(run([refusedFolder], "always").result.allowed).toBe(false);
    expect(existsSync(refusedFolder)).toBe(false);
  });

  it("turns a folder it can't create into a clear refusal and records nothing", () => {
    const base = temp("kith-gate-ro-");
    const parent = join(base, "locked");
    mkdirSync(parent);
    chmodSync(parent, 0o500);
    try {
      const ok = temp("kith-gate-ok-");
      const folder = join(parent, "new");
      for (const response of ["task", "always"]) {
        const { result, grants, rules } = run([ok, folder], response);
        expect(result.allowed).toBe(false);
        expect(result.reply.message).toMatch(
          new RegExp(
            `^Kith couldn't create ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: .*EACCES`,
          ),
        );
        expect(grants).toEqual([]);
        expect(rules).toEqual([]);
      }
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  function run(folders: string[], response: string) {
    const grants: string[] = [];
    const rules: PermissionRule[] = [];
    const result = folderAnswer(
      folders,
      { response: response as "task" },
      {
        dataDir,
        grantForTask: (folder) => grants.push(folder),
        saveRule: (rule) => rules.push(rule),
      },
    );
    return { result, grants, rules };
  }

  it("maps the four answers; an allow tells the agent the step restarts", () => {
    const a = temp("kith-gate-a-");
    const b = temp("kith-gate-b-");
    const restart = {
      response: "reject",
      message: `Allowed. Kith restarts this step so ${a}, ${b} becomes writable.`,
    };
    expect(run([a, b], "task")).toEqual({
      result: { allowed: true, folders: [a, b], reply: restart },
      grants: [a, b],
      rules: [],
    });
    const always = run([a, b], "always");
    expect(always.result.allowed).toBe(true);
    expect(always.rules).toEqual([
      { kind: "folder", value: a, action: "allow" },
      { kind: "folder", value: b, action: "allow" },
    ]);
    expect(run([a], "deny")).toEqual({
      result: {
        allowed: false,
        reply: { response: "reject", message: `The user denied ${a} this time.` },
      },
      grants: [],
      rules: [],
    });
    const never = run([a], "always_deny");
    expect(never.result.allowed).toBe(false);
    expect(never.rules).toEqual([{ kind: "folder", value: a, action: "deny" }]);
  });

  it("refuses the whole request with the reason when any folder is protected", () => {
    const a = temp("kith-gate-a-");
    for (const response of ["task", "always"]) {
      const { result, grants, rules } = run([a, join(homedir(), ".ssh")], response);
      expect(result.allowed).toBe(false);
      expect(result.reply.response).toBe("reject");
      expect(result.reply.message).toContain(".ssh");
      expect(grants).toEqual([]);
      expect(rules).toEqual([]);
    }
  });
});

describe("levelDecision", () => {
  const task = mkdtempSync(join(tmpdir(), "kith-level-"));
  afterAll(() => rmSync(task, { recursive: true, force: true }));
  const levels = ["ask", "workspace", "full"] as const;
  const at = (operation: string, details: Record<string, unknown>) =>
    levels.map((level) => levelDecision(level, { operation, details }, { cwd: task }).verdict);
  const wnv =
    'cd "$PWD" && rm -f out/*.pdf out/.ids.txt; ls -A out | wc -l; curl -sL "https://x.org" > /dev/null';

  it("answers commands by level alone, never by reading them", () => {
    expect(at("command", { command: "python -m pytest -q", sandboxed: true })).toEqual([
      "ask",
      "allow",
      "allow",
    ]);
    // At Ask the provider decides what is read-only: a command that reaches Kith asks.
    expect(at("command", { command: "ls src", sandboxed: true })).toEqual([
      "ask",
      "allow",
      "allow",
    ]);
    expect(at("command", { command: wnv, sandboxed: true })[1]).toBe("allow");
    expect(at("command", { command: "python -m pytest -q" })[1]).toBe("ask");
  });
  it("answers a tool it does not know (an MCP tool) by level: ask, allow inside the sandbox, allow", () => {
    expect(at("mcp__db__query", { sandboxed: true })).toEqual(["ask", "allow", "allow"]);
    expect(at("mcp__db__query", {})).toEqual(["ask", "ask", "allow"]);
    expect(at("WebFetch", { sandboxed: true })).toEqual(["ask", "ask", "allow"]);
  });
  it("refuses a critical delete at every level, a protected-file write below Full", () => {
    expect(at("command", { command: "rm -rf ~", sandboxed: true })).toEqual([
      "deny",
      "deny",
      "deny",
    ]);
    expect(at("edit", { path: join(task, ".mcp.json") })).toEqual(["deny", "deny", "allow"]);
  });
  it("allows edits in the task at Auto-approve; outside only at Full", () => {
    expect(at("edit", { path: join(task, "src/a.py") })).toEqual(["ask", "allow", "allow"]);
    expect(at("edit", { path: "/srv/x" })).toEqual(["ask", "ask", "allow"]);
  });
  it("lets reads in the task run, but secret files ask below Full", () => {
    expect(at("read", { path: join(task, "src/a.py") })).toEqual(["allow", "allow", "allow"]);
    expect(at("read", { path: join(task, ".env") })).toEqual(["ask", "ask", "allow"]);
    expect(at("read", { path: join(task, ".env.example") })).toEqual(["allow", "allow", "allow"]);
  });
  it("asks about anything else below Full", () => {
    expect(at("network", { host: "x.org" })).toEqual(["ask", "ask", "allow"]);
  });
});

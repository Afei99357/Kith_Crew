import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  criticalDelete,
  protectedPaths,
  protectedWrite,
  refusedAction,
} from "../apps/server/src/orchestration/protected-files";

const cwd = mkdtempSync(join(tmpdir(), "kith-never-"));
const home = homedir();
const ctx = { cwd };

describe("protected files", () => {
  it("refuses writes that make Git or an agent run code, and the agents' settings", () => {
    for (const path of [
      ".git/hooks/pre-commit",
      ".git/config",
      ".git/modules/sub/config",
      ".git/info/attributes",
      ".git",
      ".gitattributes",
      ".mcp.json",
      ".claude/settings.json",
      ".envrc",
      "opencode.json",
      "opencode.jsonc",
      ".opencode/agent.md",
      ".codex/x",
      ".pi/x",
      // Whatever their case.
      ".MCP.json",
      ".Claude/settings.json",
      ".GitAttributes",
    ])
      expect(protectedWrite(path, ctx), path).not.toBeNull();
    for (const path of [
      `${home}/.codex/config.toml`,
      `${home}/.claude.json`,
      `${home}/.config/opencode/opencode.json`,
      `${home}/.local/share/opencode/x`,
      `${home}/.pi/s.json`,
    ])
      expect(protectedWrite(path, ctx), path).toBe(
        "The agents' own settings are never changed by an agent.",
      );
    for (const path of ["src/app.py", "docs/config", ".github/workflows/ci.yml", "CLAUDE.md"])
      expect(protectedWrite(path, ctx), path).toBeNull();
  });

  it("follows a symlink to a protected file", () => {
    mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
    symlinkSync(join(cwd, ".git", "hooks"), join(cwd, "link"));
    expect(protectedWrite("link/x", ctx)).not.toBeNull();
  });

  it("refuses obvious deletes of critical folders", () => {
    for (const text of [
      "rm -rf /",
      "rm -rf /*",
      "rm -rf ~",
      "rm -fr ~/",
      "rm -r $HOME",
      'rm -rf "${HOME}"',
      "sudo rm -rf /usr",
      "rm --recursive --force /etc",
      "cd /tmp && rm -rf /",
      "rm -rf / --no-preserve-root",
      `rm -rf ${home}`,
      `rm -rf ${dirname(home)}`,
      "find / -delete",
      "find ~ -name x -delete",
    ])
      expect(criticalDelete(text, ctx), text).toBe("Removing a critical folder is never allowed.");
  });

  it("follows relative cd: two levels up from a task two levels below home is home", () => {
    const task = { cwd: join(home, "projects", "app") };
    expect(criticalDelete("cd .. && cd .. && rm -rf .", task)).toBe(
      "Removing a critical folder is never allowed.",
    );
    expect(criticalDelete("cd -P .. && cd ../.. && rm -rf .", task)).toBe(
      "Removing a critical folder is never allowed.",
    );
    expect(criticalDelete("cd .. && rm -rf app", task)).toBeNull();
  });

  it("never refuses an in-task delete (the WNV false deny)", () => {
    for (const text of [
      'cd "$PWD" && rm -f out/*.pdf out/.ids.txt; ls -A out | wc -l; curl -sL "https://x.org" > /dev/null',
      "rm -f dir/*.pdf 2>/dev/null; echo done > /dev/null",
      "rm -rf build node_modules",
      "rm -rf ./dev",
      "rm -rf usr/local",
      "echo x > /dev/null",
      "ls /etc",
      "find . -name '*.tmp' -delete",
      'for f in out/*.pdf; do rm -- "$f"; done',
    ])
      expect(criticalDelete(text, ctx), text).toBeNull();
  });

  it("sees through shells and wrappers", () => {
    for (const text of [
      "bash -lc 'rm -rf /'",
      "sh -c 'rm -rf /'",
      'bash -c "rm -rf ~"',
      "(rm -rf /)",
      "{ rm -rf /; }",
      "echo $(rm -rf /)",
      "sudo -u root rm -rf /usr",
      "timeout -s KILL 5 rm -rf /etc",
      "nice -n 5 rm -rf /",
      "xargs rm -rf /",
      "env FOO=1 nohup rm -rf /",
      "cd && rm -rf .",
      "cd ~ && rm -rf .",
      'cd "$HOME" && rm -rf .',
      "exec rm -rf /",
      "eval rm -rf /",
      "setsid rm -rf /",
      "env -S 'rm -rf /'",
      "busybox rm -rf /",
      "ionice -c 3 rm -rf /",
      "chrt 5 rm -rf /",
    ])
      expect(criticalDelete(text, ctx), text).toBe("Removing a critical folder is never allowed.");
    for (const argv of [
      ["bash", "-lc", "rm -rf /"],
      ["/bin/sh", "-c", "cd /tmp && rm -rf ~"],
      ["zsh", "-ic", "find / -delete"],
    ])
      expect(
        refusedAction("ask", { operation: "command", details: { commandArgv: argv } }, ctx),
      ).toBe("Removing a critical folder is never allowed.");
    expect(criticalDelete("bash -c 'rm -rf build'", ctx)).toBeNull();
  });

  it("refuses config files under .git and paths in nested change lists", () => {
    expect(protectedWrite(".git/config.worktree", ctx)).not.toBeNull();
    expect(
      refusedAction(
        "ask",
        { operation: "file_change", details: { changes: [{ path: ".mcp.json", kind: "add" }] } },
        ctx,
      ),
    ).not.toBeNull();
    expect(
      refusedAction(
        "ask",
        { operation: "edit", details: { edits: [{ file_path: ".envrc" }] } },
        ctx,
      ),
    ).not.toBeNull();
  });

  it("refusedAction refuses protected-file writes below Full and critical deletes at every level", () => {
    const write = (level: "ask" | "workspace" | "full", file: string) =>
      refusedAction(
        level,
        { operation: "edit", details: { input: { file_path: join(cwd, file) } } },
        ctx,
      );
    const remove = (level: "ask" | "workspace" | "full", argv: string[]) =>
      refusedAction(level, { operation: "command", details: { commandArgv: argv } }, ctx);
    for (const level of ["ask", "workspace"] as const) {
      expect(write(level, ".mcp.json")).not.toBeNull();
      expect(write(level, ".claude/settings.json")).not.toBeNull();
    }
    for (const file of [".mcp.json", ".envrc", ".claude/settings.json", ".git/config"])
      expect(write("full", file), file).toBeNull();
    for (const level of ["ask", "workspace", "full"] as const) {
      expect(remove(level, ["rm", "-rf", "/"])).toBe(
        "Removing a critical folder is never allowed.",
      );
      expect(remove(level, ["rm", "-rf", home])).toBe(
        "Removing a critical folder is never allowed.",
      );
    }
    expect(
      refusedAction("ask", { operation: "read", details: { path: ".git/config" } }, ctx),
    ).toBeNull();
  });

  it("lists the protected files present in a worktree", () => {
    const tree = mkdtempSync(join(tmpdir(), "kith-never-tree-"));
    writeFileSync(join(tree, ".mcp.json"), "{}");
    mkdirSync(join(tree, ".claude"));
    writeFileSync(join(tree, ".envrc"), "");
    expect(protectedPaths(tree).found.sort()).toEqual(
      [".claude", ".envrc", ".mcp.json"].map((n) => join(tree, n)),
    );
  });

  it("lists protected files whatever their case", () => {
    const tree = mkdtempSync(join(tmpdir(), "kith-never-case-"));
    writeFileSync(join(tree, ".MCP.json"), "");
    writeFileSync(join(tree, ".GitAttributes"), "");
    mkdirSync(join(tree, ".Claude"));
    expect(protectedPaths(tree).found.sort()).toEqual(
      [".Claude", ".GitAttributes", ".MCP.json"].map((n) => join(tree, n)),
    );
    rmSync(tree, { recursive: true, force: true });
  });

  it("lists nested protected files, skips .git and node_modules, follows no links", () => {
    const tree = mkdtempSync(join(tmpdir(), "kith-never-tree-"));
    const outside = mkdtempSync(join(tmpdir(), "kith-never-out-"));
    for (const dir of ["sub", "pkg/.claude/x", "node_modules/m", ".git/x"])
      mkdirSync(join(tree, dir), { recursive: true });
    writeFileSync(join(tree, "sub", ".envrc"), "");
    writeFileSync(join(tree, "sub", ".gitattributes"), "");
    writeFileSync(join(tree, "node_modules", "m", ".envrc"), "");
    writeFileSync(join(tree, ".git", "x", ".mcp.json"), "");
    writeFileSync(join(outside, ".envrc"), "");
    symlinkSync(outside, join(tree, "link"));
    expect(protectedPaths(tree).found.sort()).toEqual(
      ["pkg/.claude", "sub/.envrc", "sub/.gitattributes"].map((n) => join(tree, n)),
    );
  });

  it("lists protected files in virtual environments and build output, like the secret scan", () => {
    const tree = mkdtempSync(join(tmpdir(), "kith-never-venv-"));
    for (const dir of [".venv", "venv", "target", "__pycache__"]) {
      mkdirSync(join(tree, dir));
      writeFileSync(join(tree, dir, ".envrc"), "");
    }
    mkdirSync(join(tree, "target", ".claude"));
    expect(protectedPaths(tree).found.sort()).toEqual(
      [".venv/.envrc", "__pycache__/.envrc", "target/.claude", "target/.envrc", "venv/.envrc"].map(
        (n) => join(tree, n),
      ),
    );
    rmSync(tree, { recursive: true, force: true });
  });

  it("sees protected files however big or deep the folder; says when one couldn't be read", () => {
    const tree = mkdtempSync(join(tmpdir(), "kith-never-big-"));
    mkdirSync(join(tree, "target", "a"), { recursive: true });
    for (let i = 0; i < 25000; i++) writeFileSync(join(tree, "target", "a", `f${i}`), "");
    const deep = join(tree, ".venv", ...Array.from({ length: 14 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, ".envrc"), "");
    writeFileSync(join(tree, ".envrc"), "");
    const scan = protectedPaths(tree);
    expect(scan.found.sort()).toEqual([join(deep, ".envrc"), join(tree, ".envrc")].sort());
    expect(scan.complete).toBe(true);
    mkdirSync(join(tree, "locked"));
    chmodSync(join(tree, "locked"), 0o000);
    expect(protectedPaths(tree).complete).toBe(false);
    chmodSync(join(tree, "locked"), 0o755);
    rmSync(tree, { recursive: true, force: true });
  });
});

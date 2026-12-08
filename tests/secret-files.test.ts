/** Secret files inside the task: which files they are, where they are, and what the level does. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionRule } from "@kith/contracts";
import { afterAll, describe, expect, it } from "vitest";
import {
  autoDecision,
  fileGrants,
  folderAnswer,
  levelDecision,
  liveReadGrants,
  normalizeRule,
  sandboxFolders,
} from "../apps/server/src/orchestration/permission-gate.js";
import {
  commandSecretFiles,
  hiddenSecret,
  isSecretFile,
  SCAN_INCOMPLETE,
  secretScan,
} from "../apps/server/src/orchestration/task-paths.js";
import { hiddenSecretFiles } from "../apps/server/src/sandbox/sandbox-manager.js";

const task = mkdtempSync(join(tmpdir(), "kith-secrets-"));
afterAll(() => rmSync(task, { recursive: true, force: true }));

describe("isSecretFile", () => {
  it("knows environment files, keys and tool credentials by name", () => {
    for (const name of [
      ".env",
      ".env.local",
      ".envrc",
      "key.pem",
      "deploy.tfvars",
      "id_ed25519",
      "service-account-prod.json",
      ".npmrc",
      "secrets.yaml",
      "credentials",
    ])
      expect(isSecretFile(name), name).toBe(true);
    for (const name of [".ENV", "Key.PEM", "ID_RSA", ".Env.Local"])
      expect(isSecretFile(name), name).toBe(true);
    expect(isSecretFile(".ENV.EXAMPLE")).toBe(false);
  });
  it("leaves example files and look-alikes alone", () => {
    for (const name of [".env.example", ".env.sample", "x.pem.template", "env.ts", "keys.md"])
      expect(isSecretFile(name), name).toBe(false);
    expect(isSecretFile("src/credentials.ts")).toBe(false);
  });
});

describe("secretScan", () => {
  it("finds nested secret files, not vendored ones or followed links, minus files allowed by name", () => {
    for (const dir of ["a", "config", "node_modules/x", ".git"])
      mkdirSync(join(task, dir), { recursive: true });
    for (const file of [
      "a/.env",
      "config/.env.production",
      "key.pem",
      ".env.example",
      "node_modules/x/.env",
      ".git/.env",
    ])
      writeFileSync(join(task, file), "x");
    const outside = mkdtempSync(join(tmpdir(), "kith-secrets-out-"));
    writeFileSync(join(outside, ".env"), "x");
    symlinkSync(outside, join(task, "linked"));
    try {
      expect(secretScan([task]).found.sort()).toEqual(
        ["a/.env", "config/.env.production", "key.pem"].map((file) => join(task, file)).sort(),
      );
      expect(secretScan([task], [join(task, "key.pem")]).found.sort()).toEqual(
        ["a/.env", "config/.env.production"].map((file) => join(task, file)).sort(),
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("the level and secret files", () => {
  const at = (operation: string, details: Record<string, unknown>, readable: string[] = []) =>
    (["ask", "workspace", "full"] as const).map(
      (level) => levelDecision(level, { operation, details }, { cwd: task, readable }).verdict,
    );
  it("a read or a command naming one asks below Full; Full runs", () => {
    expect(at("read", { path: ".env" })).toEqual(["ask", "ask", "allow"]);
    expect(at("command", { command: "cat .env", sandboxed: true })).toEqual([
      "ask",
      "ask",
      "allow",
    ]);
    expect(
      at("command", { command: "docker run --env-file=config/.env.production x", sandboxed: true }),
    ).toEqual(["ask", "ask", "allow"]);
    expect(at("command", { command: "npm test", sandboxed: true })).toEqual([
      "ask",
      "allow",
      "allow",
    ]);
    expect(at("command", { command: "cat .env.example", sandboxed: true })).toEqual([
      "ask",
      "allow",
      "allow",
    ]);
  });
  it("only allowing the file by name opens it; allowing its folder does not", () => {
    const env = join(task, ".env");
    expect(at("read", { path: ".env" }, [env])).toEqual(["allow", "allow", "allow"]);
    expect(at("command", { command: "cat .env", sandboxed: true }, [env])).toEqual([
      "ask",
      "allow",
      "allow",
    ]);
    expect(hiddenSecret(env, [task])).toBe(true);
    expect(hiddenSecret(env, [env])).toBe(false);
  });
  it("names the secret files a command's words point at", () => {
    expect(commandSecretFiles("cat .env src/a.ts ./config/key.pem", task)).toEqual([
      join(task, ".env"),
      join(task, "config/key.pem"),
    ]);
  });
});

describe("Always for this project on a secret file", () => {
  it("saves the file's path inside the project, which opens it in every later task's folder", () => {
    const taskA = mkdtempSync(join(tmpdir(), "kith-secrets-a-"));
    const taskB = mkdtempSync(join(tmpdir(), "kith-secrets-b-"));
    try {
      for (const dir of [taskA, taskB]) {
        mkdirSync(join(dir, "config"));
        writeFileSync(join(dir, "config/.env.production"), "x");
      }
      const saved: PermissionRule[] = [];
      const answer = folderAnswer(
        [join(taskA, "config/.env.production")],
        { response: "always" },
        {
          dataDir: join(taskA, ".."),
          taskFolder: taskA,
          grantForTask: () => {},
          saveRule: (rule) => saved.push(normalizeRule(rule, "/nonexistent-data")),
        },
        "read",
      );
      expect(answer.allowed).toBe(true);
      expect(saved).toEqual([
        { kind: "file", value: "config/.env.production", action: "allow", access: "read" },
      ]);
      // Task B: no question, and its sandbox lets it read the file.
      const secret = join(taskB, "config/.env.production");
      expect(
        autoDecision(
          "workspace",
          {
            kind: "permission",
            operation: "command",
            resource: null,
            details: { command: "cat config/.env.production", sandboxed: true },
            allowedResponses: ["once", "reject"],
          },
          taskB,
          saved,
        ),
      ).toEqual({ response: "once" });
      const { readablePaths } = sandboxFolders(saved, [], "/nonexistent-data", [], taskB);
      expect(readablePaths).toEqual([secret]);
      expect(hiddenSecretFiles({ worktree: taskB, readablePaths }).found).toEqual([]);
      expect(hiddenSecretFiles({ worktree: taskB }).found).toEqual([secret]);
    } finally {
      for (const dir of [taskA, taskB]) rmSync(dir, { recursive: true, force: true });
    }
  });
  it("accepts only a secret file's path inside the project", () => {
    expect(() =>
      normalizeRule({ kind: "file", value: "/abs/.env", action: "allow" }, "/d"),
    ).toThrow();
    expect(() =>
      normalizeRule({ kind: "file", value: "../.env", action: "allow" }, "/d"),
    ).toThrow();
    expect(() =>
      normalizeRule({ kind: "file", value: "src/a.ts", action: "allow" }, "/d"),
    ).toThrow();
  });
});

describe("review fixes", () => {
  it("git forms that name a secret file count: HEAD:.env, @:.env", () => {
    expect(commandSecretFiles("git show HEAD:.env", task)).toEqual([join(task, ".env")]);
    expect(commandSecretFiles("git cat-file -p @:config/key.pem", task)).toEqual([
      join(task, "config/key.pem"),
    ]);
    expect(commandSecretFiles("git archive HEAD .env", task)).toEqual([join(task, ".env")]);
  });

  it("scans virtual environments and build output, not .git or node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "kith-secrets-skip-"));
    try {
      for (const dir of [".venv", "venv", "target", "__pycache__", ".git", "node_modules"]) {
        mkdirSync(join(root, dir));
        writeFileSync(join(root, dir, ".env"), "x");
      }
      expect(secretScan([root]).found.sort()).toEqual(
        [".venv", "__pycache__", "target", "venv"].map((dir) => join(root, dir, ".env")).sort(),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds secret files at any depth; says when a folder couldn't be read", () => {
    const root = mkdtempSync(join(tmpdir(), "kith-secrets-deep-"));
    try {
      const deep = join(root, ...Array.from({ length: 20 }, (_, i) => `d${i}`));
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, ".env"), "x");
      const scan = secretScan([root]);
      expect(scan.complete).toBe(true);
      expect(scan.found).toEqual([join(deep, ".env")]);
      mkdirSync(join(root, "locked"));
      chmodSync(join(root, "locked"), 0o000);
      expect(secretScan([root]).complete).toBe(false);
      expect(SCAN_INCOMPLETE).toMatch(/couldn't be read/);
      expect(secretScan([task]).complete).toBe(true);
    } finally {
      chmodSync(join(root, "locked"), 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a saved or task grant stops counting once the agent replaces the file with a link", () => {
    const work = mkdtempSync(join(tmpdir(), "kith-secrets-link-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "kith-secrets-aws-"));
    try {
      const env = join(work, ".env");
      writeFileSync(env, "x");
      writeFileSync(join(elsewhere, "credentials"), "aws");
      const rule: PermissionRule[] = [
        { kind: "file", value: ".env", action: "allow", access: "read" },
      ];
      expect(fileGrants(rule, work)).toEqual([env]);
      expect(liveReadGrants([env, elsewhere], work)).toEqual([env, elsewhere]);
      rmSync(env);
      symlinkSync(join(elsewhere, "credentials"), env);
      expect(fileGrants(rule, work)).toEqual([]);
      expect(liveReadGrants([env, elsewhere], work)).toEqual([elsewhere]);
      // Not readable in the sandbox, and a read asks again.
      const { readablePaths } = sandboxFolders(rule, [], "/nonexistent-data", [env], work);
      expect(readablePaths).not.toContain(env);
      expect(hiddenSecretFiles({ worktree: work, readablePaths }).found).toEqual([env]);
      expect(
        autoDecision(
          "workspace",
          {
            kind: "permission",
            operation: "read",
            resource: null,
            details: { path: env },
            allowedResponses: ["once", "reject"],
          },
          work,
          rule,
          undefined,
          [],
          [env],
        ),
      ).toBeNull();
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

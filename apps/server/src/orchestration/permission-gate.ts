import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import {
  HarnessError,
  type InteractionResponse,
  type PermissionLevel,
  type PermissionRule,
} from "@kith/contracts";
import { credentialLocation } from "../sandbox/provider-access.js";
import { wallReads } from "../sandbox/sandbox-manager.js";
import { isEscalation } from "./command-bridge.js";
import { inProtectedFolder, refusedAction } from "./protected-files.js";
import {
  COMMANDS,
  commandSecretFiles,
  commandText,
  EDITS,
  hiddenSecret,
  inSecretScan,
  inside,
  inTask,
  isSecretFile,
  type PathContext,
  PROVIDER_CONFIG_PATHS,
  patternPlaces,
  realPath,
  requestPaths,
  resolveFrom,
  SYSTEM_FOLDERS,
  safeFileGrant,
  secretScan,
  type WallReads,
  wallHides,
} from "./task-paths.js";

interface GateRequest {
  kind: string;
  operation: string;
  resource: string | null;
  details: Record<string, unknown>;
  allowedResponses: string[];
}

/** Operations that by definition reach outside the workspace (network: a sandboxed agent's site). */
const OUTSIDE_OPERATIONS = new Set(["external_directory", "permissions", "network"]);
const READS = new Set(["read", "search", "grep", "glob", "find", "ls"]);
const EDIT_OPERATIONS = new Set(["file_change", "edit"]);
/** A provider's own web tools: off below Full, so one that reaches Kith asks. */
const WEB = new Set(["WebFetch", "WebSearch", "webfetch", "websearch", "codesearch"]);
/**
 * The answers to a folder question. No "once": the running sandbox cannot open a folder, so an
 * allow answer restarts the step with the folder writable.
 */
export const FOLDER_RESPONSES = ["task", "always", "deny", "always_deny"];

/** Whether the request asks to run outside the sandbox or with more than it allows. */
function escalates(details: Record<string, unknown>): boolean {
  const input =
    details.input && typeof details.input === "object"
      ? (details.input as Record<string, unknown>)
      : {};
  return isEscalation(details) || isEscalation(input) || input.dangerouslyDisableSandbox === true;
}

/**
 * How a level answers one question from a provider, by its kind alone (Kith does not read
 * commands): a critical delete is refused at every level and a protected-file write below Full
 * (`refusedAction`); Full allows the rest. Below Full a read, and a request to reach a folder
 * outside the workspace (`external_directory`, a read: writes are asked and walled where they
 * happen), is decided by the wall (`sessionWall`): what it lets the session read runs, except secret
 * files not allowed by name; what it hides asks, but credential folders and your whole home are
 * refused (`readRefusal`). Auto-approve allows edits in the task, sandboxed commands and sandboxed
 * tools Kith does not know; everything else asks.
 */
export function levelDecision(
  level: PermissionLevel,
  request: { operation: string; details: Record<string, unknown> },
  context: PathContext,
): { verdict: "allow" | "ask" | "deny"; reason?: string } {
  const refused = refusedAction(level, request, context);
  if (refused) return { verdict: "deny", reason: refused };
  if (level === "full") return { verdict: "allow" };
  const { operation, details } = request;
  const external = operation === "external_directory";
  if (READS.has(operation) || external) {
    const patterns = ["pattern", "glob", "include"]
      .map((key) => details[key])
      .filter((value): value is string => typeof value === "string");
    const targets = [
      ...requestPaths(details),
      // The places a pattern names (each `{…}` choice spelled out).
      ...patterns.flatMap(patternPlaces),
    ].map((path) => resolveFrom(path, context.cwd, context));
    // No path: only a tool that searches the task's folder by default may go without one.
    if (!targets.length) return { verdict: details.searchesTask === true ? "allow" : "ask" };
    const wall = sessionWall(context);
    const home = context.home ?? homedir();
    for (const target of targets) {
      // Reaching your home or a folder holding it would open everything in it.
      const refused =
        external && inside(realPath(target), realPath(home))
          ? readRefusal(target, undefined, home)
          : wallHides(target, wall)
            ? readRefusal(target, undefined, home)
            : null;
      if (refused) return { verdict: "deny", reason: refused };
    }
    const secret = (target: string) =>
      context.hideSecretFiles !== false &&
      inSecretScan(target, context) &&
      hiddenSecret(target, context.readable);
    if (targets.some(secret)) return { verdict: "ask" };
    return { verdict: targets.some((target) => wallHides(target, wall)) ? "ask" : "allow" };
  }
  if (level !== "workspace") return { verdict: "ask" };
  // A command naming a secret file you have not allowed: the sandbox hides it, so ask.
  const command = commandText(details);
  if (
    context.hideSecretFiles !== false &&
    command !== null &&
    commandSecretFiles(command, context.cwd, context.home).some((file) =>
      hiddenSecret(file, context.readable),
    )
  )
    return { verdict: "ask" };
  if (EDITS.has(operation)) {
    const targets = requestPaths(details);
    const ok =
      targets.length > 0 &&
      targets.every((path) => inTask(resolveFrom(path, context.cwd, context), context));
    return { verdict: ok ? "allow" : "ask" };
  }
  if (COMMANDS.has(operation) && details.sandboxed === true) return { verdict: "allow" };
  // A tool Kith does not know (an MCP tool) runs inside the sandbox like a command.
  const known = [READS, EDITS, COMMANDS, OUTSIDE_OPERATIONS, WEB].some((set) => set.has(operation));
  if (!known && details.sandboxed === true) return { verdict: "allow" };
  return { verdict: "ask" };
}

/**
 * Decide a permission request without asking the user, or return null to ask. The level's
 * guarantees come from `levelDecision`; around it, `rules` are
 * the project's saved answers plus this task's folder grants (as folder allows). Deny wins: a
 * `refusedAction` deny rejects wherever the adapter can reject, and below Full so does a folder
 * deny rule.
 * - full: everything else is approved.
 * - below full: a folder request for a protected folder is rejected with the reason; one whose
 *   every path is inside an allowed folder is approved; escalations and requests outside the
 *   workspace ask; otherwise `levelDecision` decides (an Auto-approve edit inside an allowed
 *   folder is approved too).
 * Questions (non-permission interactions) always go to the user.
 */
export function autoDecision(
  level: PermissionLevel | undefined,
  request: GateRequest,
  cwd: string,
  rules: PermissionRule[] = [],
  dataDir?: string,
  /** Kith's private temp folders for the session: part of the task. */
  scratch: string[] = [],
  /** Folders allowed to be read for this task (besides the folder rules among `rules`). */
  readGrants: string[] = [],
  /** The session's wall (its sandbox's `reads()`); absent: the wall built from the task. */
  wall?: WallReads,
  hideSecretFiles?: boolean,
): InteractionResponse | null {
  if (!level || request.kind !== "permission") return null;
  const canReject = request.allowedResponses.includes("reject");
  // Folders you allowed (to write or to read) can be read without asking.
  const readable = [
    ...rules
      .filter((rule) => rule.kind === "folder" && rule.action === "allow")
      .map((rule) => rule.value),
    ...liveReadGrants(readGrants, cwd),
    ...fileGrants(rules, cwd),
  ];
  const writable = rules
    .filter((rule) => rule.kind === "folder" && rule.action === "allow" && rule.access !== "read")
    .map((rule) => rule.value)
    // A protected folder is never writable, whatever a rule says.
    .filter((folder) => dataDir === undefined || !protectedFolderReason(folder, dataDir));
  // An edit inside a folder you allowed counts as inside the task.
  const decision = levelDecision(level, request, {
    cwd,
    scratch: [...scratch, ...writable],
    readable,
    wall,
    hideSecretFiles,
  });
  if (decision.verdict === "deny")
    return canReject ? { response: "reject", message: decision.reason } : null;
  if (!request.allowedResponses.includes("once")) return null;
  if (level === "full") return { response: "once" };

  const targets = requestPaths(request.details, { withCwd: true }).map((entry) =>
    resolve(cwd, entry),
  );
  const folders = (action: PermissionRule["action"]) =>
    rules.filter((rule) => rule.kind === "folder" && rule.action === action).map((r) => r.value);

  const deniedFolder = folders("deny").find((folder) =>
    targets.some((target) => inside(folder, target)),
  );
  if (deniedFolder !== undefined)
    return canReject
      ? {
          response: "reject",
          message: `This project's permissions deny access to ${deniedFolder}.`,
        }
      : null;

  if (OUTSIDE_OPERATIONS.has(request.operation) && request.operation !== "external_directory")
    return null;
  if (escalates(request.details)) return null;

  // An edit outside the task into a folder Kith never opens for writing is refused at once: no
  // question the user could get wrong. Never approved, even where the adapter cannot reject.
  if (dataDir !== undefined) {
    const refused = (foldersOfRequest(request, cwd, scratch) ?? [])
      .map((folder) => protectedFolderReason(folder, dataDir))
      .find((reason) => reason !== null);
    if (refused) return canReject ? { response: "reject", message: refused } : null;
  }
  return decision.verdict === "allow" ? { response: "once" } : null;
}

/**
 * The wall a request is decided by: the session's (`context.wall`, from its sandbox), else the one
 * a sandbox would build for this task (`wallReads`); either way with the task, its temp folders and
 * the folders you allowed readable (a grant made since the sandbox started counts at once).
 */
export function sessionWall(context: PathContext): WallReads {
  const base =
    context.wall ??
    wallReads(
      { runtime: null, providerHome: { root: "" }, worktree: context.cwd, argv: [] },
      null,
      context.home,
    );
  return {
    denyRead: base.denyRead,
    allowRead: [
      ...base.allowRead,
      context.cwd,
      ...(context.scratch ?? []),
      ...(context.readable ?? []),
    ],
  };
}

/**
 * Why a folder must never be opened to an agent for reading, or null when it may: your keys,
 * credential stores and histories (`credentialLocation`), your home folder or one holding it,
 * another agent's sign-in, Kith's own data folder (with `dataDir`).
 */
export function readRefusal(
  folder: string,
  dataDir?: string,
  home: string = homedir(),
): string | null {
  const target = realPath(folder);
  const touches = (other: string) => {
    const real = realPath(other);
    return inside(real, target) || inside(target, real);
  };
  if (inside(target, realPath(home)))
    return `${folder} is your home folder or a folder holding it; reading it would expose your keys and credential folders. Ask for a specific folder instead.`;
  const credential = credentialLocation(target, home);
  if (credential)
    return inside(credential, target)
      ? `Kith never lets an agent read ${credential} (keys, credentials or histories). Ask the user for what you need instead.`
      : `${folder} holds ${credential} (keys, credentials or histories), which Kith never lets an agent read. Ask for a narrower folder instead.`;
  const login = PROVIDER_CONFIG_PATHS.map((entry) => join(home, entry)).find(touches);
  if (login)
    return `${folder} touches ${login}, an agent's own sign-in; Kith never opens it to another agent.`;
  if (dataDir !== undefined && touches(dataDir))
    return `${folder} touches Kith's own data folder (other tasks, its database); Kith never opens it to an agent.`;
  return null;
}

/** Under $HOME: shell start-up files, keys, autostart, user binaries and the user's own CLIs. */
const HOME_PROTECTED = [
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
  ".gnupg",
  ".config/autostart",
  ".config/systemd",
  ".local/share/systemd",
  ".local/bin",
  "bin",
  ...PROVIDER_CONFIG_PATHS,
];

/**
 * Your own temp folder, when it sits inside a system folder: on macOS it is
 * /var/folders/…/T (really /private/var/folders/…), which is yours, not the system's. Null when it
 * is not inside one (Linux's /tmp) or is a system folder itself (TMPDIR=/var): then nothing changes.
 */
export function userTempFolder(): string | null {
  const temp = realPath(tmpdir());
  const systemReal = SYSTEM_FOLDERS.map((folder) => realPath(folder));
  const insideSystem = systemReal.some((folder) => inside(folder, temp) && folder !== temp);
  const isOrHoldsSystem = systemReal.some((folder) => inside(temp, folder)) || temp === "/";
  return insideSystem && !isOrHoldsSystem ? temp : null;
}
/**
 * Why a folder must never be opened for writing by a rule, task grant or answer, or null when it
 * may (symlinks resolved). Refused: `.git` internals; a protected folder (`.claude`, `.codex`,
 * ...) or one inside it; $HOME and every folder above it (so `/`);
 * system folders; shell start-up files, keys, autostart, user binaries and the user's own CLI
 * folders; Kith's data folder. A folder equal to, inside or containing any of them is refused.
 */
export function protectedFolderReason(
  folder: string,
  dataDir: string,
  home: string = homedir(),
): string | null {
  const target = realPath(folder);
  const touches = (protectedPath: string) => {
    const real = realPath(protectedPath);
    return inside(real, target) || inside(target, real);
  };
  if (target.split("/").includes(".git"))
    return `${folder} is inside Git's internal folders (.git), which Kith keeps read-only.`;
  const never = inProtectedFolder(target);
  if (never) return `${folder} is protected. ${never}`;
  if (inside(target, realPath(home)))
    return `${folder} is your home folder or a folder containing it; Kith never opens it for writing.`;
  const userTemp = userTempFolder();
  const system = userTemp && inside(userTemp, target) ? undefined : SYSTEM_FOLDERS.find(touches);
  if (system)
    return `${folder} touches the system folder ${system}; Kith never opens it for writing.`;
  const personal = HOME_PROTECTED.map((entry) => join(home, entry)).find(touches);
  if (personal)
    return `${folder} touches ${personal} (start-up files, keys or your own agent settings); Kith never opens it for writing.`;
  if (touches(dataDir))
    return `${folder} touches Kith's own data folder; Kith never opens it for writing.`;
  return null;
}

/** srt site patterns that match every host (or every host under a top-level domain). */
function matchesEverything(site: string): boolean {
  if (site === "*") return true;
  if (site.startsWith("*.")) {
    const rest = site.slice(2);
    return !/[a-z0-9]/.test(rest) || !rest.includes(".") || rest.includes("*");
  }
  return site.includes("*");
}

/**
 * The secret files allowed for this task (paths in the task) as file rules, so they apply like the
 * project's saved ones in every folder of the task.
 */
export function taskFileRules(files: string[] = []): PermissionRule[] {
  return files.map((value) => ({ kind: "file", value, action: "allow", access: "read" }));
}

/** The secret files your saved file rules allow, in this task's folder. */
export function fileGrants(rules: PermissionRule[], folder: string): string[] {
  return rules
    .filter((rule) => rule.kind === "file" && rule.action === "allow")
    .map((rule) => resolve(folder, rule.value))
    .filter((file) => safeFileGrant(file, folder));
}

/**
 * The secret files the sandbox hides in the task's folder (paths in it): all but those your saved
 * file rules and this task's read grants allow.
 */
export function hiddenTaskSecrets(
  taskFolder: string,
  rules: PermissionRule[],
  readGrants: string[],
): string[] {
  const folder = resolve(taskFolder);
  return secretScan(
    [folder],
    [...fileGrants(rules, folder), ...liveReadGrants(readGrants, folder)],
  ).found.map((file) => relative(folder, file));
}

/**
 * A session's read grants as they stand now (folders allowed to be read, and secret files allowed
 * once for this session): such a file counts only while it is still a regular file inside the
 * session's folder (not a link the agent put in its place).
 */
export function liveReadGrants(grants: string[], folder: string): string[] {
  return grants.filter(
    (grant) =>
      !(isSecretFile(grant) && inside(folder, resolve(grant))) || safeFileGrant(grant, folder),
  );
}

/**
 * A rule as saved: values trimmed, folders absolute and normalized, sites lower-cased. Throws a
 * VALIDATION_ERROR for a relative folder, a folder allow into a protected path, a malformed site
 * or a site pattern that matches everything.
 */
export function normalizeRule(rule: PermissionRule, dataDir: string): PermissionRule {
  const value = rule.value.trim();
  const invalid = (message: string) => new HarnessError("VALIDATION_ERROR", message, false);
  if (!value) throw invalid("A permission rule needs a value.");
  if (rule.kind === "site") {
    const site = value.toLowerCase();
    if (/[\s/]/.test(site)) throw invalid("A site is a host name such as pypi.org or *.npmjs.org.");
    if (matchesEverything(site))
      throw invalid(
        "A site rule must name a site (such as pypi.org or *.npmjs.org), not every site.",
      );
    return { ...rule, value: site };
  }
  if (rule.kind === "file") {
    const file = normalize(value);
    if (isAbsolute(file) || file.split("/").includes(".."))
      throw invalid(
        "A file rule names a secret file by its path inside the project, such as .env.",
      );
    if (!isSecretFile(file)) throw invalid(`${file} is not a secret file; it needs no rule.`);
    return { kind: "file", value: file, action: "allow", access: "read" };
  }
  if (!isAbsolute(value)) throw invalid("A folder rule needs an absolute path.");
  const folder = resolve(value);
  if (rule.action === "allow") {
    const reason =
      rule.access === "read"
        ? readRefusal(folder, dataDir)
        : protectedFolderReason(folder, dataDir);
    if (reason) throw invalid(reason);
  }
  return { ...rule, value: folder };
}

/**
 * The folders a file edit outside the task asks to write (a file stands for its folder), asked as
 * one question; null for any other request (and for an edit that stays inside the task). A
 * request to reach a folder outside the workspace is a read (`levelDecision`).
 */
export function foldersOfRequest(
  request: GateRequest,
  cwd: string,
  scratch: string[] = [],
): string[] | null {
  if (request.kind !== "permission") return null;
  if (!EDIT_OPERATIONS.has(request.operation)) return null;
  const found = requestPaths(request.details, { withCwd: true }).flatMap((value) => {
    const target = resolve(cwd, value);
    // An edit outside the task asks for the folder of each file outside it.
    if (inside(cwd, target)) return [];
    try {
      return [statSync(target).isDirectory() ? target : dirname(target)];
    } catch {
      return [dirname(target)];
    }
  });
  // Kith's private temp folder for the session is part of the task: never a folder question.
  const outside = found.filter((folder) => !inTask(folder, { cwd, scratch }));
  return outside.length ? [...new Set(outside)] : null;
}

export type FolderAnswer =
  | { allowed: true; folders: string[]; reply: InteractionResponse }
  | { allowed: false; reply: InteractionResponse };

/**
 * Apply an answer to a folder question (or the stop panel's allow buttons). "task" remembers every folder for this task, "always"
 * saves a project allow rule for each, "always_deny" a deny rule for each. An allow answer is
 * refused as a whole when any folder is protected (the agent is told why). On an allow the agent
 * is told the step restarts with the folders writable; the caller restarts it.
 */
export function folderAnswer(
  folders: string[],
  reply: InteractionResponse,
  actions: {
    dataDir: string;
    /** The task's folder: a secret file in it is read by name, even inside Kith's data folder. */
    taskFolder?: string;
    /** `file`: a secret file in the task, by its path in the task (e.g. `.env`), so the grant
     * applies in every folder of the task. */
    grantForTask(folder: string, file?: string): void;
    saveRule(rule: PermissionRule): void;
  },
  /** A question to read the folders (not write them): "always" saves a read rule. */
  access: "read" | "write" = "write",
): FolderAnswer {
  const named = folders.join(", ");
  /** A secret file in the task's folder, asked to be read: allowed by name, not as a folder. */
  const taskFile = (folder: string) =>
    access === "read" &&
    actions.taskFolder !== undefined &&
    isSecretFile(folder) &&
    inside(realPath(actions.taskFolder), realPath(folder));
  // "once": the task's permission level now allows it (Kith answered, not you): the step
  // restarts with it writable, and nothing is granted beyond that level.
  if (reply.response === "once" || reply.response === "task" || reply.response === "always") {
    const refused = folders
      .filter((folder) => !taskFile(folder))
      .map((folder) =>
        access === "read"
          ? readRefusal(folder, actions.dataDir)
          : protectedFolderReason(folder, actions.dataDir),
      )
      .find((reason) => reason !== null);
    if (refused) return { allowed: false, reply: { response: "reject", message: refused } };
    // A folder that does not exist yet is created (after the check) so it can be mounted; all are
    // created before anything is recorded, so a failure records nothing.
    for (const folder of folders) {
      try {
        // A secret file is allowed by name: it exists.
        if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
          allowed: false,
          reply: { response: "reject", message: `Kith couldn't create ${folder}: ${reason}` },
        };
      }
    }
    for (const folder of folders) {
      const inTaskFile = taskFile(folder);
      const taskPath = inTaskFile
        ? relative(realPath(actions.taskFolder!), realPath(folder))
        : null;
      if (reply.response === "task") actions.grantForTask(folder, taskPath ?? undefined);
      else if (reply.response === "always" && inTaskFile)
        // A secret file in the task: the same file in every task of the project.
        actions.saveRule({
          kind: "file",
          value: taskPath!,
          action: "allow",
          access: "read",
        });
      else if (reply.response === "always")
        actions.saveRule({
          kind: "folder",
          value: folder,
          action: "allow",
          ...(access === "read" ? { access: "read" as const } : {}),
        });
    }
    return {
      allowed: true,
      folders,
      reply: {
        response: "reject",
        message: `Allowed. Kith restarts this step so ${named} becomes ${access === "read" ? "readable" : "writable"}.`,
      },
    };
  }
  if (reply.response === "always_deny") {
    for (const folder of folders)
      actions.saveRule({ kind: "folder", value: folder, action: "deny" });
    return {
      allowed: false,
      reply: { response: "reject", message: `The user denied ${named} for this project.` },
    };
  }
  // A question closed by its session ending keeps its own reason: the user did not deny it.
  const ended = reply.response !== "deny" && reply.message ? reply.message : null;
  return {
    allowed: false,
    reply: { response: "reject", message: ended ?? `The user denied ${named} this time.` },
  };
}

/**
 * The sandbox's extra writable folders and read-only paths from folder rules and task grants.
 * Deny wins (an allowed folder inside a denied one is dropped); protected folders are never
 * writable; only existing allowed folders are passed.
 */
export function sandboxFolders(
  rules: PermissionRule[],
  folderGrants: string[],
  dataDir: string,
  folderReadGrants: string[] = [],
  /** The task's folder, where saved secret-file rules apply. */
  worktree?: string,
): { writablePaths: string[]; readOnlyPaths: string[]; readablePaths: string[] } {
  const folders = (action: PermissionRule["action"], read = false) =>
    rules
      .filter(
        (rule) =>
          rule.kind === "folder" && rule.action === action && (rule.access === "read") === read,
      )
      .map((rule) => rule.value);
  const denied = folders("deny")
    .filter(isAbsolute)
    .map((value) => resolve(value));
  const allowed = [...folders("allow"), ...folderGrants]
    .filter(isAbsolute)
    .map((value) => resolve(value));
  return {
    writablePaths: [
      ...new Set(
        allowed.filter(
          (folder) =>
            existsSync(folder) &&
            !denied.some((deny) => inside(deny, folder)) &&
            !protectedFolderReason(folder, dataDir),
        ),
      ),
    ],
    readOnlyPaths: [...new Set(denied)],
    // Folders you allowed the agent to read (not write).
    readablePaths: [
      ...new Set(
        [
          ...folders("allow", true),
          ...(worktree ? liveReadGrants(folderReadGrants, worktree) : folderReadGrants),
          ...(worktree ? fileGrants(rules, worktree) : []),
        ]
          .filter(isAbsolute)
          .map((value) => resolve(value))
          .filter((folder) => !denied.some((deny) => inside(deny, folder))),
      ),
    ],
  };
}

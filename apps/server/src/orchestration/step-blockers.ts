/**
 * Whether a step that did not finish should stop and ask the user instead of being retried.
 * Decided from structure only: the kinds the agent reported, the sites and folders the user
 * denied during the attempt, and whether a retry changed any file. Never from the wording of
 * errors. The lead's own stops use the same blocker format (see leadStopAction).
 */
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { AccessSubject, BlockerAction, WorkerBlocker } from "@kith/contracts";
import { inProtectedFolder } from "./protected-files.js";
import { expandHome, isSecretFile } from "./task-paths.js";

export interface StepStop {
  message: string;
  action: BlockerAction;
}

/** The blocker format and what each kind means, for worker reports and the lead's stops. */
export const BLOCKER_FORMAT = `{"kind":"permission|missing_tool|credentials|service|input|resources|code","detail":"what is missing","install":{"command":"how to install it","needsAdmin":false},"access":[{"kind":"site|folder|file","value":"pypi.org, /absolute/folder, or .env"}]}`;
export const BLOCKER_KINDS_TEXT =
  'permission (the sandbox or the user refused something: put each site, folder or file you need in access; for a hidden task secret, a file with its exact path. A write outside the task folder that fails with "Read-only file system" or "Operation not permitted" is a refusal, never resources: name that folder in access), missing_tool (still missing after you tried the project\'s own setup: say what you tried and the error; install is optional advice for the user), credentials (a key or login is missing), service (a server or database it needs is not running), input (only the user can answer: a requirement or a choice), resources (the machine ran out: disk, memory or a quota), code (a problem in the code that another try could fix). Leave install and access out when they do not apply.';

/** "site pypi.org, folder /data" */
export const describeAccess = (access: AccessSubject[]): string =>
  access.map((entry) => `${entry.kind} ${entry.value}`).join(", ");

/** A folder for display, with the home folder shown as ~. */
export function displayFolder(folder: string, home: string = homedir()): string {
  if (folder === home) return "~";
  return folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
}

function uniqueAccess(access: AccessSubject[]): AccessSubject[] {
  const seen = new Set<string>();
  return access.filter((entry) => {
    const key = `${entry.kind}:${entry.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A folder Kith never opens to agents for writing: Git's internal folders and protected ones. */
const neverOpened = (folder: string): boolean =>
  folder.split("/").includes(".git") || inProtectedFolder(folder) !== null;

/**
 * The access a stop can really grant: each folder as an absolute path (a relative one is read
 * from the task's folder, ~ is your home), leaving out folders inside the task's folder, which
 * need no permission, and protected folders (.claude, .codex, ...), which are never opened; a
 * secret file by its path in the task's folder (others are left out).
 * Sites are kept as given.
 */
export function grantableAccess(
  access: AccessSubject[],
  taskFolder: string | null,
  home: string = homedir(),
): AccessSubject[] {
  const inside = (root: string, target: string) => {
    const rel = relative(root, target);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  return uniqueAccess(
    access.flatMap((entry) => {
      if (entry.kind === "file") {
        if (!taskFolder) return [];
        const file = relative(resolve(taskFolder), resolve(taskFolder, entry.value.trim()));
        return file && !file.startsWith("..") && !isAbsolute(file) && isSecretFile(file)
          ? [{ kind: "file" as const, value: file }]
          : [];
      }
      if (entry.kind !== "folder") return [entry];
      const value = entry.value.trim();
      const expanded = expandHome(value, home);
      // A relative folder with no task folder to read it from names no place at all.
      if (!isAbsolute(expanded) && !taskFolder) return [];
      const folder = resolve(taskFolder ?? "/", expanded);
      if (taskFolder && inside(resolve(taskFolder), folder)) return [];
      // Never opened for writing (Git's internal folders, protected folders): not offered.
      if (neverOpened(folder)) return [];
      return [{ kind: "folder" as const, value: folder }];
    }),
  );
}

/** The stop panel's action for a reported blocker (not "code"), from a worker or the lead. */
function blockerAction(
  blocker: WorkerBlocker & { kind: BlockerAction["kind"] },
  stepId: string | null,
  workerId: string | null,
  taskFolder: string | null,
  hidden: string[],
): BlockerAction {
  // A permission with nothing grantable (a folder inside the task, a protected file, nothing
  // named) is a question for the user, without allow buttons that could not grant anything.
  const access =
    blocker.kind === "permission"
      ? grantableAccess(blocker.access ?? [], taskFolder).filter(
          ({ kind, value }) => kind !== "file" || hidden.includes(value),
        )
      : [];
  const kind = blocker.kind === "permission" && !access.length ? "input" : blocker.kind;
  const action: BlockerAction = { kind, stepId, workerId };
  if (blocker.kind === "missing_tool" && blocker.install) action.install = blocker.install;
  if (access.length) action.access = access;
  return action;
}

/** The lead's own stop, based on the reported blocker and its explicit access targets. */
export function leadStopAction(
  blocker: WorkerBlocker | undefined,
  taskFolder: string | null,
  hidden: string[] = [],
): BlockerAction | null {
  if (!blocker || blocker.kind === "code") return null;
  return blockerAction({ ...blocker, kind: blocker.kind }, null, null, taskFolder, hidden);
}

/**
 * Kith's answer to an agent whose step was refused only places Kith never opens (Git's internal
 * folders, protected folders), when nothing the user can allow was refused and the user denied
 * nothing: no approval could help, so the step goes back to the agent with the reason instead of
 * stopping for the user. Null when the refusal is the user's to decide.
 */
export function neverOpenedNote(
  blockers: WorkerBlocker[],
  denied: AccessSubject[],
  taskFolder: string | null,
  toolDenied: boolean,
): string | null {
  const blocker = blockers.find((entry) => entry.kind !== "code");
  if (blocker?.kind !== "permission" || toolDenied) return null;
  if (grantableAccess(denied, taskFolder).length) return null;
  const access = blocker.access ?? [];
  const folders = access.map((entry) =>
    entry.kind === "folder" ? resolve(taskFolder ?? "/", expandHome(entry.value.trim())) : null,
  );
  if (!folders.length || !folders.every((folder) => folder !== null && neverOpened(folder)))
    return null;
  const names = [...new Set(folders.map((folder) => displayFolder(folder!)))].join(", ");
  return `Kith note: ${names} is never opened to agents (Git's internal folders and protected folders stay read-only, and no approval opens them). Do the step another way that does not write there.`;
}

/**
 * The stop for an attempt that did not finish, or null when another try may help (a `code`
 * problem, or a refusal only of places Kith never opens: see `neverOpenedNote`). A recorded
 * sandbox denial can explain an unfinished step without a structured stop.
 */
export function stepStop(
  stepId: string,
  workerId: string | null,
  blockers: WorkerBlocker[],
  denied: AccessSubject[],
  taskFolder: string | null = null,
  /** The secret files the sandbox hides in the task (paths in it). */
  hidden: string[] = [],
  toolDenied = false,
  /** How the user knows the step ("step 2"); its plan id when not given. */
  stepLabel = `step "${stepId}"`,
  /**
   * A refusal only of places Kith never opens goes back to the agent (null); false: it stops,
   * for a step that was sent back and ended the same way again.
   */
  sendBack = true,
): StepStop | null {
  const step = stepLabel;
  const Step = step.charAt(0).toUpperCase() + step.slice(1);
  const blocker = blockers.find((entry) => entry.kind !== "code");
  // With no reported cause, use the sandbox denial recorded on the unfinished attempt.
  if (!blocker && denied.length) {
    const access = uniqueAccess(denied);
    return {
      message: `Needs your help: ${step} was denied access to ${describeAccess(access)}. Allow it for this task or always for this project, or continue without it.`,
      action: { kind: "permission", stepId, workerId, access },
    };
  }
  if (!blocker || blocker.kind === "code") return null;
  if (sendBack && neverOpenedNote(blockers, denied, taskFolder, toolDenied)) return null;
  // The agent's words without their closing period, and as a sentence of their own.
  const clause = blocker.detail
    .trim()
    .slice(0, 1000)
    .replace(/[.\s]+$/, "");
  const sentence = /[.!?]$/.test(clause) ? clause : `${clause}.`;
  const action = blockerAction(
    { ...blocker, kind: blocker.kind },
    stepId,
    workerId,
    taskFolder,
    hidden,
  );
  // With no grantable target, report what the attempt actually observed.
  if (blocker.kind === "permission" && action.kind === "input") {
    // Places Kith never opens to agents (Git's internal folders, protected folders): say so,
    // instead of suggesting an approval that cannot be given.
    const never = (blocker.access ?? [])
      .filter((entry) => entry.kind === "folder")
      .map((entry) => displayFolder(entry.value.trim()));
    return {
      message: never.length
        ? `${Step} stopped: it needs to write ${never.join(", ")}, which Kith never opens to agents (Git's internal folders and protected folders stay read-only). The agent reported: ${sentence} Send the lead a message with another way to do it, or continue without it.`
        : toolDenied || denied.length
          ? `A permission request for ${step} was denied. The agent reported: ${sentence} Resume when you want the agent to try again.`
          : `${Step} stopped on a permission problem but named nothing Kith can allow. The agent reported: ${sentence} Send the lead a message, or resume to let the agent try again.`,
      action,
    };
  }
  switch (action.kind) {
    case "permission":
      if (action.access?.every(({ kind }) => kind === "file"))
        return {
          message: `Needs your help: ${step} needs to read ${describeAccess(action.access)}, which the sandbox hides. ${sentence}`,
          action,
        };
      return {
        message: action.access?.every((entry) => entry.kind === "folder")
          ? `Needs your help: The sandbox blocked writing to ${action.access.map((entry) => displayFolder(entry.value)).join(", ")} (${step}): ${clause}. Allow it for this task or always for this project, or send a message, then resume.`
          : `Needs your help: ${step} needs access to ${describeAccess(action.access ?? [])}: ${clause}. Allow it, or send a message, then resume.`,
        action,
      };
    case "missing_tool":
      return {
        message: `Needs your help: ${step} is blocked by a missing tool (${clause}). ${blocker.install?.needsAdmin ? "The suggested install needs admin rights. " : ""}After the tool is available, choose Check again.`,
        action,
      };
    case "credentials":
      return {
        message: `Needs your help: ${step} needs credentials it doesn't have: ${clause}. Provide them, then resume.`,
        action,
      };
    case "service":
      return {
        message: `Needs your help: ${step} needs a service that isn't available: ${clause}. Start it, then resume.`,
        action,
      };
    case "input":
      return {
        message: `Needs your help: ${step} is waiting for input it can't get: ${clause}. Answer in Chat, then resume.`,
        action,
      };
    case "resources":
      return {
        message: `Needs your help: ${step} ran out of resources: ${clause}. Free them up, then resume.`,
        action,
      };
    default:
      return null;
  }
}

/** A retry that changed no file and ended the same way as the try before it. */
export function noProgressStop(
  stepId: string,
  workerId: string | null,
  outcome: string,
  stepLabel = `step "${stepId}"`,
): StepStop {
  return {
    message: `Needs your help: ${stepLabel} made no new progress: it ended the same way again (${outcome}) with the same result, so Kith stopped instead of retrying. Send a message, then resume.`,
    action: { kind: "no_progress", stepId, workerId },
  };
}

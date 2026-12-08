/**
 * One agent session's limits: the single source of what Kith enforces on the session and of
 * everything the agent is told about its limits. A session is a planning turn (the lead reads
 * and decides), a writing session (implementation or worker) or a helper (answers one question).
 * Two things set its limits, independently: the wall follows the task's level now, the same for
 * every kind of session (below Full Kith's sandbox, at Full none), and the role follows the job
 * (planning turns and helpers only read, at every level). The note is rendered from the same
 * values, so what the agent is told is what is enforced.
 */

import { isAbsolute, relative } from "node:path";
import type { AgentAccess } from "@kith/contracts";
import { type PermissionLevel, permissionLabel } from "@kith/contracts";
import { mandatoryDenyNames } from "../sandbox/placeholders.js";
import { protectedFileNames, refusedAction } from "./protected-files.js";
import { SCAN_INCOMPLETE } from "./task-paths.js";

export type SessionKind = "planning" | "writing" | "helper";

export interface SessionLimits {
  kind: SessionKind;
  /** The task's level now. */
  taskLevel: PermissionLevel;
  /** The role: the session only reads and decides. Its provider gets no edit tools where it
   * can be told so, and Kith refuses its edits, whatever the level. */
  readOnly: boolean;
  /** The wall: Kith's sandbox runs the session (below Full, for every kind of session). */
  sandbox: boolean;
  /** Writes to the protected files are refused (below Full). */
  protectedFiles: boolean;
  /** A write outside the task asks the user for that folder (a writing session below Full). */
  foldersAsk: boolean;
}

export function sessionLimits(taskLevel: PermissionLevel, kind: SessionKind): SessionLimits {
  const readOnly = kind !== "writing";
  return {
    kind,
    taskLevel,
    readOnly,
    sandbox: taskLevel !== "full",
    protectedFiles: taskLevel !== "full",
    foldersAsk: !readOnly && taskLevel !== "full",
  };
}

/** The refusal of an edit by a read-only session. */
export const READ_ONLY_REFUSAL: Record<Exclude<SessionKind, "writing">, string> = {
  planning:
    "This turn can only read and decide. Use native file-reading tools or read-only commands (ls, cat, rg, sed -n, find, …) inside the task folder. Only the exact Kith command-channel invocation may receive other command approval.",
  helper: "Helper agents can only read: you cannot change files. Answer the question instead.",
};

/**
 * Kith's answer to a read-only session's (planning turn, helper) edit or command, the one gate for
 * both: an edit is refused; a command runs only inside a read-only sandbox (Kith's, below Full),
 * unless Kith refuses it at the task's level now (a critical delete); any other command is refused
 * (at Full their only shell is for Kith's command channel, approved before this gate). Null for
 * any other request, which the session's own flow answers.
 */
export function readOnlyGate(
  limits: SessionLimits,
  request: { operation: string; details: Record<string, unknown> },
  cwd: string,
): { response: "once" } | { response: "reject"; message: string } | null {
  if (!limits.readOnly || limits.kind === "writing") return null;
  if (!["bash", "command", "file_change"].includes(request.operation)) return null;
  const refused = refusedAction(limits.taskLevel, request, { cwd });
  if (!refused && request.operation !== "file_change" && request.details.sandboxed === true)
    return { response: "once" };
  return { response: "reject", message: refused ?? READ_ONLY_REFUSAL[limits.kind] };
}

/** At most this many hidden secret files are named in the agent's note. */
const HIDDEN_FILES_NAMED = 20;

/**
 * Everything the agent is told about its limits, rendered from `limits` and the session's
 * sandbox (`hidden`: the secret files it hides, absent without a sandbox):
 * - read-only sessions: that they only read (and decide);
 * - in Kith's sandbox: the task folder is visible except for secret files, which are hidden
 *   (named), and paths outside it may be hidden, with how to get one: a writing session reads it
 *   with a plain command naming it, so Kith can ask; a planning turn asks the user with
 *   request_human; a helper says it needs it;
 * - below Full: the protected files, which no agent of the task can create or change;
 * - a writing session below Full: a write outside the task asks the user for that folder.
 * At Full a writing session is told nothing: no sandbox, no protected files, no questions.
 */
export function limitsNote(
  limits: SessionLimits,
  taskFolder: string,
  hidden?: { found: string[]; complete: boolean },
  hideSecretFiles = true,
  /** What else the agent may use (agent access design); absent: the project's defaults. */
  machine?: { projectFolder: string; access?: AgentAccess; writableFolders?: string[] },
): string {
  const parts: string[] = [];
  if (limits.kind === "planning")
    parts.push(
      `This turn is read-only: you can only read and decide.${machine ? ` ${workAbilities(machine.projectFolder, taskFolder, machine.access)}` : ""}`,
    );
  if (limits.kind === "helper")
    parts.push("You can only read: you cannot and must not change any files.");
  // Produced files (phase 3): output outside Git's tracking is part of the result.
  if (limits.kind === "writing")
    parts.push(
      "Files you create in folders Git ignores (for example output/, a trained model, generated data) are kept: Kith shows them to the user in the review and places the ones they keep into the project. Don't force them into Git or move them to tracked folders for that.",
    );
  if (limits.kind === "writing" && limits.taskLevel === "ask")
    parts.push(
      "For the work in your assigned step, call your normal edit or command tool. Kith asks the user through the tool if the action requires approval. Wait for the tool result and follow it. Do not stop to ask for approval in Chat or in your report before calling the tool.",
    );
  if (limits.sandbox && hidden) {
    const shown = hidden.found.slice(0, HIDDEN_FILES_NAMED).map((file) => {
      const rel = relative(taskFolder, file);
      return rel.startsWith("..") || isAbsolute(rel) ? file : rel;
    });
    const more = hidden.found.length - shown.length;
    const files = shown.length
      ? ` Hidden now: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}; reading one gives "Permission denied" or "No such file" until the user allows it.`
      : "";
    const how = {
      planning:
        "if a step needs a hidden file or folder, plan it anyway: the agent doing it reads it with a plain command, so Kith asks the user then.",
      writing:
        "If you need a hidden file or folder, read it with a plain shell command naming it (for example `cat .env` or `cat /home/…/file`), not your file-reading tool, so Kith can ask the user, or report a permission blocker with the exact access target (file for a task secret, or folder for a hidden folder). A hidden path can look missing.",
      helper:
        "If the answer needs a hidden file or folder, say so in your answer, naming its path; don't conclude that it doesn't exist.",
    }[limits.kind];
    parts.push(
      `The task folder is ${taskFolder}. The sandbox makes this folder available, including new paths in it.${hideSecretFiles ? " It hides secret files (.env, keys, credentials) until the user allows them." : ""} Tool approvals still follow the task's permission level.${hideSecretFiles ? files : ""}${hideSecretFiles && !hidden.complete ? ` ${SCAN_INCOMPLETE}` : ""}`,
      machine && !machine.access?.projectOnlyReads
        ? machineNote(machine.projectFolder, taskFolder, machine.access, limits.kind === "writing")
        : hideSecretFiles
          ? `Paths outside it may be hidden too (they can look missing)${limits.kind === "planning" ? "; " : ". "}${how}`
          : "Paths outside the task folder may still be hidden. Request access to folders through the usual permission flow.",
    );
    // Reads kept to the project: the rest of what the agent may use still applies.
    if (machine?.access?.projectOnlyReads)
      parts.push(
        `${projectNote(machine.projectFolder, taskFolder).trim()} ${otherAccess(machine.access, limits.kind === "writing")}`.trim(),
      );
  } else if (limits.readOnly && !limits.sandbox)
    parts.push("Changing files is forbidden even if a tool allows it.");
  if (limits.protectedFiles) {
    const names = [
      ...new Set([
        ...protectedFileNames(),
        ".git/hooks",
        ".git/config",
        ...mandatoryDenyNames().filter((name) => name !== ".git"),
      ]),
    ];
    // The full list: a shell write to one fails with a bare permission error and no Kith message.
    parts.push(
      `These files are protected: no agent can create or change them, and writing one fails with a permission error: ${names.join(", ")}. Don't ask for folder access for them: say in your report that the file is protected and the user has to create or change it.`,
    );
  }
  if (limits.foldersAsk) {
    parts.push(
      "Writing outside the task folder needs the user's permission for that folder. An edit with your file-editing tool asks the user; a command's write there fails with \"Read-only file system\" or a permission error. Either way, if it is refused or fails, do not work around it (no other location): stop with a permission blocker naming the folder.",
    );
    const writable = machine?.writableFolders ?? [];
    if (writable.length)
      parts.push(
        `The user allowed writing in these folders outside the task: ${writable.join(", ")}. Write there with any tool, shell commands included.`,
      );
  }
  return parts.length ? `\n${parts.map((part) => `- ${part}`).join("\n")}\n` : "";
}

/** The note that the task's level changed since the session's conversation last ran; its limits
 * now are in `limitsNote`. */
export function levelChangeNote(previous: PermissionLevel, limits: SessionLimits): string {
  return previous === limits.taskLevel
    ? ""
    : `Kith note: the user changed this task's permissions from "${permissionLabel[previous]}" to "${permissionLabel[limits.taskLevel]}". It applies from now on.\n\n`;
}

/**
 * What a sandboxed agent may use on this machine (agent access design), so it looks for what it
 * needs instead of assuming it is missing.
 */
export function machineNote(
  projectFolder: string,
  taskFolder: string,
  access?: AgentAccess,
  writes = true,
): string {
  return `You can read the rest of this computer, the user's home folder included, except credential stores; look for data, models, environments and tools where they are.${projectNote(projectFolder, taskFolder)} ${otherAccess(access, writes)}`;
}

/** Where the files Git doesn't track are, when the task works in its own copy. */
function projectNote(projectFolder: string, taskFolder: string): string {
  return projectFolder !== taskFolder
    ? ` The user's own project folder is ${projectFolder}. Files Git doesn't track (data, models, its environment such as .venv) are there, not in your task folder. Use them there, in place, instead of recreating them in your task folder. Changing them changes the user's project, so it needs the user's permission.`
    : "";
}

/** Devices, local services, the internet and (for sessions that write) writes outside. */
function otherAccess(access?: AgentAccess, writes = true): string {
  return `${access?.noDevices ? "Devices are not available to this project's agents." : "Devices (GPUs, USB, audio, cameras) are available; disks and input devices are not."} ${access?.noLocalServices ? "Local services ask the user first." : "Local services (localhost, the local network) are reachable."} The first internet connection asks the user once for the whole task.${writes ? " Writing outside the task folder asks the user." : ""}`;
}

/**
 * What the agents doing the work (workers, and the lead's own implementation turns) can use, told
 * to the lead's planning turns from the same settings that enforce it, so it plans the request
 * instead of guessing what is possible.
 */
export function workAbilities(
  projectFolder: string,
  taskFolder: string,
  access?: AgentAccess,
): string {
  return `The agents doing the steps (workers, and your own implementation turns) edit files in their copy of the task, read the rest of this computer except credential stores${projectFolder !== taskFolder ? `, and use the project's own data, models and environment (.venv) in place at ${projectFolder}` : ""}. ${access?.noDevices ? "Devices are turned off for this project's agents." : "They can use the machine's devices, GPUs included."} They reach the internet after the user allows it once, and ask the user before writing outside the task. A long command (training, a big build or download) runs as a Kith job: it keeps running for hours after their turn ends and after Kith restarts, and Kith wakes them with its result. Files they make in folders Git ignores (a trained model, output/) come with their result and are shown to the user in the review.`;
}

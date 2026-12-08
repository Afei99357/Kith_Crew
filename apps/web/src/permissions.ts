import type { AccessSubject, BlockerAction, BlockerAnswer, PermissionLevel } from "@kith/contracts";
import { loosens, siteLabel } from "@kith/contracts";

/** Where a task works: a separate Git worktree, or directly in the project folder. */
export const workspaceLabel: Record<"isolated" | "project", string> = {
  isolated: "Worktree",
  project: "Directly in my project folder",
};

export const permissionHint: Record<PermissionLevel, string> = {
  ask: "Agents ask you before running commands or editing files.",
  workspace:
    "Kith approves commands and edits inside the task's workspace. Anything outside it still asks you.",
  full: "Agents can run any command and change files anywhere on this machine without asking; only deleting your system or home folder is refused.",
};

/** Where a running task works, for the words of a permission change. */
export interface TaskPlace {
  kind: "isolated" | "project";
  /** The folder it works in (the project folder for an in-place task). */
  path: string | null;
}

/** The menu footer and Settings line: when a change of permissions takes effect. */
export const LIVE_PERMISSION_NOTE =
  "Applies to the agents' next action. A running agent restarts briefly to pick it up; work so far is kept.";

/** What the task works in, in words: its worktree, or the project folder for an in-place task. */
const placeWord = (place: TaskPlace): string =>
  place.kind === "project" ? "project folder" : "worktree";

/** The line under a level's name in the permissions menu. */
export function permissionMenuHint(level: PermissionLevel, place: TaskPlace): string {
  if (level === "ask") return "Asks before running commands or editing files";
  if (level === "workspace")
    return `Edits and runs commands in its ${placeWord(place)} without asking`;
  return "No sandbox, no questions";
}

export interface PermissionConfirmation {
  /** Light for Auto-approve; strong (a warning and a red button) for Full access. */
  strength: "light" | "strong";
  title: string;
  /** The light confirmation's explanation. */
  text: string | null;
  /** The strong confirmation's warning lines. */
  warning: string[];
  /** Which turns keep the old level. */
  running: string;
  confirmLabel: string;
}

/**
 * What to ask before a running task's permissions change from `from` to `to`; null when no
 * question is needed (tightening towards Ask applies at once).
 */
export function permissionConfirmation(
  from: PermissionLevel,
  to: PermissionLevel,
  place: TaskPlace,
): PermissionConfirmation | null {
  if (!loosens(from, to)) return null;
  if (to === "full")
    return {
      strength: "strong",
      title: "Give this task Full access?",
      text: null,
      warning: [
        "Full access: no sandbox, no protected files, no questions. Kith only refuses deleting your whole system or home folder.",
        "From the agents' next action they can run any command, change any file your user can reach (agent settings and Git's own files included) and open any website, and Kith commits what they did.",
        ...(place.kind === "project"
          ? [
              `This task works directly in ${place.path ?? "your project folder"}, so your real files can change.`,
            ]
          : []),
      ],
      running: `${LIVE_PERMISSION_NOTE} You can lower this again at any time. Kith's own commits and merges for this task skip your git hooks unless every agent session of the task ran at Full access.`,
      confirmLabel: "Give Full access",
    };
  const where = placeWord(place);
  return {
    strength: "light",
    title: `Auto-approve in its ${where}?`,
    text: `From the agents' next action, they edit files and run commands inside this task's ${where} without asking you. New websites and folders outside the ${where} still ask.`,
    warning: [],
    running: LIVE_PERMISSION_NOTE,
    confirmLabel: "Change permissions",
  };
}

export const FULL_NOTE = "Internet: open, no sandbox";
export const ROOM_NOTE =
  "Runs in Kith's sandbox: writes only in the task folder, asks before new websites or folders.";

/** The line shown next to the permission level: what the chosen level means for the sandbox. */
export const permissionNote = (level: PermissionLevel): string =>
  level === "full" ? FULL_NOTE : ROOM_NOTE;

/** The same line for a running task, naming the folder it may write in. */
export function sandboxNote(level: PermissionLevel, place: TaskPlace): string {
  if (level === "full") return FULL_NOTE;
  const folder =
    place.kind === "project"
      ? `your project folder${place.path ? ` (${place.path})` : ""}`
      : "the task's worktree (its own copy of the project)";
  return `Runs in Kith's sandbox: writes only in ${folder}, asks before new websites or folders.`;
}

export interface SandboxQuestionInfo {
  kind: "site" | "folder";
  /** The sites or folders the question is about. */
  subjects: string[];
  /** Words before the subject, e.g. "The agent wants to reach". */
  lead: string;
  /** Words after the subject, e.g. "during the project's checks". */
  tail: string | null;
}

interface InteractionLike {
  kind: string;
  allowedResponses: string[];
  operation: string;
  resource: string | null;
  details: Record<string, unknown>;
}

/**
 * The plain wording for a sandbox site or folder question; null for any other request. The server
 * marks these questions itself (details.sandboxQuestion), so nothing here guesses from the
 * request's shape.
 */
export function sandboxQuestion(interaction: InteractionLike): SandboxQuestionInfo | null {
  if (interaction.kind !== "permission") return null;
  const marker = interaction.details.sandboxQuestion;
  if (marker === "site") {
    const host =
      typeof interaction.details.host === "string"
        ? interaction.details.host
        : interaction.resource;
    if (!host) return null;
    const checks = interaction.details.source === "checks";
    const port = typeof interaction.details.port === "number" ? interaction.details.port : null;
    // The internet is one decision per task; the site that asked is shown for context.
    if (interaction.details.internet === true)
      return {
        kind: "site",
        subjects: [siteLabel(host, port)],
        lead: `Allow this task to use the internet? ${checks ? "A check command" : "The agent"} wants to reach`,
        tail: null,
      };
    return {
      kind: "site",
      subjects: [siteLabel(host, port)],
      lead: "The agent wants to reach",
      tail: checks ? "during the project's checks" : null,
    };
  }
  if (marker === "folder") {
    const grant = interaction.details.grantFolders;
    const folders = Array.isArray(grant)
      ? grant.filter((value): value is string => typeof value === "string")
      : [];
    if (folders.length === 0 && interaction.resource) folders.push(interaction.resource);
    if (folders.length === 0) return null;
    const secretFiles = interaction.details.secretFiles;
    const fileCount = Array.isArray(secretFiles)
      ? folders.filter((subject) => secretFiles.includes(subject)).length
      : 0;
    let readSubject = folders.length === 1 ? "folder" : "folders";
    if (fileCount === folders.length) {
      readSubject = fileCount === 1 ? "secret file" : "secret files";
    } else if (fileCount > 0) {
      readSubject = "files and folders";
    }
    return {
      kind: "folder",
      subjects: folders,
      lead:
        interaction.details.access === "read"
          ? `The agent wants to read the ${readSubject}`
          : `The agent wants to write to the ${folders.length === 1 ? "folder" : "folders"}`,
      tail: null,
    };
  }
  return null;
}

export interface ResponseChoice {
  response: "once" | "task" | "always" | "deny" | "always_deny";
  label: string;
}

const RESPONSE_CHOICES: ResponseChoice[] = [
  { response: "once", label: "Allow once" },
  { response: "task", label: "For this task" },
  { response: "always", label: "Always for this project" },
  { response: "deny", label: "Deny" },
  { response: "always_deny", label: "Always deny" },
];

const INTERNET_LABELS: Partial<Record<ResponseChoice["response"], string>> = {
  task: "Allow all sites for this task",
  always: "Always allow this site",
};

/** A page's question: its answers last for the page, or always (its project, or Kith-wide). */
const PAGE_LABELS: Partial<Record<ResponseChoice["response"], string>> = {
  task: "Allow for this page",
  always: "Allow always",
  deny: "Deny",
  always_deny: "Deny always",
};

/**
 * The answers to offer, in the fixed order, limited to what the server allows. An internet
 * question ends with the answer that covers the whole task (every site), named as such: the
 * main button, last as in a dialog.
 */
export const responseChoices = (
  allowed: string[],
  internet = false,
  page = false,
): ResponseChoice[] => {
  const choices = RESPONSE_CHOICES.filter(
    // An internet question offers no single-connection allow: a download opens many.
    (choice) => allowed.includes(choice.response) && !(internet && choice.response === "once"),
  );
  if (page)
    return choices.map((choice) => ({
      ...choice,
      label: PAGE_LABELS[choice.response] ?? choice.label,
    }));
  if (!internet) return choices;
  const ordered = [
    ...choices.filter((choice) => choice.response !== "task"),
    ...choices.filter((choice) => choice.response === "task"),
  ];
  return ordered.map((choice) => ({
    ...choice,
    label: INTERNET_LABELS[choice.response] ?? choice.label,
  }));
};

export interface ProviderChoice {
  response: "once" | "always" | "reject";
  label: string;
  tone: "primary" | "plain" | "danger";
}

const PROVIDER_CHOICES: ProviderChoice[] = [
  { response: "once", label: "Allow once", tone: "primary" },
  { response: "always", label: "Allow for this task", tone: "plain" },
  { response: "reject", label: "Deny", tone: "danger" },
];

/** The answers to an agent's own permission request, limited to what the server allows. */
export const providerChoices = (allowed: string[]): ProviderChoice[] =>
  PROVIDER_CHOICES.filter((choice) => allowed.includes(choice.response));

/** "pypi.org, the folder /data and the secret file .env" */
export const accessLabel = (access: AccessSubject[]): string =>
  access
    .map((entry) =>
      entry.kind === "folder"
        ? `the folder ${entry.value}`
        : entry.kind === "file"
          ? `the secret file ${entry.value}`
          : entry.value,
    )
    .join(" and ");

export interface BlockerButton {
  answer: BlockerAnswer;
  label: string;
  primary: boolean;
}

/**
 * The stop panel's buttons for a stop (a step's or the lead's own), from its structured action:
 * a permission stop offers to allow exactly what was denied, a missing tool with a command Kith
 * may run offers to run it, protected files the task changed offer Approve (keep them) or Discard
 * (revert them). Stops without such an action resume with guidance only.
 */
export function blockerButtons(action: BlockerAction): BlockerButton[] {
  // Secret files in the task: the hidden-file question's answers.
  if (
    action.kind === "permission" &&
    action.access?.length &&
    action.access.every((e) => e.kind === "file")
  )
    return [
      { answer: "allow_once", label: "Allow once", primary: true },
      { answer: "allow_task", label: "For this task", primary: false },
      { answer: "allow_always", label: "Always for this project", primary: false },
      { answer: "continue_without", label: "Continue without it", primary: false },
      ...(action.permissionCommand
        ? [{ answer: "check_again", label: "Check again", primary: false } as const]
        : []),
    ];
  if (action.kind === "permission" && action.access?.length)
    return [
      { answer: "allow_task", label: "Allow for this task", primary: true },
      { answer: "allow_always", label: "Always for this project", primary: false },
      { answer: "continue_without", label: "Continue without it", primary: false },
      ...(action.permissionCommand
        ? [{ answer: "check_again", label: "Check again", primary: false } as const]
        : []),
    ];
  if (action.kind === "missing_tool" || action.permissionCommand)
    return [{ answer: "check_again", label: "Check again", primary: true }];
  if (action.kind === "protected_files_changed")
    return [
      { answer: "approve_protected_files", label: "Approve", primary: true },
      { answer: "discard_protected_files", label: "Discard", primary: false },
    ];
  if (action.kind === "workspace_changed")
    return [
      { answer: "untrack_files", label: "Stop tracking", primary: true },
      { answer: "restore_files", label: "Undo changes", primary: false },
      { answer: "check_again", label: "Resume", primary: false },
    ];
  return [];
}

import type { AccessSubject, Interaction, PermissionRecordEntry } from "@kith/contracts";
import { toolCommand } from "./activity.js";
import { describeAccess } from "./step-blockers.js";

/** A stop's access answer, kept on the task so its record can show it later. */
export interface AccessAnswer {
  at: string;
  access: AccessSubject[];
  answer: string;
}

const STOP_ANSWERS: Record<string, string> = {
  allow_once: "Allowed once",
  allow_task: "Allowed for this task",
  allow_always: "Always allowed for this project",
  continue_without: "Continued without it",
  deny: "Denied",
  always_deny: "Always denied for this project",
};

/** A job's site question answered in "Needs you", as the stop answers name them. */
export const JOB_ASK_ANSWERS: Record<string, string> = {
  once: "allow_once",
  task: "allow_task",
  always: "allow_always",
  deny: "deny",
  always_deny: "always_deny",
};

/** How an answer to a question reads afterwards. "always" means the project for the sandbox's
 * own questions (sites, folders) and this task for an agent's command. */
function answerLabel(response: string, sandboxQuestion: boolean): string {
  switch (response) {
    case "once":
      return "Allowed once";
    case "task":
      return "Allowed for this task";
    case "always":
      return sandboxQuestion ? "Always allowed for this project" : "Allowed for this task";
    case "always_deny":
      return "Always denied for this project";
    case "deny":
    case "reject":
    case "decline":
      return "Denied";
    default:
      return response;
  }
}

/** What an answered question was about, for a compact row: its kind and its subject. */
function subjectOf(item: Interaction): Pick<PermissionRecordEntry, "topic" | "subject"> {
  const details = item.details;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  if (details.sandboxQuestion === "site") {
    const host = typeof details.host === "string" ? details.host : (item.resource ?? "");
    return { topic: details.internet === true ? "internet" : "site", subject: host };
  }
  if (details.sandboxQuestion === "folder") {
    const folders = strings(details.grantFolders);
    const secret = strings(details.secretFiles);
    return {
      topic: folders.length && folders.every((entry) => secret.includes(entry)) ? "file" : "folder",
      subject: (folders.length ? folders : [item.resource ?? ""]).join(", "),
    };
  }
  const command = toolCommand(details);
  if (command) return { topic: "command", subject: command };
  return { topic: "other", subject: item.displaySummary };
}

/**
 * What the user allowed or denied in a task, oldest first: their answers to questions and to
 * stops, the waiting questions a change of permission level answered, and the questions Kith
 * answered from an earlier "for this task" answer. Answers a level gave by itself as the agent
 * asked are left out (they are the level, not a choice).
 */
export function permissionRecord(
  interactions: Interaction[],
  stops: AccessAnswer[] = [],
  /** Answers given through the "needs you" list, by item id: their exact button label. */
  viaList: Array<Record<string, unknown>> = [],
): PermissionRecordEntry[] {
  const labels = new Map(
    viaList.flatMap((entry) =>
      typeof entry.itemId === "string" && typeof entry.answer === "string"
        ? [[entry.itemId, entry.answer] as const]
        : [],
    ),
  );
  const asked = interactions.flatMap((item): PermissionRecordEntry[] => {
    if (item.kind !== "permission" || item.status !== "resolved" || !item.reply) return [];
    const response = item.reply.response;
    const automatic = item.reply.automatic;
    // A waiting question your change of permission level answered counts as yours.
    const byChange =
      item.reply.permissionChange !== undefined && item.reply.permissionChange !== null;
    if (
      typeof response !== "string" ||
      (automatic !== undefined && automatic !== "task" && !byChange)
    )
      return [];
    return [
      {
        at: item.resolvedAt ?? item.createdAt,
        what: item.displaySummary,
        answer: byChange
          ? "Allowed by your permission change"
          : (labels.get(item.id) ??
            answerLabel(response, typeof item.details.sandboxQuestion === "string")),
        by: byChange ? "change" : automatic === "task" ? "remembered" : "you",
        ...subjectOf(item),
      },
    ];
  });
  const answered = stops.flatMap((stop): PermissionRecordEntry[] => {
    const label = STOP_ANSWERS[stop.answer];
    return label
      ? [
          {
            at: stop.at,
            what: `Access to ${describeAccess(stop.access)}`,
            answer: label,
            by: "you",
            topic: stop.access.every((entry) => entry.kind === "site")
              ? "internet"
              : stop.access.every((entry) => entry.kind === "file")
                ? "file"
                : "folder",
            subject: stop.access.map((entry) => entry.value).join(", "),
          },
        ]
      : [];
  });
  return [...asked, ...answered].sort((a, b) => a.at.localeCompare(b.at));
}

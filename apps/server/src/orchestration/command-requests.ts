/*
 * The requests a session sends through Kith's command channel beside its answer, in one list.
 * The handler's recognition, the prompt's list of requests, the native tool's description and
 * the "not understood" error are all built from this list, so a request cannot be recognised
 * without the prompt spelling it, or the other way round.
 *
 * Every request is `{"kind":"<name>", …its fields}`. A turn's answer is not a request: a lead's
 * decision has `action`, a report has `outcome`, and neither has `kind`. The forms Kith took
 * before (`{"job":{…}}`, `{"page_instructions":{}}`, `{"action":"ask_helpers"}` …) are still
 * read, since a session started before the change has them in its conversation; prompts and
 * errors show only the `kind` form.
 */

import { READ_ATTACHMENT_FORMAT } from "../services/session-attachments.js";

/** A request's name: its `kind`. */
export type RequestName =
  | "read_attachment"
  | "ask_helpers"
  | "helper_answers"
  | "job"
  | "job_status"
  | "job_stop"
  | "page_instructions"
  | "preview_page"
  | "submit_page";

/** What decides which requests a session may send. */
export interface RequestContext {
  /** The session does a step (a worker, or the lead implementing): not a decision turn. */
  doesStep: boolean;
  /** It owns jobs (a session doing a step that Kith can wake). */
  jobs: boolean;
  /** The task has attachments this session can read. */
  attachments: boolean;
  /** Helper agents are on. */
  helpers: boolean;
  /** Earlier helper answers exist (readable with helpers off). */
  helperAnswers: boolean;
  /** Kith pages are available. */
  pages: boolean;
}

interface RequestSpec {
  name: RequestName;
  /** The exact JSON shown in prompts and errors; the handler accepts it as it is. */
  example: string;
  /** What it does, in a few words, after the example. */
  purpose: string;
  /** Whether a session may send it. */
  available: (context: RequestContext) => boolean;
  /** Whether its prompt and errors list it (default: when it may send it). */
  listed?: (context: RequestContext) => boolean;
}

export const REQUESTS: readonly RequestSpec[] = [
  {
    name: "read_attachment",
    example: READ_ATTACHMENT_FORMAT,
    purpose: "read a page of an attached file, as text or an image",
    available: (context) => context.attachments,
  },
  {
    name: "ask_helpers",
    example: '{"kind":"ask_helpers","questions":[{"question":"<question>"}]}',
    purpose: "ask helper agents questions; they run while you work",
    available: (context) => context.helpers,
  },
  {
    name: "helper_answers",
    example: '{"kind":"helper_answers","ids":["<question id>"]}',
    purpose: "collect helper answers (omit ids for all of yours)",
    available: (context) => context.helpers || context.helperAnswers,
  },
  {
    name: "job",
    example: '{"kind":"job","command":"<shell command>","name":"<short name>"}',
    purpose: "run a long command as a Kith job, then end your turn",
    available: (context) => context.jobs,
  },
  {
    name: "job_status",
    example: '{"kind":"job_status","id":"<job id>"}',
    purpose: "a job's state and the end of its output",
    available: (context) => context.jobs,
  },
  {
    name: "job_stop",
    example: '{"kind":"job_stop","id":"<job id>"}',
    purpose: "stop a stuck job",
    available: (context) => context.jobs,
  },
  {
    name: "page_instructions",
    example: '{"kind":"page_instructions"}',
    purpose: "how to make a Kith page; ask before you write one",
    // A lead's own page has no step; the page rules are for the agent doing a step.
    available: (context) => context.pages,
    listed: (context) => context.pages && context.doesStep,
  },
  {
    name: "preview_page",
    example: '{"kind":"preview_page","name":"<name>"}',
    purpose: "render a page draft and see what would be refused",
    // A lead's own page has no step; the page rules are for the agent doing a step.
    available: (context) => context.pages,
    listed: (context) => context.pages && context.doesStep,
  },
  {
    name: "submit_page",
    example: '{"kind":"submit_page","name":"<name>","whatChanged":"<one line>"}',
    purpose: "save a page draft as a new page version",
    // A lead's own page has no step; the page rules are for the agent doing a step.
    available: (context) => context.pages,
    listed: (context) => context.pages && context.doesStep,
  },
];

const BY_NAME = new Map(REQUESTS.map((request) => [request.name, request]));

/** The request with this name. */
export function request(name: RequestName): RequestSpec {
  return BY_NAME.get(name)!;
}

/** The requests this session may send, in the registry's order. */
export function availableRequests(context: RequestContext): RequestName[] {
  return REQUESTS.filter((spec) => spec.available(context)).map((spec) => spec.name);
}

/** The requests this session's prompt, tool and errors list, in the registry's order. */
export function listedRequests(context: RequestContext): RequestName[] {
  return REQUESTS.filter((spec) => (spec.listed ?? spec.available)(context)).map(
    (spec) => spec.name,
  );
}

/** What one object sent through the channel is. */
export type Classified =
  | { type: "request"; name: RequestName; command: Record<string, unknown> & { kind: RequestName } }
  | { type: "answer" }
  /** Neither; `nearMiss` names the request it spelled another way (`{"type":"…"}`). */
  | { type: "not_understood"; nearMiss: RequestName | null };

const isRequestName = (value: unknown): value is RequestName =>
  typeof value === "string" && BY_NAME.has(value as RequestName);

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The request in a form Kith took before `kind`, as a `kind` request; null when none. */
function earlierForm(
  value: Record<string, unknown>,
): (Record<string, unknown> & { kind: RequestName }) | null {
  if (plain(value.job)) return { ...value.job, kind: "job" };
  if (typeof value.job_status === "string") return { kind: "job_status", id: value.job_status };
  if (typeof value.job_stop === "string") return { kind: "job_stop", id: value.job_stop };
  if ("page_instructions" in value) return { kind: "page_instructions" };
  if (plain(value.submit_page)) return { ...value.submit_page, kind: "submit_page" };
  if (plain(value.preview_page)) return { ...value.preview_page, kind: "preview_page" };
  // A lead sent helper commands like a decision: the envelope is dropped.
  if (value.action === "ask_helpers" || value.action === "helper_answers") {
    const { id: _id, reason: _reason, action, ...rest } = value;
    return { ...rest, kind: action };
  }
  return null;
}

/**
 * Whether `input` is a request, the turn's answer (`answerKey`: "action" for a lead's decision,
 * "outcome" for a report) or neither. A field naming a request in another key (`type`,
 * `action`, `command`) is a near miss: it is not accepted as it is, since Kith does not guess
 * which of an object's fields was meant.
 */
export function classifyCommand(input: unknown, answerKey: "action" | "outcome"): Classified {
  if (!plain(input)) return { type: "not_understood", nearMiss: null };
  if ("kind" in input)
    return isRequestName(input.kind)
      ? { type: "request", name: input.kind, command: { ...input, kind: input.kind } }
      : { type: "not_understood", nearMiss: null };
  const earlier = earlierForm(input);
  if (earlier) return { type: "request", name: earlier.kind, command: earlier };
  for (const key of ["type", "action", "command"] as const)
    if (isRequestName(input[key])) return { type: "not_understood", nearMiss: input[key] };
  if (answerKey in input) return { type: "answer" };
  return { type: "not_understood", nearMiss: null };
}

/** How many objects a turn may send that Kith does not understand before the turn must end. */
export const NOT_UNDERSTOOD_LIMIT = 10;

/** The refusal of an object Kith did not understand. */
export function notUnderstood(
  nearMiss: RequestName | null,
  answerForm: string,
  available: readonly RequestName[],
): string {
  if (nearMiss) return `Kith did not understand this. Send it as ${request(nearMiss).example}.`;
  const requests = available.map((name) => request(name).example).join(", ");
  return `Kith did not understand this. To send your ${answerForm}.${requests ? ` Requests you can send now: ${requests}.` : ""}`;
}

/** The prompt's list of requests, one per line; empty when there are none. */
export function requestsSection(available: readonly RequestName[]): string {
  if (!available.length) return "";
  return [
    "Requests you can send at any time during your turn, the same way (they are not your answer):",
    ...available.map((name) => `- ${request(name).example}: ${request(name).purpose}`),
  ].join("\n");
}

/** The requests for the native tool's description. */
export function requestsForTool(available: readonly RequestName[]): string {
  return available.map((name) => request(name).example).join(", ");
}

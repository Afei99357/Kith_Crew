import type { EventEnvelope } from "@kith/contracts";

/** One thing a worker did, readable by a person: "Ran: pytest · failed". */
export interface WorkerAction {
  id: string;
  at: string;
  kind: "run" | "edit" | "read" | "search" | "web" | "fetch" | "list" | "other" | "error";
  /** The command, file, pattern, query or URL involved. */
  target: string | null;
  status: "running" | "ok" | "failed";
  /** When it finished; null while it runs. */
  endedAt?: string | null;
  exitCode: number | null;
  output: string | null;
  /** The tool's own name, for tools without a verb of their own ("Task: …"). */
  tool?: string;
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;
const num = (value: unknown): number | null => (typeof value === "number" ? value : null);

/** Agent plumbing that says nothing about the work itself. */
const HIDDEN = /^(toolsearch|todowrite|todoread|kith_command|dynamictoolcall|mcp__kith__.*)$/i;
const KINDS: Array<[WorkerAction["kind"], RegExp]> = [
  ["run", /^(bash|command|commandexecution|shell|exec|execute|run)$/i],
  [
    "edit",
    /^(write|edit|multiedit|filechange|applypatch|apply_patch|patch|notebookedit|create|delete|move|str_replace.*)$/i,
  ],
  ["read", /^(read|view|cat|open)$/i],
  ["list", /^(list|ls)$/i],
  ["web", /^(websearch|web_search|websearchcall)$/i],
  ["fetch", /^(webfetch|fetch|web_fetch)$/i],
  ["search", /^(glob|grep|find|search|codesearch)$/i],
];
const kindOf = (name: string): WorkerAction["kind"] | null =>
  KINDS.find(([, pattern]) => pattern.test(name))?.[0] ?? null;

/** Shorten an absolute worktree path to a path inside the worker's folder. */
export function shortPath(path: string): string {
  const worker = path.match(/-workers\/[^/]+\/(.+)$/);
  if (worker) return worker[1]!;
  const task = path.match(/\/worktrees\/[^/]+\/[^/]+\/(.+)$/);
  return task ? task[1]! : path;
}

/** `bash -lc "cmd"` → `cmd` (Codex wraps every command in a login shell). */
export function unwrapShell(command: string): string {
  const match = command.match(/^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/);
  return match ? match[2]!.replace(/\\"/g, '"') : command;
}

/** "https://docs.python.org/3/library/x.html" → "docs.python.org/3/library/x.html". */
function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

/** Facts about a tool call, from whichever provider format the event uses. */
function facts(event: Obj) {
  const payload = obj(event.payload);
  const item = obj(payload.item); // Codex
  // Claude Code and ACP (OpenCode …) send `input`; pi sends `args`.
  const input = obj(payload.input ?? payload.args);
  const state = obj(obj(payload.part).state); // OpenCode (native)
  const stateInput = obj(state.input);
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = str(input[key]) ?? str(stateInput[key]);
      if (value) return value;
    }
    return null;
  };
  const name =
    str(payload.name) ?? str(item.type) ?? str(obj(payload.part).tool) ?? str(event.tool) ?? "tool";
  // Codex says what a shell command really did (one read / search / listing).
  const actions = Array.isArray(item.commandActions) ? (item.commandActions as unknown[]) : [];
  const only = actions.length === 1 ? obj(actions[0]) : null;
  const codexKind =
    only?.type === "read"
      ? "read"
      : only?.type === "search"
        ? "search"
        : only?.type === "listFiles"
          ? "list"
          : null;
  const changes = Array.isArray(item.changes)
    ? (item.changes as unknown[]).map((change) => str(obj(change).path)).filter(Boolean)
    : [];
  const files = Array.isArray(payload.files) ? (payload.files as unknown[]).map(str) : [];
  const file =
    pick("file_path", "filePath", "path", "notebook_path") ??
    str(item.path) ??
    (codexKind === "read" || codexKind === "list" ? str(only?.path) : null) ??
    (changes.length ? (changes as string[]).join(", ") : null) ??
    (files.filter(Boolean).length ? (files.filter(Boolean) as string[]).join(", ") : null);
  const rawCommand = input.command ?? stateInput.command ?? item.command ?? payload.command;
  const command = Array.isArray(rawCommand)
    ? rawCommand.map(String).join(" ")
    : str(rawCommand)
      ? unwrapShell(String(rawCommand))
      : null;
  const url = pick("url", "uri");
  const kind =
    (codexKind && only && (codexKind !== "search" || str(only.query)) ? codexKind : null) ??
    kindOf(name) ??
    kindOf(String(payload.kind ?? "")) ??
    null;
  return {
    name,
    kind,
    codexKind: codexKind && kind === codexKind ? codexKind : null,
    command,
    file: file ? file.split(", ").map(shortPath).join(", ") : null,
    pattern: (codexKind === "search" ? str(only?.query) : null) ?? pick("pattern", "query", "glob"),
    url: url ? shortUrl(url) : null,
    /** Short input for tools with no verb of their own. */
    other: pick("description", "prompt", "title") ?? str(payload.title),
    output:
      str(item.aggregatedOutput) ??
      str(state.output) ??
      str(payload.output) ??
      str(payload.content),
    exitCode: num(item.exitCode) ?? num(obj(state.metadata).exit) ?? num(payload.exitCode),
    failed: payload.isError === true || state.status === "error" || payload.status === "failed",
  };
}

/** Turn a worker's raw runtime events into the actions a person would describe. */
export function workerActions(events: EventEnvelope[], attemptId: string | null): WorkerAction[] {
  const actions: Pending[] = [];
  type Pending = WorkerAction & {
    name: string;
    found: WorkerAction["kind"] | null;
    other: string | null;
  };
  const byCall = new Map<string, Pending>();
  for (const envelope of events) {
    if (attemptId && envelope.attemptId !== attemptId) continue;
    const event = obj(obj(envelope.payload).event);
    const type = event.type;
    if (type === "error" || type === "turn.failed") {
      actions.push({
        id: `${envelope.id}:error`,
        at: envelope.timestamp,
        kind: "error",
        target: str(event.message) ?? str(obj(obj(event.payload).error).message),
        status: "failed",
        exitCode: null,
        output: null,
        name: "error",
        found: "error",
        other: null,
      });
      continue;
    }
    // A running command's output as it streams (Codex sends it by item id), until it ends.
    if (type === "process.output") {
      const item = str(obj(event.payload).itemId);
      const running = item ? byCall.get(item) : undefined;
      const text = str(event.text);
      // Codex sends pieces to add; ACP providers send the whole output so far (replace).
      const replace = obj(event.payload).replace === true;
      if (running && running.status === "running" && text)
        running.output = (replace ? text : (running.output ?? "") + text).slice(-8000);
      continue;
    }
    if (type !== "tool.started" && type !== "tool.completed") continue;
    const info = facts(event);
    const callId = str(event.callId) ?? `${envelope.id}`;
    let action = byCall.get(callId);
    if (!action) {
      action = {
        id: callId,
        at: envelope.timestamp,
        kind: "other",
        target: null,
        status: "running",
        exitCode: null,
        output: null,
        name: info.name,
        found: null,
        other: null,
      };
      byCall.set(callId, action);
      actions.push(action);
    }
    // The start or the end may carry the details, depending on the provider.
    if (info.name !== "tool") action.name = info.name;
    action.found = info.kind ?? action.found;
    // Later events know more (ACP sends the input after the start), so they win.
    const specific = info.codexKind
      ? (info.file ?? info.pattern)
      : (info.command ?? info.url ?? info.file ?? info.pattern);
    action.target = specific ?? action.target;
    action.other ??= info.other;
    if (type === "tool.completed") {
      action.endedAt = envelope.timestamp;
      action.exitCode = info.exitCode;
      action.output = info.output;
      action.status =
        info.failed || (info.exitCode !== null && info.exitCode !== 0) ? "failed" : "ok";
    }
  }
  return (
    actions
      .filter((action) => !HIDDEN.test(action.name))
      // Reporting to Kith through the shell channel is plumbing, not work.
      .filter((action) => !action.target?.includes("<<'KITH_COMMAND'"))
      .map(({ name, found, other, ...rest }): WorkerAction => {
        if (rest.kind === "error") return rest;
        const kind = found ?? "other";
        return kind === "other"
          ? { ...rest, kind, tool: name, target: rest.target ?? other }
          : { ...rest, kind };
      })
  );
}

export const actionVerb: Record<WorkerAction["kind"], string> = {
  run: "Ran",
  edit: "Edited",
  read: "Read",
  search: "Searched files",
  web: "Searched the web",
  fetch: "Fetched",
  list: "Listed",
  other: "Used",
  error: "Error",
};

/** Turn "mcp__github__get_issue" / "get_issue" / "Task" into a readable tool name. */
export function toolName(name: string): string {
  const plain = name
    .replace(/^mcp__[^_]+__/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return plain ? plain[0]!.toUpperCase() + plain.slice(1) : "Tool";
}

/** The verb a line starts with: "Ran", "Searched the web", or the tool's own name. */
export function actionLabel(action: WorkerAction): string {
  if (action.kind === "other" && action.tool) return toolName(action.tool);
  return actionVerb[action.kind];
}

/** One line of detail: first line of a command, ~120 chars; web queries quoted. */
export function actionDetail(action: WorkerAction, max = 120): string | null {
  if (!action.target) return null;
  let text = action.target.trim();
  const lines = text.split("\n");
  if (lines.length > 1) text = `${lines[0]!.trim()} …`;
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return action.kind === "web" ? `"${text}"` : text;
}

export type HelperActivity =
  | { kind: "action"; id: string; action: WorkerAction }
  | { kind: "message"; id: string; text: string }
  | { kind: "thinking"; id: string };

/**
 * What a helper agent did, in order: its tool calls (the runtime's tool.started /
 * tool.completed events, read the same way as a worker's), what it said between them, and one
 * "Thinking" line per stretch of reasoning. Text streams as message.delta; some runtimes
 * (ACP) only send message.completed at the end of the turn with all of it, so streamed
 * text is cut at each tool call and a completed message that repeats streamed text is skipped.
 */
export function helperActivity(events: EventEnvelope[]): HelperActivity[] {
  const actions = new Map(workerActions(events, null).map((action) => [action.id, action]));
  const items: HelperActivity[] = [];
  const seen = new Set<string>();
  let pending = "";
  let pendingId = "";
  let streamed = false;
  let thinking = false;
  const flush = () => {
    if (pending.trim()) items.push({ kind: "message", id: pendingId, text: pending.trim() });
    pending = "";
  };
  for (const envelope of events) {
    const payload = envelope.payload as { event?: Record<string, unknown> } | null;
    const event = payload?.event;
    if (!event) continue;
    if (event.type === "reasoning.delta") {
      if (!thinking) items.push({ kind: "thinking", id: `thinking:${envelope.id}` });
      thinking = true;
      continue;
    }
    if (event.type === "message.delta" && typeof event.text === "string") {
      if (!pending) pendingId = `message:${envelope.id}`;
      pending += event.text;
      streamed = true;
      thinking = false;
      continue;
    }
    if (event.type === "message.completed") {
      if (streamed) flush();
      else if (typeof event.text === "string" && event.text.trim())
        items.push({ kind: "message", id: `message:${envelope.id}`, text: event.text.trim() });
      streamed = false;
      thinking = false;
      continue;
    }
    if (event.type !== "tool.started" && event.type !== "tool.completed") continue;
    flush();
    thinking = false;
    const callId =
      typeof event.callId === "string" && event.callId ? event.callId : String(envelope.id);
    const action = actions.get(callId);
    if (action && !seen.has(callId)) {
      seen.add(callId);
      items.push({ kind: "action", id: callId, action });
    }
  }
  flush();
  // Errors have their own ids; keep any the loop above did not place.
  for (const [id, action] of actions) if (!seen.has(id)) items.push({ kind: "action", id, action });
  // A thinking line with nothing after it yet is still useful; consecutive ones are not.
  return items.filter(
    (item, index) => item.kind !== "thinking" || items[index + 1]?.kind !== "thinking",
  );
}

/**
 * Terminal output as a terminal shows it: a carriage return redraws the line (progress bars),
 * so each line keeps only its last drawing. The last `lines` lines.
 */
export function terminalTail(output: string, lines = 12): string {
  return output
    .split("\n")
    .map(
      (line) =>
        line
          .split("\r")
          .filter((part) => part.trim())
          .pop() ?? "",
    )
    .filter((line, index, all) => line.trim() || index < all.length - 1)
    .slice(-lines)
    .join("\n");
}

/**
 * Stored session activity (the task's journal) with live events added: a live event carries the
 * journal id of the activity it streams, so both share one id space and each event shows once,
 * in order. Live events that are not session activity have no journal id and are left out.
 */
export function mergeRuntimeActivity(
  stored: EventEnvelope[],
  live: EventEnvelope[],
): EventEnvelope[] {
  const byId = new Map<number, EventEnvelope>(stored.map((event) => [event.id, event]));
  for (const event of live) {
    const journalId = (event.payload as { journalId?: unknown } | null)?.journalId;
    if (typeof journalId === "number" && !byId.has(journalId))
      byId.set(journalId, { ...event, id: journalId });
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

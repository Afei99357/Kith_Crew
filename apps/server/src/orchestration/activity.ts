/** The complete shell input, when the provider reports it. */
export function toolCommand(payload: Record<string, unknown> | undefined): string | null {
  const part = payload?.part as { state?: { input?: { command?: unknown } } } | undefined;
  const input = (part?.state?.input ?? payload?.input ?? payload?.args) as
    | { command?: unknown }
    | undefined;
  const command = payload?.command ?? input?.command;
  return typeof command === "string" && command.trim() && command.length <= 4000 ? command : null;
}

/**
 * One readable line for an agent's tool call ("Reading src/cli.py", "Running: npm test"),
 * built from what each provider reports. Shown live in the chat while the agent works.
 */
export function describeTool(tool: string, payload: Record<string, unknown> | undefined): string {
  const value = payload ?? {};
  const item = (value.item ?? {}) as Record<string, unknown>;
  const part = (value.part ?? {}) as Record<string, unknown>;
  const state = (part.state ?? value.state ?? {}) as Record<string, unknown>;
  const input = (state.input ?? value.input ?? {}) as Record<string, unknown>;
  const text = (entry: unknown) => (typeof entry === "string" && entry.trim() ? entry : null);

  // Codex says what a shell command does (read, list, search) when it can tell.
  const actions = Array.isArray(item.commandActions)
    ? (item.commandActions as Record<string, unknown>[])
    : [];
  const action = actions[0];
  if (action) {
    const target = text(action.path) ?? text(action.name) ?? text(action.query);
    if (action.type === "read" && target) return `Reading ${target}`;
    if (action.type === "listFiles") return target ? `Listing files in ${target}` : "Listing files";
    if (action.type === "search") return target ? `Searching for ${target}` : "Searching the code";
  }
  // Codex file edits list the changed paths.
  if (Array.isArray(item.changes)) {
    const paths = (item.changes as Record<string, unknown>[])
      .map((change) => text(change.path))
      .filter(Boolean) as string[];
    if (paths.length) return `Editing ${short(paths)}`;
  }
  const file = text(input.filePath) ?? text(input.path) ?? text(value.file);
  const pattern = text(input.pattern) ?? text(input.query) ?? text(input.glob);
  // ACP agents send their own readable title; OpenCode's is often just the tool's name or the
  // file's base name, which says less than Kith's own line below.
  const title = text(value.title);
  const bare = [tool, text(value.name), file?.split("/").pop()].map((entry) =>
    entry?.toLowerCase(),
  );
  if (title && !bare.includes(title.toLowerCase())) return title;
  // Codex's finished command keeps it under item.command.
  const command = text(value.command) ?? text(input.command) ?? text(item.command);
  if (command) return `Running: ${unwrapShell(command)}`;
  const name = `${tool} ${text(value.name) ?? ""}`.toLowerCase();
  if (file && /read|view|open/.test(name)) return `Reading ${file}`;
  if (file && /edit|write|patch|create/.test(name)) return `Editing ${file}`;
  if (pattern && /grep|search|glob|find/.test(name)) return `Searching for ${pattern}`;
  if (file) return `${tool}: ${file}`;
  if (pattern) return `${tool}: ${pattern}`;
  return title ?? `Using ${tool}`;
}

function short(paths: string[]): string {
  return paths.length > 3
    ? `${paths.slice(0, 3).join(", ")} and ${paths.length - 3} more`
    : paths.join(", ");
}

/** `/usr/bin/bash -lc 'rg --files'` reads better as `rg --files`. */
export function unwrapShell(command: string): string {
  const match = command.match(/^\S*\b(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/);
  const inner = match ? match[2]! : command;
  const line = inner.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/**
 * The last few hundred characters of the lead's reasoning, whitespace collapsed and starting at
 * a sentence (or word) so the chat shows what it is thinking now, not a mid-word fragment.
 */
export function latestThought(reasoning: string, limit = 320): string | undefined {
  const text = reasoning.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  if (text.length <= limit) return text;
  const tail = text.slice(-limit);
  const sentence = tail.search(/[.!?]\s+\S/);
  if (sentence >= 0 && sentence < limit / 2) return tail.slice(sentence + 1).trim();
  const space = tail.indexOf(" ");
  return `…${space >= 0 ? tail.slice(space + 1) : tail}`;
}

/** Kith's own command tool, however the provider names it (OpenCode: kith_kith_command). */
const KITH_TOOL = /^(mcp_{1,2})?kith(_{1,2}|\/|: ?)kith_command$|^kith_command$/i;

export function isKithControlTool(tool: string, payload?: Record<string, unknown>): boolean {
  return (
    KITH_TOOL.test(tool) ||
    [payload?.name, payload?.title].some(
      (value) => typeof value === "string" && KITH_TOOL.test(value.trim()),
    ) ||
    Boolean(toolCommand(payload)?.includes("<<'KITH_COMMAND'"))
  );
}

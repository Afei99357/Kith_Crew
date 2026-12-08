import { CodeSnippet } from "./CodeSnippet.js";

export function CommandSuggestion({ command, workspace }: { command: string; workspace?: string }) {
  return (
    <div className="stack">
      <CodeSnippet title="Suggested command" text={command} />
      {workspace ? (
        <small className="muted">
          Task workspace <code>{workspace}</code>
        </small>
      ) : null}
    </div>
  );
}

import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { CodeSnippet } from "./CodeSnippet.js";

/**
 * Shown on a task that finished without independent checks. Suggests a test command found
 * in the project; nothing is stored or run until the user clicks Add.
 */
export function TestCommandHint({ taskId }: { taskId: string }) {
  const [suggestion, setSuggestion] = useState<{ command: string; reason: string } | null>(null);
  const [state, setState] = useState<"idle" | "adding" | "added">("idle");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    api
      .testSuggestion(taskId)
      .then((result) => {
        if (active && !result.configured) setSuggestion(result.suggestion);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [taskId]);
  if (!suggestion) return null;
  const add = async () => {
    setState("adding");
    setError(null);
    try {
      await api.addTestCommand(taskId, suggestion.command);
      setState("added");
    } catch (caught) {
      setState("idle");
      setError(errorMessage(caught));
    }
  };
  return (
    <div className="test-hint">
      {state === "added" ? (
        <span>Command added. Kith will run it on new tasks in this project.</span>
      ) : (
        <>
          <span>{suggestion.reason}. Add this command so Kith can run the tests next time.</span>
          <button type="button" disabled={state === "adding"} onClick={() => void add()}>
            {state === "adding" ? "Adding…" : "Add"}
          </button>
        </>
      )}
      <CodeSnippet title="Test command" text={suggestion.command} />
      {error ? <small className="warn-text">{error}</small> : null}
    </div>
  );
}

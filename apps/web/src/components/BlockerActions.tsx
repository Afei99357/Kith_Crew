import type { BlockerAction, BlockerAnswer } from "@kith/contracts";
import { useState } from "react";
import { accessLabel, blockerButtons } from "../permissions.js";
import { CommandSuggestion } from "./CommandSuggestion.js";

/** What the user can do about a stop (a step's or the lead's): the buttons under the reason. */
export function BlockerActions({
  action,
  busy,
  onAnswer,
}: {
  action: BlockerAction;
  busy: boolean;
  onAnswer: (answer: BlockerAnswer, files?: string[]) => void;
}) {
  const buttons = blockerButtons(action);
  const install = action.kind === "missing_tool" ? action.install : undefined;
  const access = action.kind === "permission" ? (action.access ?? []) : [];
  if (!buttons.length) return null;
  if (action.kind === "workspace_changed")
    return <WorkspaceChanges action={action} busy={busy} onAnswer={onAnswer} />;
  return (
    <div className="stack">
      {access.length ? (
        <span className="row">
          <span>
            Access to <code>{accessLabel(access)}</code>
          </span>
        </span>
      ) : null}
      {action.kind === "protected_files_changed" && action.files?.length ? (
        <span className="row">
          <span>
            Files: <code>{action.files.join(", ")}</code>
          </span>
        </span>
      ) : null}
      {install ? (
        <CommandSuggestion
          command={install.command}
          workspace={action.permissionCommand?.workspace}
        />
      ) : action.permissionCommand ? (
        <CommandSuggestion {...action.permissionCommand} />
      ) : null}
      <span className="row">
        {buttons.map((button) => (
          <button
            key={button.answer}
            type="button"
            className={button.primary ? "small" : "ghost small"}
            disabled={busy}
            onClick={() => onAnswer(button.answer)}
          >
            {button.label}
          </button>
        ))}
      </span>
      {action.output ? <pre className="small">{action.output}</pre> : null}
    </div>
  );
}

/**
 * Files that changed in the task's workspace outside any step: tick the ones to fix, see the
 * exact .gitignore lines Stop tracking adds, and pick a fix. Kith runs the Git commands.
 */
export function WorkspaceChanges({
  action,
  busy,
  onAnswer,
}: {
  action: BlockerAction;
  busy: boolean;
  onAnswer: (answer: BlockerAnswer, files?: string[]) => void;
}) {
  const files = action.files ?? [];
  // A fresh list (new content ids) starts from the default ticks again.
  const listKey = JSON.stringify(action.contents ?? {});
  const [picked, setPicked] = useState<{ key: string; files: string[] }>({
    key: listKey,
    files: action.preselected ?? [],
  });
  const chosen =
    picked.key === listKey
      ? picked.files.filter((file) => files.includes(file))
      : (action.preselected ?? []);
  const toggle = (file: string) =>
    setPicked({
      key: listKey,
      files: chosen.includes(file) ? chosen.filter((entry) => entry !== file) : [...chosen, file],
    });
  const lines = [...new Set(chosen.map((file) => action.ignoreLines?.[file] ?? `/${file}`))];
  return (
    <div className="workspace-changes">
      <div className="workspace-changes-list">
        {files.map((file) => (
          <label key={file} className="checkbox">
            <input
              type="checkbox"
              checked={chosen.includes(file)}
              disabled={busy}
              onChange={() => toggle(file)}
            />
            <code>{file}</code>
          </label>
        ))}
      </div>
      {action.others?.length ? (
        <small className="muted">
          Also changed, fix these yourself: <code>{action.others.join(", ")}</code>
        </small>
      ) : null}
      <small className="muted">
        {lines.length ? (
          <>
            <strong>Stop tracking</strong> adds <code>{lines.join(" ")}</code> to .gitignore and
            commits that in the task; your copies stay on disk. <strong>Undo</strong> puts the
            ticked files back as committed.
          </>
        ) : (
          "Tick the files to fix."
        )}
      </small>
      <span className="row">
        <button
          type="button"
          className="primary small"
          disabled={busy || !chosen.length}
          onClick={() => onAnswer("untrack_files", chosen)}
        >
          Stop tracking
        </button>
        <button
          type="button"
          className="small"
          disabled={busy || !chosen.length}
          onClick={() => onAnswer("restore_files", chosen)}
        >
          Undo changes
        </button>
        <button
          type="button"
          className="ghost small"
          disabled={busy}
          onClick={() => onAnswer("check_again")}
          title="Check the workspace again (after you fixed it yourself)"
        >
          Check again
        </button>
      </span>
    </div>
  );
}

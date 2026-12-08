import type { LinearFilters, LinearIssue } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText, Modal } from "../ui.js";

/** An issue already linked to a Kith task (or already in this form) can't be imported again. */
export function issueRowState(
  issue: LinearIssue,
  exclude: string[],
): { disabled: boolean; note: string | null } {
  return issue.kithTaskId !== null || exclude.includes(issue.id)
    ? { disabled: true, note: "Already a Kith task" }
    : { disabled: false, note: null };
}

/** Esc closes only the picker: the key stops here so the New task form stays open. */
export function pickerKeyDown(
  event: { key: string; stopPropagation: () => void },
  onCancel: () => void,
) {
  if (event.key !== "Escape") return;
  event.stopPropagation();
  onCancel();
}

const addLabel = (count: number) => (count === 1 ? "Add 1 issue" : `Add ${count} issues`);

/** The picker's rows and footer: a checkbox per issue, then "<N> selected", Cancel and Add. */
export function LinearIssueList({
  issues,
  checked,
  exclude,
  onToggle,
  onCancel,
  onAdd,
}: {
  issues: LinearIssue[];
  checked: Set<string>;
  exclude: string[];
  onToggle?: (issue: LinearIssue) => void;
  onCancel?: () => void;
  onAdd?: () => void;
}) {
  return (
    <>
      {issues.length > 0 ? (
        <ul className="issue-list">
          {issues.map((issue) => {
            const { disabled, note } = issueRowState(issue, exclude);
            return (
              <li key={issue.id}>
                <label className={disabled ? "issue-row disabled" : "issue-row"}>
                  <input
                    type="checkbox"
                    checked={!disabled && checked.has(issue.id)}
                    disabled={disabled}
                    onChange={() => onToggle?.(issue)}
                  />
                  <span className="issue-key">{issue.identifier}</span>
                  <span className="issue-title">{issue.title}</span>
                  {issue.blockedBy.map((blocker) => (
                    <span key={blocker.id} className="issue-blocked small">
                      {`blocked by ${blocker.identifier}`}
                    </span>
                  ))}
                  <span className="muted small">{note ?? issue.state}</span>
                </label>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="row spread issue-picker-footer">
        <span className="muted small">{`${checked.size} selected`}</span>
        <div className="row">
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" disabled={checked.size === 0} onClick={onAdd}>
            {addLabel(checked.size)}
          </button>
        </div>
      </div>
    </>
  );
}

/** "Import from Linear": search and filter the team's open issues and tick one or several. */
export function LinearIssuePicker({
  projectId,
  onCancel,
  onAdd,
  exclude,
}: {
  projectId: string;
  onCancel: () => void;
  onAdd: (issues: LinearIssue[]) => void;
  exclude: string[];
}) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<LinearFilters | null>(null);
  const [project, setProject] = useState("");
  const [cycle, setCycle] = useState("");
  const [issues, setIssues] = useState<LinearIssue[] | null>(null);
  // Ticked issues stay ticked while the search or filters change.
  const [selected, setSelected] = useState<Map<string, LinearIssue>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .linearFilters(projectId)
      .then(setFilters)
      .catch((caught) => setError(errorMessage(caught)));
  }, [projectId]);
  useEffect(() => {
    setIssues(null);
    // A slower answer to an older search must not replace the newer one.
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .linearIssues(projectId, { query, project, cycle })
        .then((found) => {
          if (!cancelled) setIssues(found);
        })
        .catch((caught) => {
          if (cancelled) return;
          setIssues([]);
          setError(errorMessage(caught));
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectId, query, project, cycle]);

  const toggle = (issue: LinearIssue) =>
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(issue.id)) next.delete(issue.id);
      else next.set(issue.id, issue);
      return next;
    });

  return (
    <Modal title="Import from Linear" onClose={onCancel} wide>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Esc closes the picker */}
      <div className="stack issue-picker" onKeyDown={(event) => pickerKeyDown(event, onCancel)}>
        <div className="row issue-picker-filters">
          <input
            aria-label="Search issues"
            placeholder="Search issues…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select
            aria-label="Project"
            value={project}
            onChange={(event) => setProject(event.target.value)}
          >
            <option value="">Project: All</option>
            {filters?.projects.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {`Project: ${entry.name}`}
              </option>
            ))}
          </select>
          <select
            aria-label="Cycle"
            value={cycle}
            onChange={(event) => setCycle(event.target.value)}
          >
            <option value="">Cycle: All</option>
            {filters?.cycles.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {`Cycle: ${entry.name}${entry.current ? " (current)" : ""}`}
              </option>
            ))}
          </select>
        </div>
        <ErrorText error={error} onDismiss={() => setError(null)} />
        {issues === null ? (
          <p className="muted small">Loading issues…</p>
        ) : issues.length === 0 && !error ? (
          <p className="muted small">No open issues match.</p>
        ) : null}
        <LinearIssueList
          issues={issues ?? []}
          checked={new Set(selected.keys())}
          exclude={exclude}
          onToggle={toggle}
          onCancel={onCancel}
          onAdd={() => onAdd([...selected.values()])}
        />
      </div>
    </Modal>
  );
}

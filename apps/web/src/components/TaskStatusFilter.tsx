import type { TaskStatus } from "@kith/contracts";
import { useState } from "react";
import { TASK_STATUS_GROUPS, TASK_STATUSES } from "../taskFilters.js";
import { UiIcon } from "./Icons.js";

export function TaskStatusFilter({
  selected,
  onChange,
}: {
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
}) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const allSelected = selected.size === TASK_STATUSES.length;
  const selectedStatuses = TASK_STATUSES.filter((status) => selected.has(status));
  const visibleGroups = TASK_STATUS_GROUPS.map((group) => ({
    ...group,
    statuses: group.statuses.filter((status) =>
      status.replaceAll("_", " ").includes(query.trim().toLowerCase()),
    ),
  })).filter((group) => group.statuses.length > 0);

  const toggleStatus = (status: TaskStatus) => {
    const next = new Set(selected);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    onChange(next);
  };

  const toggleGroup = (group: (typeof TASK_STATUS_GROUPS)[number]) => {
    const next = new Set(selected);
    const all = group.statuses.every((status) => next.has(status));
    for (const status of group.statuses) {
      if (all) next.delete(status);
      else next.add(status);
    }
    onChange(next);
  };

  const toggleCollapsed = (id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <details className="task-status-filter" data-dropdown>
      <summary className="task-status-trigger">
        <UiIcon name="config" size={15} />
        <span className="task-status-trigger-label">
          {selectedStatuses.length === 0 || allSelected ? (
            <span>All statuses</span>
          ) : (
            <>
              {selectedStatuses.slice(0, 2).map((status) => (
                <span className="filter-chip" key={status}>
                  {status.replaceAll("_", " ")}
                </span>
              ))}
              {selectedStatuses.length > 2 ? (
                <span className="filter-chip">+{selectedStatuses.length - 2}</span>
              ) : null}
            </>
          )}
        </span>
        <UiIcon name="chevron" size={13} className="task-status-chevron" />
      </summary>

      <div className="task-status-popover">
        <input
          type="search"
          className="task-status-search"
          placeholder="Search statuses…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search statuses"
        />
        <div className="task-status-groups">
          {visibleGroups.map((group) => {
            const selectedCount = group.statuses.filter((status) => selected.has(status)).length;
            const allGroupSelected =
              selectedCount === group.statuses.length && group.statuses.length > 0;
            const isCollapsed =
              collapsed.has(group.id) || (query.length > 0 && group.statuses.length > 0);
            return (
              <section className="task-status-group" key={group.id}>
                <div className="task-status-group-head">
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={allGroupSelected}
                      ref={(element) => {
                        if (element) element.indeterminate = selectedCount > 0 && !allGroupSelected;
                      }}
                      onChange={() => toggleGroup(group)}
                    />
                    <strong>{group.label}</strong>
                    <span className="task-status-count">
                      {selectedCount}/{group.statuses.length}
                    </span>
                  </label>
                  <button
                    type="button"
                    className="ghost icon-button task-status-collapse"
                    aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${group.label}`}
                    onClick={() => toggleCollapsed(group.id)}
                  >
                    <UiIcon name="chevron" size={13} className={isCollapsed ? "" : "expanded"} />
                  </button>
                </div>
                {!isCollapsed ? (
                  <div className="task-status-options">
                    {group.statuses.map((status) => (
                      <label className="checkbox" key={status}>
                        <input
                          type="checkbox"
                          checked={selected.has(status)}
                          onChange={() => toggleStatus(status)}
                        />
                        {status.replaceAll("_", " ")}
                      </label>
                    ))}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
        <footer className="task-status-footer">
          <span className="muted small">
            {selected.size} of {TASK_STATUSES.length} statuses selected
          </span>
          <button
            type="button"
            className="link small"
            onClick={() => onChange(new Set(TASK_STATUSES))}
          >
            Select all
          </button>
          <button type="button" className="link small" onClick={() => onChange(new Set())}>
            Clear
          </button>
        </footer>
      </div>
    </details>
  );
}

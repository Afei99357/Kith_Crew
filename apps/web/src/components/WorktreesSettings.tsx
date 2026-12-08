import type { Project, ProjectAgent, ProjectWorktrees, TaskStatus } from "@kith/contracts";
import { runtimeProviderInfo } from "@kith/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api.js";
import { relativeTime } from "../readable.js";
import { bytes, EmptyState, ErrorText, Field, Modal, Panel, StatusBadge } from "../ui.js";
import { UiIcon } from "./Icons.js";
import { askingAboutUnplaced } from "./ProducedFiles.js";

type WorktreeFilter = "all" | "active" | "review" | "clean";
type WorktreeSort = "activity" | "size" | "name";

function shortName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function isActive(status: TaskStatus) {
  return status === "queued" || status === "preparing" || status === "running";
}

function needsReview(status: TaskStatus) {
  return status === "needs_attention" || status === "awaiting_review";
}

export function WorktreesSettings({
  project,
  onChanged,
  onOpenTask,
}: {
  project: Project;
  onChanged: () => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const [data, setData] = useState<ProjectWorktrees | null>(null);
  const [agents, setAgents] = useState<ProjectAgent[]>([]);
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [sort, setSort] = useState<WorktreeSort>("activity");
  const [query, setQuery] = useState("");
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [setupScript, setSetupScript] = useState(project.worktreeSetupScript ?? "");
  const [cleanupScript, setCleanupScript] = useState(project.worktreeCleanupScript ?? "");
  // Empty: the project follows the Kith-wide number (Settings → Resources).
  const [retention, setRetention] = useState(project.worktreeRetention?.toString() ?? "");
  const [kithWide, setKithWide] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [next, nextAgents] = await Promise.all([
        api.worktrees(project.id),
        api.projectAgents(project.id),
      ]);
      setData(next);
      setAgents(nextAgents);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    api
      .settings()
      .then((settings) => setKithWide(settings.worktreeRetention))
      .catch(() => {});
  }, []);

  useEffect(() => {
    setSetupScript(project.worktreeSetupScript ?? "");
    setCleanupScript(project.worktreeCleanupScript ?? "");
    setRetention(project.worktreeRetention?.toString() ?? "");
  }, [project.worktreeCleanupScript, project.worktreeRetention, project.worktreeSetupScript]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const visible = useMemo(() => {
    const text = query.trim().toLowerCase();
    const list = (data?.worktrees ?? []).filter((worktree) => {
      if (
        text &&
        !`${worktree.taskTitle} ${worktree.branch} ${worktree.path}`.toLowerCase().includes(text)
      ) {
        return false;
      }
      if (filter === "active") return isActive(worktree.taskStatus);
      if (filter === "review") return needsReview(worktree.taskStatus);
      if (filter === "clean") return !worktree.dirty;
      return true;
    });
    return [...list].sort((left, right) => {
      if (sort === "size") return right.sizeBytes - left.sizeBytes;
      if (sort === "name") return shortName(left.path).localeCompare(shortName(right.path));
      return Date.parse(right.createdAt) - Date.parse(left.createdAt);
    });
  }, [data, filter, query, sort]);

  const saveRetention = () => {
    const next =
      retention.trim() === "" ? null : Math.max(0, Math.min(100, Number(retention) || 0));
    setRetention(next?.toString() ?? "");
    if (next === project.worktreeRetention) return;
    void act(() => api.updateProject(project.id, { worktreeRetention: next }));
  };

  return (
    <div className="stack worktrees-page">
      <ErrorText error={error} />
      {notice ? <p className="muted small">{notice}</p> : null}
      <Panel
        title={
          <span className="panel-title-with-icon">
            <UiIcon name="worktree" size={22} />
            Worktrees
          </span>
        }
      >
        <p className="muted small">Manage isolated workspaces created by tasks.</p>
        <div className="worktree-stats">
          <div className="worktree-stat">
            <span className="worktree-stat-icon active">
              <UiIcon name="play" size={20} />
            </span>
            <div>
              <strong>{data?.summary.active ?? 0}</strong>
              <span>Active worktrees</span>
              <small>Tasks currently running</small>
            </div>
          </div>
          <div className="worktree-stat">
            <span className="worktree-stat-icon review">
              <UiIcon name="eye" size={20} />
            </span>
            <div>
              <strong>{data?.summary.needsReview ?? 0}</strong>
              <span>Needs review</span>
              <small>Completed tasks awaiting attention</small>
            </div>
          </div>
          <div className="worktree-stat">
            <span className="worktree-stat-icon changes">
              <UiIcon name="worktree" size={20} />
            </span>
            <div>
              <strong>{data?.summary.uncommitted ?? 0}</strong>
              <span>Uncommitted changes</span>
              <small>Worktrees with local modifications</small>
            </div>
          </div>
        </div>
      </Panel>

      <div className="worktree-toolbar">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search worktrees…"
          aria-label="Search worktrees"
          className="worktree-search"
        />
        <div className="worktree-filters">
          {(["all", "active", "review", "clean"] as const).map((value) => (
            <button
              type="button"
              key={value}
              className={filter === value ? "primary small" : "ghost small"}
              onClick={() => setFilter(value)}
            >
              {value === "all"
                ? "All"
                : value === "active"
                  ? "Active"
                  : value === "review"
                    ? "Needs review"
                    : "Clean"}
            </button>
          ))}
        </div>
        <label className="worktree-sort">
          <span>Sort</span>
          <select value={sort} onChange={(event) => setSort(event.target.value as WorktreeSort)}>
            <option value="activity">Last activity</option>
            <option value="size">Largest</option>
            <option value="name">Name</option>
          </select>
        </label>
      </div>

      <Panel className="worktree-table-panel">
        {visible.length === 0 ? (
          <EmptyState>No worktrees match this view.</EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="table worktree-table">
              <thead>
                <tr>
                  <th>Worktree</th>
                  <th>Task</th>
                  <th>Agent</th>
                  <th>Branch</th>
                  <th>Status</th>
                  <th>Changes</th>
                  <th>Age</th>
                  <th>Size</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((worktree) => {
                  const agent = worktree.taskAgentId
                    ? agents.find((entry) => entry.id === worktree.taskAgentId)
                    : agents.find((entry) => entry.isDefault);
                  return (
                    <tr key={worktree.id}>
                      <td>
                        <div className="worktree-name">
                          <span className="worktree-folder">
                            <UiIcon name="folder" size={17} />
                          </span>
                          <div>
                            <strong>{shortName(worktree.path)}</strong>
                            <code>{worktree.path}</code>
                          </div>
                        </div>
                      </td>
                      <td>
                        <strong className="small">{worktree.taskTitle}</strong>
                        <div className="muted small">
                          {worktree.taskStatus.replaceAll("_", " ")}
                        </div>
                      </td>
                      <td>
                        <span className="small">
                          {agent
                            ? `${runtimeProviderInfo(agent.runtime).label} · ${agent.name}`
                            : "—"}
                        </span>
                      </td>
                      <td>
                        <code className="small">{worktree.branch}</code>
                      </td>
                      <td>
                        <StatusBadge status={worktree.taskStatus} />
                        {worktree.protected ? <div className="muted small">protected</div> : null}
                      </td>
                      <td>
                        <span className={worktree.dirty ? "warn-text small" : "muted small"}>
                          {worktree.dirty
                            ? `${worktree.changedCount} changed${worktree.untrackedCount ? ` · ${worktree.untrackedCount} untracked` : ""}`
                            : "clean"}
                        </span>
                      </td>
                      <td className="muted small">{relativeTime(worktree.createdAt)}</td>
                      <td className="muted small">{bytes(worktree.sizeBytes)}</td>
                      <td>
                        <div className="row wrap worktree-actions">
                          <button
                            type="button"
                            className="ghost small"
                            title={
                              needsReview(worktree.taskStatus) ? "Open task review" : "Open task"
                            }
                            aria-label={`Open task ${worktree.taskTitle}`}
                            onClick={() => onOpenTask?.(worktree.taskId)}
                          >
                            <UiIcon name="open" size={14} />
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            title="Copy worktree path"
                            aria-label={`Copy ${worktree.path}`}
                            onClick={() => void navigator.clipboard.writeText(worktree.path)}
                          >
                            <UiIcon name="copy" size={14} />
                          </button>
                          <button
                            type="button"
                            className="danger ghost small"
                            title={
                              worktree.protected
                                ? "Running and in-review worktrees are protected"
                                : "Delete worktree directory, keeping the branch"
                            }
                            aria-label={`Delete ${shortName(worktree.path)}`}
                            disabled={busy || worktree.protected}
                            onClick={() => {
                              if (
                                !window.confirm(
                                  `Delete ${shortName(worktree.path)}? The Git branch ${worktree.branch} is preserved.${worktree.dirty ? " Uncommitted changes will be lost." : ""}`,
                                )
                              ) {
                                return;
                              }
                              void act(async () => {
                                // Produced files never placed are gone with the folder: asked.
                                const removed = await askingAboutUnplaced(
                                  (removeUnplaced) =>
                                    api.deleteWorktree(
                                      project.id,
                                      worktree.id,
                                      worktree.dirty,
                                      removeUnplaced,
                                    ),
                                  (question) => window.confirm(question),
                                );
                                if (removed)
                                  setNotice("Worktree directory removed; branch preserved.");
                              });
                            }}
                          >
                            <UiIcon name="trash" size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={
          <span className="panel-title-with-icon">
            <UiIcon name="config" size={20} />
            Worktree settings
          </span>
        }
      >
        <div className="worktree-settings-grid">
          <div className="worktree-setting">
            <UiIcon name="tasks" size={19} />
            <div>
              <strong>Keep last N worktrees</strong>
              <p className="muted small">
                When a new worktree is made, older finished ones are removed to free disk. Running
                and in-review tasks, uncommitted changes, and results not yet in your project are
                never removed. Leave empty to follow Settings → Resources
                {kithWide !== null ? ` (${kithWide})` : ""}.
              </p>
            </div>
            <input
              type="number"
              min={0}
              max={100}
              value={retention}
              placeholder={kithWide !== null ? String(kithWide) : ""}
              onChange={(event) => setRetention(event.target.value)}
              onBlur={saveRetention}
              aria-label="Worktree retention count"
              className="retention-input"
            />
          </div>
          <div className="worktree-setting">
            <UiIcon name="config" size={19} />
            <div>
              <strong>Scripts</strong>
              <p className="muted small">Run commands at key lifecycle events.</p>
              <p className="muted small">
                Setup: {project.worktreeSetupScript ? "configured" : "—"} · Cleanup:{" "}
                {project.worktreeCleanupScript ? "configured" : "—"}
              </p>
            </div>
            <button type="button" className="ghost" onClick={() => setScriptsOpen(true)}>
              Edit scripts
            </button>
          </div>
          <div className="worktree-setting">
            <UiIcon name="layers" size={19} />
            <div>
              <strong>Disk usage</strong>
              <p className="muted small">
                {data?.summary.total ?? 0} worktrees · {bytes(data?.summary.totalBytes ?? 0)}
              </p>
            </div>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const result = await api.reclaimWorktrees(
                    project.id,
                    retention.trim() === "" ? undefined : Number(retention) || 0,
                  );
                  setNotice(
                    `Reclaimed ${result.removed.length} worktree(s), ${bytes(result.reclaimedBytes)} freed${result.skipped.length ? ` · ${result.skipped.length} skipped` : ""}.`,
                  );
                })
              }
            >
              Reclaim now
            </button>
          </div>
        </div>
      </Panel>

      {scriptsOpen ? (
        <Modal title="Worktree lifecycle scripts" onClose={() => setScriptsOpen(false)} wide>
          <div className="stack">
            <div className="script-context">
              <strong>Preview context</strong>
              <code>KITH_PROJECT_PATH</code>
              <code>KITH_PROJECT_NAME</code>
              <code>KITH_WORKTREE_PATH</code>
              <code>KITH_TASK_ID</code>
              <code>KITH_TASK_TITLE</code>
              <code>KITH_TASK_STATUS</code>
              <code>KITH_BRANCH</code>
              <code>KITH_LIFECYCLE_PHASE</code>
              <p className="muted small">
                Scripts run with bash from the worktree root. A non-zero exit stops setup or
                cleanup.
              </p>
            </div>
            <Field label="After worktree creation">
              <textarea
                rows={7}
                value={setupScript}
                onChange={(event) => setSetupScript(event.target.value)}
                placeholder="pnpm install"
                spellCheck={false}
              />
            </Field>
            <Field label="Before worktree removal">
              <textarea
                rows={7}
                value={cleanupScript}
                onChange={(event) => setCleanupScript(event.target.value)}
                placeholder="docker compose down"
                spellCheck={false}
              />
            </Field>
            <div className="row end">
              <button type="button" className="ghost" onClick={() => setScriptsOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await api.updateProject(project.id, {
                      worktreeSetupScript: setupScript.trim() || null,
                      worktreeCleanupScript: cleanupScript.trim() || null,
                    });
                    setScriptsOpen(false);
                    setNotice("Lifecycle scripts saved.");
                  })
                }
              >
                Save scripts
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

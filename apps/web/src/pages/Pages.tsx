import type { Page, Project } from "@kith/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage, type PageListItem, pagePreviewUrl } from "../api.js";
import { DraftCard } from "../components/DraftNotice.js";
import { PageHeader } from "../components/PageHeader.js";
import type { DraftSummary } from "../draftSignal.js";
import { relativeTime } from "../readable.js";
import type { PageProps } from "../types.js";
import { EmptyState, ErrorText, Modal, Panel } from "../ui.js";

/** A task page's card line: the task that made it, or that it is gone; null for other pages. */
export function taskLine(page: Pick<Page, "taskId" | "taskTitle" | "taskDeleted">): string | null {
  if (page.taskId === null) return null;
  return page.taskDeleted || page.taskTitle === null
    ? "from a deleted task"
    : `from task ${page.taskTitle}`;
}

/**
 * The picture of a card's newest version, or the page icon when there is no version yet or the
 * picture does not load.
 */
export function PagePreview({ page }: { page: Pick<PageListItem, "id" | "latestVersion"> }) {
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const version = page.latestVersion ?? null;
  const source = version ? pagePreviewUrl(page.id, version) : null;
  if (source && failedFor !== source) {
    return (
      <img
        className="pages-card-preview"
        src={source}
        alt=""
        loading="lazy"
        onError={() => setFailedFor(source)}
      />
    );
  }
  return (
    <span className="pages-card-icon">
      <PageIcon />
    </span>
  );
}

/** The page icon: a sheet with a folded corner. */
export function PageIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </svg>
  );
}

/**
 * Whether an event reloads the Pages list: a page's change (status, title, script error) or a
 * new version. Chat message flushes do not; the open page follows those itself.
 */
export function listReloads(eventType: string): boolean {
  return eventType === "page.updated" || eventType === "page.version";
}

/** The pages the project filter lets through: "" is every project, "none" No project. */
export function visiblePages(pages: PageListItem[], projectFilter: string): PageListItem[] {
  return pages.filter(
    (page) =>
      projectFilter === "" ||
      (projectFilter === "none" ? page.projectId === null : page.projectId === projectFilter),
  );
}

/** The cards, with the project filter. "" in `projectFilter` means every project. */
export function PagesList({
  pages,
  projects,
  onOpen,
  onDelete,
  now = Date.now(),
}: {
  pages: PageListItem[];
  projects: Project[];
  onOpen: (page: PageListItem) => void;
  onDelete: (page: PageListItem) => void;
  now?: number;
}) {
  const [projectFilter, setProjectFilter] = useState("");
  if (pages.length === 0) return <EmptyState>No pages yet.</EmptyState>;
  const projectName = (id: string | null) =>
    id === null ? "No project" : (projects.find((project) => project.id === id)?.name ?? "Project");
  const shown = visiblePages(pages, projectFilter);
  return (
    <div className="stack">
      <div className="pages-filters">
        <select
          className="pages-project-filter"
          aria-label="Project"
          value={projectFilter}
          onChange={(event) => setProjectFilter(event.target.value)}
        >
          <option value="">All projects</option>
          <option value="none">No project</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </div>
      {shown.length === 0 ? (
        <EmptyState>No pages match these filters.</EmptyState>
      ) : (
        <div className="card-grid">
          {shown.map((page) => (
            <div className="card pages-card" key={page.id}>
              <button type="button" className="pages-card-open" onClick={() => onOpen(page)}>
                <PagePreview page={page} />
                <strong className="pages-card-title">{page.title}</strong>
                <span className="pages-card-meta muted small">
                  <span>
                    {page.latestVersion ? `v${page.latestVersion}` : "No version yet"} ·{" "}
                    {relativeTime(page.updatedAt, now)} · {projectName(page.projectId)}
                  </span>
                  {taskLine(page) ? (
                    <span className="pages-card-task">{taskLine(page)}</span>
                  ) : null}
                  {page.status === "needs_you" ? (
                    <span className="badge badge-warn">Needs you</span>
                  ) : page.status === "working" ? (
                    <span className="badge badge-muted">Working</span>
                  ) : null}
                </span>
              </button>
              <button
                type="button"
                className="ghost small pages-card-delete"
                aria-label={`Delete ${page.title}`}
                onClick={() => onDelete(page)}
              >
                Delete
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PagesPage({
  data,
  navigate,
  revision = 0,
  draft,
  onResumeDraft,
  onDiscardDraft,
}: PageProps & {
  /** Changes when the server reports a page event, so the list loads again. */
  revision?: number;
  /** The New page screen's unfinished draft, shown above the list. */
  draft?: DraftSummary | undefined;
  onResumeDraft?: () => void;
  onDiscardDraft?: () => void;
}) {
  const [pages, setPages] = useState<PageListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState("");
  const [deleting, setDeleting] = useState<PageListItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Only the newest load may show its result: an older one can answer after it.
  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    try {
      const next = await api.pages();
      if (id !== latestLoad.current) return;
      setPages(next);
      setError(null);
    } catch (caught) {
      if (id === latestLoad.current) setError(errorMessage(caught));
    }
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new revision loads the list again
  useEffect(() => {
    void load();
  }, [load, revision]);

  const create = () => {
    const request = ask.trim();
    navigate(request ? { name: "page-new", request } : { name: "page-new" });
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deletePage(deleting.id);
      setDeleting(null);
      await load();
    } catch (caught) {
      setDeleteError(errorMessage(caught));
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="stack">
      <PageHeader
        title="Pages"
        subtitle="Plans, reports, charts and data views you make with Kith. Each one can be revised in Chat and downloaded."
        actions={
          <button type="button" className="primary" onClick={create}>
            New page
          </button>
        }
      />
      {draft && onResumeDraft && onDiscardDraft ? (
        <DraftCard noun="page" draft={draft} onResume={onResumeDraft} onDiscard={onDiscardDraft} />
      ) : null}
      <form
        className="pages-ask"
        onSubmit={(event) => {
          event.preventDefault();
          create();
        }}
      >
        <input
          value={ask}
          onChange={(event) => setAsk(event.target.value)}
          placeholder="What should Kith make?  e.g. “A plan for fine-tuning the email classifier on my GPU”"
          aria-label="What should Kith make?"
        />
      </form>
      <ErrorText error={error} />
      <Panel>
        {pages === null ? (
          error ? null : (
            <p className="muted">Loading pages…</p>
          )
        ) : (
          <PagesList
            pages={pages}
            projects={data.projects}
            onOpen={(page) => navigate({ name: "page", id: page.id })}
            onDelete={(page) => {
              setDeleteError(null);
              setDeleting(page);
            }}
          />
        )}
      </Panel>
      {deleting ? (
        <Modal
          title="Delete this page?"
          onClose={() => {
            if (!deleteBusy) setDeleting(null);
          }}
          dismissible={!deleteBusy}
        >
          <div className="stack">
            <p>
              <strong>{deleting.title}</strong>
            </p>
            <p className="muted">
              This deletes the page, all its versions and its Chat. You can’t undo this.
            </p>
            <ErrorText error={deleteError} />
            <div className="row wrap end">
              <button
                type="button"
                className="ghost"
                disabled={deleteBusy}
                onClick={() => setDeleting(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger-fill"
                disabled={deleteBusy}
                onClick={() => void confirmDelete()}
              >
                {deleteBusy ? "Deleting…" : "Delete page"}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

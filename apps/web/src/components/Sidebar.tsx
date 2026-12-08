import type { Project } from "@kith/contracts";
import type { DraftSummary } from "../draftSignal.js";
import type { TaskDraftSummary } from "../taskDraft.js";
import type { Navigate, View } from "../types.js";
import { SidebarDraft } from "./DraftNotice.js";

const NAV = [
  { id: "dashboard", label: "Dashboard", icon: "grid" },
  { id: "projects", label: "Projects", icon: "folder" },
  { id: "tasks", label: "Tasks", icon: "list" },
  { id: "pages", label: "Pages", icon: "page" },
  { id: "workflows", label: "Workflows", icon: "flow" },
  { id: "skills", label: "Skills", icon: "spark" },
  { id: "usage", label: "Usage", icon: "pulse" },
  { id: "settings", label: "Settings", icon: "sliders" },
] as const;

function NavIcon({ name }: { name: string }) {
  const common = {
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (name) {
    case "grid":
      return (
        <svg {...common}>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common}>
          <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
      );
    case "list":
      return (
        <svg {...common}>
          <path d="M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01" />
        </svg>
      );
    case "page":
      return (
        <svg {...common}>
          <path d="M6 3h8l4 4v14H6z" />
          <path d="M14 3v4h4M9 12h6M9 16h4" />
        </svg>
      );
    case "flow":
      return (
        <svg {...common}>
          <rect x="2.5" y="9.5" width="5" height="5" rx="1.2" />
          <rect x="16.5" y="3.5" width="5" height="5" rx="1.2" />
          <rect x="16.5" y="15.5" width="5" height="5" rx="1.2" />
          <path d="M7.5 12h3.5M11 12V6h5.5M11 12v6h5.5" />
        </svg>
      );
    case "spark":
      return (
        <svg {...common}>
          <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
          <path d="M19 15.5 20 18l2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z" />
        </svg>
      );
    case "pulse":
      return (
        <svg {...common}>
          <path d="M3 12h4l2-6 4 12 2-6h6" />
        </svg>
      );
    case "sliders":
      return (
        <svg {...common}>
          <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="8" cy="17" r="2" />
        </svg>
      );
    default:
      return null;
  }
}

export function Sidebar({
  view,
  navigate,
  projects,
  draft,
  onResumeDraft,
  pageDraft,
  onResumePageDraft,
  runningWorkflows = 0,
  connected,
  collapsed,
  mobileOpen,
  onToggleCollapsed,
  onCloseMobile,
}: {
  view: View;
  navigate: Navigate;
  projects: Project[];
  draft?: TaskDraftSummary;
  onResumeDraft: (projectId: string) => void;
  /** The New page screen's unfinished draft, marked next to Pages. */
  pageDraft?: DraftSummary | undefined;
  onResumePageDraft?: () => void;
  /** How many workflows are running, shown next to Workflows. */
  runningWorkflows?: number;
  connected: boolean;
  collapsed: boolean;
  mobileOpen: boolean;
  onToggleCollapsed: () => void;
  onCloseMobile: () => void;
}) {
  const active = (id: string) =>
    id === "projects"
      ? view.name === "projects" || view.name === "project"
      : id === "tasks"
        ? view.name === "tasks" || view.name === "task"
        : id === "pages"
          ? view.name === "pages" || view.name === "page-new" || view.name === "page"
          : view.name === id;
  const go = (next: View) => {
    navigate(next);
    onCloseMobile();
  };
  return (
    <aside
      className={`sidebar ${collapsed ? "collapsed" : ""} ${mobileOpen ? "mobile-open" : ""}`}
      aria-label="Main navigation"
    >
      <div className="sidebar-brand">
        <button type="button" className="brand" onClick={() => go({ name: "dashboard" })}>
          <span className="brand-mark">K</span>
          <span className="sidebar-label">Kith Crew</span>
        </button>
        <button
          type="button"
          className="sidebar-close ghost"
          onClick={onCloseMobile}
          aria-label="Close navigation"
        >
          ✕
        </button>
      </div>

      <nav className="sidebar-nav" aria-label="Primary">
        {NAV.map((item) => (
          <div className="sidebar-nav-row" key={item.id}>
            <button
              type="button"
              className={active(item.id) ? "active" : ""}
              title={item.label}
              aria-current={active(item.id) ? "page" : undefined}
              onClick={() => go({ name: item.id } as View)}
            >
              <NavIcon name={item.icon} />
              <span className="sidebar-label">{item.label}</span>
              {item.id === "workflows" && runningWorkflows > 0 ? (
                <span
                  className="sidebar-count"
                  title={`${runningWorkflows} workflow${runningWorkflows === 1 ? "" : "s"} running`}
                >
                  {runningWorkflows}
                </span>
              ) : null}
            </button>
            {item.id === "tasks" && draft ? (
              <SidebarDraft
                noun="task"
                draft={{ title: draft.title, where: draft.projectName }}
                onResume={() => onResumeDraft(draft.projectId)}
              />
            ) : null}
            {item.id === "pages" && pageDraft && onResumePageDraft ? (
              <SidebarDraft noun="page" draft={pageDraft} onResume={onResumePageDraft} />
            ) : null}
          </div>
        ))}
      </nav>

      <div className="sidebar-projects">
        <div className="sidebar-section-title">
          <span className="sidebar-label">Projects</span>
        </div>
        <div className="sidebar-project-list">
          {projects.slice(0, 6).map((project) => (
            <button
              key={project.id}
              type="button"
              className={view.name === "project" && view.id === project.id ? "active" : ""}
              title={project.name}
              onClick={() => go({ name: "project", id: project.id })}
            >
              <NavIcon name="folder" />
              <span className="sidebar-label">{project.name}</span>
            </button>
          ))}
          {projects.length === 0 ? (
            <p className="sidebar-label muted small">No projects yet</p>
          ) : null}
        </div>
      </div>

      <div className="sidebar-footer">
        <div className="sidebar-status">
          <span className={connected ? "dot ok" : "dot danger"} />
          <span className="sidebar-label muted small">{connected ? "Live" : "Offline"}</span>
        </div>
      </div>
      <button
        type="button"
        className="sidebar-collapse"
        onClick={onToggleCollapsed}
        title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      >
        {collapsed ? "›" : "‹"}
      </button>
    </aside>
  );
}

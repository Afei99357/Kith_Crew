import type { RuntimeName } from "@kith/contracts";

export function UiIcon({
  name,
  size = 18,
  className,
}: {
  name:
    | "overview"
    | "tasks"
    | "agents"
    | "config"
    | "webhooks"
    | "skills"
    | "settings"
    | "folder"
    | "plus"
    | "trash"
    | "layers"
    | "refresh"
    | "worktree"
    | "play"
    | "eye"
    | "copy"
    | "open"
    | "code"
    | "file"
    | "draft"
    | "chat"
    | "warning"
    | "chip"
    | "shield"
    | "key"
    | "terminal"
    | "search"
    | "chevron";
  size?: number;
  className?: string;
}) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    className,
  };
  switch (name) {
    case "draft":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6" />
          <path d="m17 4 3 3-8 8-4 1 1-4z" />
        </svg>
      );
    case "overview":
      return (
        <svg {...common} aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case "tasks":
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="m8.5 12 2.4 2.4 4.8-5" />
        </svg>
      );
    case "agents":
      return (
        <svg {...common} aria-hidden="true">
          <rect x="5" y="7" width="14" height="12" rx="3" />
          <path d="M12 3v4M9 12h.01M15 12h.01M9 16h6" />
        </svg>
      );
    case "config":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="8" cy="17" r="2" />
        </svg>
      );
    case "webhooks":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M8 12a4 4 0 1 1 4 4H9" />
          <path d="M16 12a4 4 0 1 1-4-4h3" />
          <circle cx="6" cy="18" r="2" />
          <circle cx="18" cy="6" r="2" />
        </svg>
      );
    case "skills":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
          <path d="M19 15.5 20 18l2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
      );
    case "plus":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" />
        </svg>
      );
    case "chip":
      return (
        <svg {...common} aria-hidden="true">
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="1" />
          <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
        </svg>
      );
    case "layers":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m12 3 9 5-9 5-9-5z" />
          <path d="m3 12 9 5 9-5M3 16l9 5 9-5" />
        </svg>
      );
    case "worktree":
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="6" cy="5" r="2" />
          <circle cx="6" cy="19" r="2" />
          <circle cx="18" cy="8" r="2" />
          <path d="M6 7v10M8 5h4a4 4 0 0 1 4 4v.5M18 10v2a4 4 0 0 1-4 4H8" />
        </svg>
      );
    case "play":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m9 7 8 5-8 5z" />
        </svg>
      );
    case "eye":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
      );
    case "code":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />
        </svg>
      );
    case "file":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M6 3h8l4 4v14H6z" />
          <path d="M14 3v5h5" />
        </svg>
      );
    case "search":
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4.5 4.5" />
        </svg>
      );
    case "shield":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m12 3 8 3v5c0 4.8-3.3 8-8 10-4.7-2-8-5.2-8-10V6z" />
        </svg>
      );
    case "key":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M14 4a5 5 0 1 1 1.4 9.8L8 21H3v-5l7.2-7.2A5 5 0 0 1 14 4Z" />
          <circle cx="15" cy="9" r="1" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m4 6 6 6-6 6m9 0h7" />
        </svg>
      );
    case "warning":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M12 3 2.6 20h18.8z" />
          <path d="M12 9v5M12 17h.01" />
        </svg>
      );
    case "chat":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M4 5h16v11H9l-5 4z" />
        </svg>
      );
    case "open":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M14 4h6v6M20 4l-9 9" />
          <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
        </svg>
      );
    case "copy":
      return (
        <svg {...common} aria-hidden="true">
          <rect x="8" y="8" width="11" height="11" rx="2" />
          <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
        </svg>
      );
    case "refresh":
      return (
        <svg {...common} aria-hidden="true">
          <path d="M20 6v5h-5M4 18v-5h5" />
          <path d="M18.4 10a7 7 0 0 0-11.8-3.5L4 9M5.6 14a7 7 0 0 0 11.8 3.5L20 15" />
        </svg>
      );
    case "chevron":
      return (
        <svg {...common} aria-hidden="true">
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
  }
}

export function ProviderLogo({ runtime, size = 32 }: { runtime: RuntimeName; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 32 32",
    "aria-hidden": true,
    className: `provider-logo-svg provider-logo-${runtime}`,
  };
  switch (runtime) {
    case "codex":
      return (
        <svg {...common} aria-hidden="true">
          <g fill="none" stroke="currentColor" strokeWidth="1.7">
            <ellipse cx="16" cy="16" rx="10" ry="4.2" transform="rotate(0 16 16)" />
            <ellipse cx="16" cy="16" rx="10" ry="4.2" transform="rotate(60 16 16)" />
            <ellipse cx="16" cy="16" rx="10" ry="4.2" transform="rotate(120 16 16)" />
          </g>
          <circle cx="16" cy="16" r="2.2" fill="currentColor" />
        </svg>
      );
    case "opencode":
      return (
        <svg {...common} aria-hidden="true">
          <path
            d="M12 8 5 16l7 8M20 8l7 8-7 8M18 5l-4 22"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "claude":
      return (
        <svg {...common} aria-hidden="true">
          <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
            <path d="M16 4v24M4 16h24M7.5 7.5l17 17M24.5 7.5l-17 17" />
          </g>
        </svg>
      );
    case "cursor":
      return (
        <svg {...common} aria-hidden="true">
          <path
            d="m16 3 11 6.5v13L16 29 5 22.5v-13z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path d="m16 8 7 4.2v8.4L16 25l-7-4.4v-8.4z" fill="currentColor" opacity=".8" />
        </svg>
      );
    case "pi":
      return (
        <svg {...common} aria-hidden="true">
          <rect x="4" y="4" width="24" height="24" rx="6" fill="currentColor" />
          <path
            d="M11 21 15 11h2l4 10M12.5 17h7"
            fill="none"
            stroke="#141925"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );
    case "copilot":
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="16" cy="16" r="12" fill="currentColor" />
          <path
            d="M10 14c1-4 11-4 12 0M9 18c2 5 12 5 14 0"
            fill="none"
            stroke="#141925"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle cx="13" cy="17" r="1" fill="#141925" />
          <circle cx="19" cy="17" r="1" fill="#141925" />
        </svg>
      );
    case "antigravity":
      return (
        <svg {...common} aria-hidden="true">
          <ellipse
            cx="16"
            cy="16"
            rx="12"
            ry="5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            transform="rotate(-30 16 16)"
          />
          <circle cx="16" cy="16" r="4.5" fill="currentColor" />
        </svg>
      );
  }
}

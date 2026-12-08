import type { ReactNode } from "react";

export interface TabItem<T extends string> {
  id: T;
  label: string;
  badge?: string | number | null;
  icon?: ReactNode;
}

export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
  ariaLabel,
  className = "",
}: {
  tabs: readonly TabItem<T>[];
  active: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div className={`tabs app-tabs ${className}`} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={active === tab.id}
          className={active === tab.id ? "active" : ""}
          onClick={() => onChange(tab.id)}
        >
          {tab.icon ? <span className="tab-icon">{tab.icon}</span> : null}
          {tab.label}
          {tab.badge !== undefined && tab.badge !== null && tab.badge !== "" ? (
            <span className="tab-badge">{tab.badge}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

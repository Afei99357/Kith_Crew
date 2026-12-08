import type { ReactNode } from "react";

export function PageHeader({
  title,
  subtitle,
  actions,
  breadcrumb,
  icon,
  className = "",
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  breadcrumb?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`page-header ${className}`}>
      <div className="page-header-main">
        {icon ? <span className="page-header-icon">{icon}</span> : null}
        <div className="page-header-text">
          {breadcrumb ? <div className="breadcrumb">{breadcrumb}</div> : null}
          <h1>{title}</h1>
          {subtitle ? <p className="muted">{subtitle}</p> : null}
        </div>
      </div>
      {actions ? <div className="row wrap page-header-actions">{actions}</div> : null}
    </header>
  );
}

import type { ReactNode } from "react";
import { UiIcon } from "./Icons.js";

/** A collapsed-by-default block in a provider card: a title, a one-line summary and a chevron. */
export function ProviderDisclosure({
  title,
  summary,
  icon,
  children,
}: {
  title: string;
  summary?: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="provider-disclosure">
      <summary>
        {icon ? <span className="pv-collapse-icon">{icon}</span> : null}
        <span className="pv-collapse-text">
          <span className="pv-collapse-title">{title}</span>
          {summary ? <span className="pv-collapse-summary">{summary}</span> : null}
        </span>
        <UiIcon name="chevron" size={16} />
      </summary>
      <div className="provider-disclosure-body">{children}</div>
    </details>
  );
}

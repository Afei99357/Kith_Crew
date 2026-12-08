import type { RuntimeName } from "@kith/contracts";
import type { ReactNode } from "react";
import { CodeSnippet } from "./CodeSnippet.js";
import { ProviderLogo, UiIcon } from "./Icons.js";

/**
 * One provider in Settings → Providers and in a project's Agents → Providers: the same header
 * (logo, name, state, details, switch, chevron) and the same full-width body on both pages.
 */
export function ProviderCard({
  runtime,
  label,
  preview,
  state,
  detail,
  toggle,
  expanded,
  onExpand,
  off,
  notes,
  children,
}: {
  runtime: RuntimeName;
  label: string;
  preview?: boolean;
  state: { label: string; className: string };
  detail: ReactNode;
  toggle: {
    label: string;
    checked: boolean;
    disabled: boolean;
    onChange: (on: boolean) => void;
  };
  expanded: boolean;
  onExpand: (open: boolean) => void;
  off?: boolean;
  /** Lines under the header's details (login, holds), shown whether or not it is expanded. */
  notes?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={`pv-card${expanded ? " expanded" : ""}${off ? " is-off" : ""}`}>
      <div className="pv-head">
        <ProviderLogo runtime={runtime} />
        <div className="pv-head-main">
          <div className="pv-head-title">
            <strong>{label}</strong>
            {preview ? (
              <span
                className="badge badge-muted"
                title="Runs through a generic adapter not yet verified against the live CLI"
              >
                Preview
              </span>
            ) : null}
            <span className={`badge ${state.className}`}>{state.label}</span>
          </div>
          <div className="pv-head-detail muted small">{detail}</div>
          {notes}
        </div>
        <div className="pv-head-actions">
          <label className="switch" title={toggle.label}>
            <input
              type="checkbox"
              aria-label={toggle.label}
              checked={toggle.checked}
              disabled={toggle.disabled}
              onChange={(event) => toggle.onChange(event.target.checked)}
            />
            <span className="switch-track" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
          </label>
          <button
            type="button"
            className="ghost icon-button pv-chevron"
            aria-label={`${expanded ? "Collapse" : "Expand"} ${label}`}
            aria-expanded={expanded}
            onClick={() => onExpand(!expanded)}
          >
            <UiIcon name="chevron" size={16} />
          </button>
        </div>
      </div>
      {expanded && children ? <div className="pv-body">{children}</div> : null}
    </div>
  );
}

/** Agent defaults on the left, Available models on the right. */
export function ProviderConfigGrid({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className="pv-config">
      <section className="pv-col">
        <h4 className="pv-title">Agent defaults</h4>
        <div className="pv-fields">{left}</div>
      </section>
      <section className="pv-col">{right}</section>
    </div>
  );
}

/** A titled block in a provider card's body, with an optional action at the top right. */
export function ProviderSection({
  title,
  subtitle,
  action,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="pv-section">
      <div className="pv-section-head">
        <h4 className="pv-title">{title}</h4>
        {action}
      </div>
      {subtitle ? <p className="pv-sub">{subtitle}</p> : null}
      {children}
    </section>
  );
}

export function ProviderInstallHint({ hint }: { hint: string }) {
  if (hint.startsWith("https://")) return <a href={hint}>Installation instructions</a>;
  if (/^(npm|curl) /.test(hint)) return <CodeSnippet title="Install command" text={hint} />;
  return hint;
}

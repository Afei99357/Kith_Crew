import { type ReactNode, useId } from "react";

/** One decision in the review bar. `tip` explains it on hover and keyboard focus. */
export interface ReviewDecision {
  label: string;
  tip: string;
  disabled?: boolean;
  /** Why the decision is unavailable right now; shown instead of the tip's title. */
  blockedReason?: string;
  onClick: () => void;
}

/** A button with a hover/focus tip: a native title plus a tooltip linked by aria-describedby. */
export function TipButton({
  decision,
  className,
}: {
  decision: ReviewDecision;
  className?: string;
}) {
  const id = useId();
  const tip = decision.blockedReason ?? decision.tip;
  return (
    <span className="review-tip" title={tip}>
      <button
        type="button"
        className={className}
        disabled={decision.disabled}
        aria-describedby={id}
        onClick={decision.onClick}
      >
        {decision.label}
      </button>
      <span role="tooltip" id={id} className="review-tip-text">
        {tip}
      </span>
    </span>
  );
}

/**
 * The task's review decision bar: a one-line headline and a meta line on the left, every
 * decision on the right in a fixed order (Discard · Request changes │ secondary · primary).
 */
export function ReviewDecisionBar({
  headline,
  meta,
  discard,
  requestChanges,
  secondary,
  primary,
  beforePrimary,
}: {
  headline: ReactNode;
  meta: ReactNode;
  discard?: ReviewDecision | null;
  requestChanges?: ReviewDecision | null;
  secondary?: ReviewDecision | null;
  primary?: ReviewDecision | null;
  /** Extra control shown just before the primary decision (e.g. a commit-message field). */
  beforePrimary?: ReactNode;
}) {
  const left = Boolean(discard || requestChanges);
  const right = Boolean(secondary || primary || beforePrimary);
  return (
    <div className="review-bar">
      <div className="review-bar-summary">
        <div className="review-bar-headline">{headline}</div>
        <div className="review-bar-meta">{meta}</div>
      </div>
      {left || right ? (
        <div className="review-bar-actions">
          {discard ? <TipButton decision={discard} className="danger ghost" /> : null}
          {requestChanges ? <TipButton decision={requestChanges} /> : null}
          {left && right ? <span className="review-bar-separator" aria-hidden="true" /> : null}
          {secondary ? <TipButton decision={secondary} className="link small" /> : null}
          {beforePrimary}
          {primary ? <TipButton decision={primary} className="primary" /> : null}
        </div>
      ) : null}
    </div>
  );
}

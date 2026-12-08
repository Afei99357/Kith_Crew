import type { NewTaskStep } from "./steps.js";

const STEPS: { step: NewTaskStep; label: string }[] = [
  { step: 1, label: "1 · Describe" },
  { step: 2, label: "2 · How it runs" },
  { step: 3, label: "3 · Review" },
];

/** "1 · Describe — 2 · How it runs — 3 · Review"; done steps show ✓ and can be reopened. */
export function StepBar({
  step,
  done,
  ok,
  onGo,
}: {
  step: NewTaskStep;
  done: (step: NewTaskStep) => boolean;
  /** Whether the required fields are filled, so later steps can be skipped to. */
  ok: boolean;
  onGo: (step: NewTaskStep) => void;
}) {
  return (
    <nav className="step-bar" aria-label="New task steps">
      {STEPS.map((entry) => {
        const isDone = done(entry.step);
        const current = entry.step === step;
        return (
          <button
            key={entry.step}
            type="button"
            className={`step-bar-step${current ? " current" : ""}${isDone ? " done" : ""}`}
            aria-current={current ? "step" : undefined}
            disabled={!current && !isDone && entry.step > step && !ok}
            onClick={() => onGo(entry.step)}
          >
            {entry.label}
            {isDone ? " ✓" : ""}
          </button>
        );
      })}
    </nav>
  );
}

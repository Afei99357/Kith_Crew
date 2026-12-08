import { UiIcon } from "./Icons.js";

type Action = {
  label: string;
  disabled?: boolean | undefined;
  title?: string | undefined;
  run(): void;
};

export function PriorityActions({
  up,
  down,
  remove,
}: {
  up: Action;
  down: Action;
  remove: Action;
}) {
  return (
    <span className="helper-row-actions">
      {[
        { ...up, key: "up" },
        { ...down, key: "down" },
        { ...remove, key: "remove" },
      ].map(({ key, label, title, disabled, run }) => (
        <button
          key={key}
          type="button"
          className={`ghost helper-row-button${key === "remove" ? " priority-remove" : ""}`}
          aria-label={label}
          title={title ?? label}
          disabled={disabled}
          onClick={run}
        >
          {key === "remove" ? (
            <UiIcon name="trash" size={15} />
          ) : (
            <span aria-hidden="true">{key === "up" ? "↑" : "↓"}</span>
          )}
        </button>
      ))}
    </span>
  );
}

import type { ModelOption } from "@kith/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

/**
 * Where a model comes from, for grouping long lists. OpenCode names models "Source/Model"
 * (e.g. "OpenRouter/Claude Haiku 5.5"); other providers have one source.
 */
export function modelSource(model: ModelOption): { group: string; name: string } {
  const slash = model.displayName.indexOf("/");
  return slash > 0
    ? { group: model.displayName.slice(0, slash), name: model.displayName.slice(slash + 1) }
    : { group: model.provider, name: model.displayName };
}

export function groupModels<T extends ModelOption>(models: T[]) {
  const groups = new Map<string, Array<{ model: T; name: string }>>();
  for (const model of models) {
    const { group, name } = modelSource(model);
    groups.set(group, [...(groups.get(group) ?? []), { model, name }]);
  }
  return [...groups.entries()].map(([group, items]) => ({ group, items }));
}

export interface PickerOption {
  value: string;
  label: string;
  group?: string;
  /** Shown but not choosable, e.g. Runtime default while a model list applies. */
  disabled?: boolean;
}

/** A select that stays usable with hundreds of options: type to filter, grouped by source. */
export function SearchableSelect({
  label,
  value,
  options,
  disabled,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  options: PickerOption[];
  disabled?: boolean | undefined;
  /** Shown when the value matches no option, e.g. a required choice not made yet. */
  placeholder?: string | undefined;
  onChange(value: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const current = options.find((option) => option.value === value);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((option) =>
      `${option.group ?? ""} ${option.label}`.toLowerCase().includes(q),
    );
  }, [options, query]);
  const shown = matches.slice(0, 200);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const choose = (option: PickerOption | undefined) => {
    if (!option || option.disabled) return;
    onChange(option.value);
    setOpen(false);
    setQuery("");
  };
  return (
    <div className="search-select" ref={root}>
      <button
        type="button"
        className="search-select-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          setOpen(!open);
          setActive(0);
        }}
      >
        <span className={`search-select-value${current ? "" : " placeholder"}`}>
          {current
            ? current.group
              ? `${current.group} / ${current.label}`
              : current.label
            : (placeholder ?? "")}
        </span>
        <span aria-hidden="true">▾</span>
      </button>
      {open ? (
        <div className="search-select-pop">
          <input
            // biome-ignore lint/a11y/noAutofocus: the list opened to be searched
            autoFocus
            aria-label={`Search ${label.toLowerCase()}`}
            placeholder="Search models"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive(Math.min(active + 1, shown.length - 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive(Math.max(active - 1, 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(shown[active]);
              } else if (event.key === "Escape") setOpen(false);
            }}
          />
          <div className="search-select-list" role="listbox" aria-label={label}>
            {shown.map((option, index) => (
              <div key={option.value}>
                {option.group !== undefined && option.group !== shown[index - 1]?.group ? (
                  <div className="search-select-group">{option.group}</div>
                ) : null}
                <div
                  role="option"
                  tabIndex={-1}
                  aria-selected={option.value === value}
                  aria-disabled={option.disabled || undefined}
                  className={`search-select-option${index === active ? " active" : ""}${option.disabled ? " disabled" : ""}`}
                  onMouseEnter={() => setActive(index)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    choose(option);
                  }}
                >
                  {option.label}
                </div>
              </div>
            ))}
            {!shown.length ? <div className="search-select-empty">No matching models</div> : null}
            {matches.length > shown.length ? (
              <div className="search-select-empty">
                {matches.length - shown.length} more — keep typing to narrow
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

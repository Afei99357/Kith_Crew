import { useEffect, useState } from "react";
import { parseLimit } from "../loginHolds.js";

/** A small whole-number box that saves on blur or Enter; empty means "no value". */
export function LimitInput({
  value,
  min = 1,
  max = 16,
  placeholder,
  disabled,
  allowEmpty,
  label,
  onCommit,
}: {
  value: number | null;
  min?: number;
  max?: number;
  placeholder?: string;
  disabled?: boolean;
  allowEmpty: boolean;
  label: string;
  onCommit: (value: number | null) => void;
}) {
  const shown = value === null ? "" : String(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const parsed = parseLimit(text, min, max);
    if (parsed === undefined || (parsed === null && !allowEmpty)) {
      setText(shown);
      return;
    }
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <input
      className="limit-input"
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      aria-label={label}
      placeholder={placeholder}
      disabled={disabled}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

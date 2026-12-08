import type { ReactNode } from "react";
import { formatApproach } from "../approachFormat.js";

function keyed<T>(values: T[], content: (value: T) => string): Array<{ value: T; key: string }> {
  const occurrences = new Map<string, number>();
  return values.map((value) => {
    const base = content(value);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return { value, key: `${base}:${occurrence}` };
  });
}
function inline(text: string): ReactNode[] {
  return keyed(text.split(/(`[^`\n]+`)/g), (part) => part).map(({ value: part, key }) =>
    part.startsWith("`") && part.endsWith("`") ? <code key={key}>{part.slice(1, -1)}</code> : part,
  );
}
export function ApproachContent({ text }: { text: string }) {
  return (
    <div className="lead-approach">
      {keyed(formatApproach(text), (block) => JSON.stringify(block)).map(
        ({ value: block, key }) => {
          if (block.kind === "heading") return <h3 key={key}>{inline(block.text)}</h3>;
          if (block.kind === "steps")
            return (
              <ol key={key}>
                {keyed(block.items, (item) => `${item.number}:${item.text}`).map(
                  ({ value: item, key: itemKey }) => (
                    <li key={itemKey} value={item.number}>
                      {inline(item.text)}
                    </li>
                  ),
                )}
              </ol>
            );
          return <p key={key}>{inline(block.text)}</p>;
        },
      )}
    </div>
  );
}

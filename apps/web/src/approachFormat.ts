export type ApproachBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "steps"; items: Array<{ number: number; text: string }> };

/** Presentation only: keep words/order intact; never infer execution state. */
export function formatApproach(text: string): ApproachBlock[] {
  const blocks: ApproachBlock[] = [];
  const lines = text
    .replace(/\r\n/g, "\n")
    .replace(
      /\s+(?=(?:Proposal|Verification|Scope|Constraints|Summary|Steps|Approach|Dependencies):\s)/g,
      "\n\n",
    )
    .replace(/\s+(?=\(\d+\)\s)/g, "\n")
    .split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const heading =
      /^(?:#{1,4}\s+(.+)|((?:Proposal|Verification|Scope|Constraints|Summary|Steps|Approach|Dependencies)):\s*(.*))$/i.exec(
        line,
      );
    if (heading) {
      blocks.push({ kind: "heading", text: heading[1] ?? heading[2]! });
      if (heading[3]) blocks.push({ kind: "paragraph", text: heading[3] });
      continue;
    }
    const step = /^(?:\((\d+)\)|(\d+)[.)])\s+(.+)$/.exec(line);
    if (step) {
      const item = { number: Number(step[1] ?? step[2]), text: step[3]! };
      const previous = blocks.at(-1);
      if (previous?.kind === "steps") previous.items.push(item);
      else blocks.push({ kind: "steps", items: [item] });
    } else blocks.push({ kind: "paragraph", text: line });
  }
  return blocks;
}

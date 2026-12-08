import type { PageDiffPart } from "@kith/contracts";

export type DiffPart = PageDiffPart;

/** Past this many token pairs, or this many tokens on one side, the whole text is shown as replaced. */
export const DIFF_MAX_CELLS = 4_000_000;
export const DIFF_MAX_TOKENS = 20_000;

/** Words and runs of whitespace, so the text can be rebuilt exactly. */
function tokens(text: string): string[] {
  return text.match(/\s+|\S+/g) ?? [];
}

function push(parts: DiffPart[], op: DiffPart["op"], text: string): void {
  const last = parts.at(-1);
  if (last && last.op === op) last.text += text;
  else parts.push({ op, text });
}

/**
 * A word-level diff of two texts (longest common subsequence), with the common start and end
 * taken off first. Joining the `same` and `del` parts gives `a`; `same` and `add` gives `b`.
 * Past the cap the result is one `del` of `a` and one `add` of `b`, and `cut` is true.
 */
export function diffWords(
  a: string,
  b: string,
  /** Token pairs left to spend over several diffs; this one takes its share. */
  budget?: { cells: number },
): { parts: DiffPart[]; cut: boolean } {
  const x = tokens(a);
  const y = tokens(b);
  if (
    x.length > DIFF_MAX_TOKENS ||
    y.length > DIFF_MAX_TOKENS ||
    x.length * y.length > DIFF_MAX_CELLS ||
    (budget && x.length * y.length > budget.cells)
  ) {
    const parts: DiffPart[] = [];
    if (a) parts.push({ op: "del", text: a });
    if (b) parts.push({ op: "add", text: b });
    return { parts, cut: true };
  }
  if (budget) budget.cells -= x.length * y.length;
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--;
    endY--;
  }
  const parts: DiffPart[] = [];
  push(parts, "same", x.slice(0, start).join(""));
  const n = endX - start;
  const m = endY - start;
  // lcs[i][j]: the longest common run of x[start+i..] and y[start+j..].
  const width = m + 1;
  const lcs = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        x[start + i] === y[start + j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[start + i] === y[start + j]) {
      push(parts, "same", x[start + i]!);
      i++;
      j++;
    } else if (j >= m || (i < n && lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) {
      push(parts, "del", x[start + i]!);
      i++;
    } else {
      push(parts, "add", y[start + j]!);
      j++;
    }
  }
  push(parts, "same", x.slice(endX).join(""));
  return { parts: parts.filter((part) => part.text !== ""), cut: false };
}

export function wordDiff(a: string, b: string): DiffPart[] {
  return diffWords(a, b).parts;
}

/** A ring's share and whether it needs attention: over 90% turns amber, with a word to say why. */
export function ringState(used: number, total: number): { percent: number; warn: boolean } {
  const percent = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
  return { percent, warn: percent > 90 };
}

const GiB = 1024 ** 3;
/** Swap in use beyond 1 GiB means memory is running short. */
export function swapWarn(usedBytes: number): boolean {
  return usedBytes > GiB;
}

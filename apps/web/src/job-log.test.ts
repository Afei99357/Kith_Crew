import { describe, expect, it } from "vitest";
import { keepRecent } from "./components/JobsList.js";

describe("the job log box", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  it("keeps the recent lines of a long log, from a line's start, with the right place in the file", () => {
    const line = (i: number) => `step ${i} loss é0.${i}\n`;
    let log = { text: "", start: 0, end: 0 };
    for (let chunk = 0; chunk < 40; chunk++) {
      const text = Array.from({ length: 1000 }, (_, i) => line(chunk * 1000 + i)).join("");
      log = keepRecent(log, { text, end: log.end + bytes(text) }, true);
    }
    expect(log.text.length).toBeLessThanOrEqual(300_000);
    expect(log.text.startsWith("step ")).toBe(true);
    expect(log.text.endsWith(line(39_999))).toBe(true);
    // Scrolling up asks the server for what comes before `start`: it must be the kept text's.
    expect(log.start).toBe(log.end - bytes(log.text));
  });

  it("holds more while you read further up, and a short log whole", () => {
    const text = `${"x".repeat(99)}\n`;
    let log = { text: "", start: 0, end: 0 };
    for (let i = 0; i < 5000; i++) log = keepRecent(log, { text, end: log.end + 100 }, false);
    expect(log.text.length).toBe(500_000);
    expect(log.start).toBe(0);
  });
});

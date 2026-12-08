import { describe, expect, it } from "vitest";
import {
  duration,
  firstSentence,
  hasMore,
  outputTail,
  paragraphs,
  thinkingText,
} from "./readable.js";

describe("readable text", () => {
  it("takes the first sentence of the first line", () => {
    expect(firstSentence("The CLI accepts --json. One change is needed.\nMore.")).toBe(
      "The CLI accepts --json.",
    );
    expect(firstSentence("**Summary**\nrest")).toBe("Summary");
    expect(firstSentence("a".repeat(300), 50)).toHaveLength(50);
  });

  it("knows when there is more than the first sentence", () => {
    expect(hasMore("Only one sentence.")).toBe(false);
    expect(hasMore("One. Two.")).toBe(true);
  });

  it("splits long run-on paragraphs every two sentences", () => {
    const long = `${"A long sentence that keeps going on. ".repeat(4)}End.`;
    expect(paragraphs(long, 50)).toHaveLength(3);
    expect(paragraphs("Short.\n\nAlso short.")).toEqual(["Short.", "Also short."]);
  });

  it("keeps the last lines of output and formats durations", () => {
    expect(outputTail("1\n2\n3\n", "4\n", 2)).toBe("3\n4");
    expect(duration(2100)).toBe("2.1 s");
    expect(duration(180_000)).toBe("3 min");
  });
});

describe("thinkingText", () => {
  it("puts each joined Codex thinking title on its own line", () => {
    expect(
      thinkingText(
        "**Designing facility-scoped instance****Defining observation ordering****Designing PG lease SQL**",
      ),
    ).toBe(
      "Designing facility-scoped instance\n\nDefining observation ordering\n\nDesigning PG lease SQL",
    );
  });
  it("keeps the text under a title", () => {
    expect(thinkingText("**Planning**\nRead the schema first.**Testing**\nRun cargo test.")).toBe(
      "Planning\nRead the schema first.\n\nTesting\nRun cargo test.",
    );
  });
});

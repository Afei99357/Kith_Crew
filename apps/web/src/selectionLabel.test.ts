import { describe, expect, it } from "vitest";
import { selectionLabel } from "./api.js";

describe("selectionLabel", () => {
  it("names the provider once when the model id already starts with it", () => {
    expect(
      selectionLabel({
        runtime: "opencode",
        profileId: null,
        provider: "opencode-go",
        model: "opencode-go/deepseek-v4.1-flash",
        reasoningEffort: null,
      }),
    ).toBe("opencode / opencode-go/deepseek-v4.1-flash");
  });

  it("adds the provider to a bare model id", () => {
    expect(
      selectionLabel({
        runtime: "claude",
        profileId: null,
        provider: "anthropic",
        model: "haiku",
        reasoningEffort: null,
      }),
    ).toBe("claude / anthropic/haiku");
  });
});

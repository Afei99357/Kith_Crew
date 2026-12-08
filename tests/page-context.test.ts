import { describe, expect, it } from "vitest";
import {
  contextOverflowOf,
  contextTooSmallText,
  estimateTokens,
  formatContextTokens,
  promptTooBig,
} from "../apps/server/src/pages/page-context.js";

describe("the context size of a model", () => {
  it("formats a size as 32.8K", () => {
    expect(formatContextTokens(32768)).toBe("32.8K");
    expect(formatContextTokens(131072)).toBe("131.1K");
    expect(formatContextTokens(200000)).toBe("200K");
    expect(formatContextTokens(900)).toBe("900");
    expect(formatContextTokens(1_000_000)).toBe("1M");
  });

  it("says what is too small, with the size when known", () => {
    expect(contextTooSmallText(32768)).toBe(
      "This model's context (32.8K tokens) is too small for page work. Choose another model below.",
    );
    expect(contextTooSmallText(null)).toBe(
      "This model's context is too small for page work. Choose another model below.",
    );
  });

  it("estimates four characters to a token and refuses above 80% of the window", () => {
    expect(estimateTokens("x".repeat(400))).toBe(100);
    // 32768 * 0.8 = 26214.4 tokens: 104857.6 characters
    expect(promptTooBig(104_000, 32768)).toBe(false);
    expect(promptTooBig(105_000, 32768)).toBe(true);
    // An unknown window never refuses.
    expect(promptTooBig(10_000_000, null)).toBe(false);
  });
});

describe("a context overflow error of each agent", () => {
  it("Codex: its error info, or its own wording", () => {
    expect(
      contextOverflowOf("codex", "Codex turn failed", {
        turn: { error: { codexErrorInfo: "contextWindowExceeded", message: "x" } },
      }),
    ).toBe(true);
    expect(
      contextOverflowOf(
        "codex",
        "Codex ran out of room in the model's context window. Start a new thread.",
        {},
      ),
    ).toBe(true);
  });

  it("Claude Code: prompt is too long", () => {
    expect(
      contextOverflowOf("claude", "Prompt is too long", { subtype: "error_during_execution" }),
    ).toBe(true);
    expect(
      contextOverflowOf("claude", "API Error: 400 prompt_too_long: 210000 tokens > 200000 maximum"),
    ).toBe(true);
  });

  it("OpenCode (ACP): the provider's context errors", () => {
    expect(
      contextOverflowOf(
        "opencode",
        "This model's maximum context length is 32768 tokens. However, your messages resulted in 40001 tokens.",
      ),
    ).toBe(true);
    expect(
      contextOverflowOf("opencode", "Internal error", {
        error: { data: { code: "context_length_exceeded" } },
      }),
    ).toBe(true);
    expect(
      contextOverflowOf(
        "opencode",
        "ContextOverflowError: input exceeds the context window of this model",
      ),
    ).toBe(true);
  });

  it("pi: its overflow wording", () => {
    expect(
      contextOverflowOf("pi", "400 request exceeds the available context size (32768 tokens)"),
    ).toBe(true);
    expect(contextOverflowOf("pi", "Input is too long for requested model")).toBe(true);
    expect(contextOverflowOf("pi", "context length exceeded")).toBe(true);
  });

  it("not other errors", () => {
    expect(contextOverflowOf("codex", "You've hit your usage limit.")).toBe(false);
    expect(contextOverflowOf("pi", "Connection reset")).toBe(false);
    expect(contextOverflowOf("pi", "The page has a long context of its own")).toBe(false);
  });

  it("not the model's prose or a payload's text, only the provider's error", () => {
    // Claude Code's success result is the model's own words.
    expect(
      contextOverflowOf("claude", "I hit a context length exceeded error in my notes.", {
        subtype: "success",
      }),
    ).toBe(false);
    // A Codex payload carries item text; its error is another one.
    expect(
      contextOverflowOf("codex", "Codex turn failed", {
        turn: { error: { codexErrorInfo: "other", message: "boom" } },
        items: [{ text: "the log says context_length_exceeded and context length exceeded" }],
      }),
    ).toBe(false);
    expect(
      contextOverflowOf("opencode", "Internal error", {
        output: "context_length_exceeded",
        error: { code: "rate_limited", message: "context_length_exceeded appeared in a file" },
      }),
    ).toBe(false);
    expect(contextOverflowOf("pi", "Stopped", { stopReason: "context_length_exceeded?" })).toBe(
      false,
    );
  });

  it("not broad phrases", () => {
    expect(contextOverflowOf("pi", "The input is too long to read in one go")).toBe(false);
    expect(contextOverflowOf("pi", "Bedrock: Input is too long for requested model")).toBe(true);
    // An overflow is a code, not words about context and overflow.
    expect(contextOverflowOf("pi", "The context overflow menu is open")).toBe(false);
    expect(contextOverflowOf("pi", "Failed", { error: { code: "context_overflow" } })).toBe(true);
  });

  it("a provider error nested in an error object, by its exact code only", () => {
    expect(
      contextOverflowOf("opencode", "Request failed", {
        error: { error: { code: "context_length_exceeded" } },
      }),
    ).toBe(true);
    for (const code of ["not_context_length_exceeded", "context_length_exceeded_soon", "context"])
      expect(
        contextOverflowOf("opencode", "Request failed", { error: { error: { code } } }),
        code,
      ).toBe(false);
    expect(
      contextOverflowOf("opencode", "Request failed", { error: { code: "xcontext_overflow" } }),
    ).toBe(false);
  });
});

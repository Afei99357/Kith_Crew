import { z } from "zod";

export const RUNTIME_NAMES = [
  "codex",
  "opencode",
  "claude",
  "cursor",
  "pi",
  "copilot",
  "antigravity",
] as const;
export type RuntimeName = (typeof RUNTIME_NAMES)[number];

/**
 * Google retired Gemini CLI for Antigravity CLI. Records saved before its removal still say
 * "gemini"; they read as Antigravity so old tasks keep loading.
 */
export const RuntimeNameSchema = z.preprocess(
  (value) => (value === "gemini" ? "antigravity" : value),
  z.enum(RUNTIME_NAMES),
);

export const RuntimeSelectionSchema = z.object({
  runtime: RuntimeNameSchema,
  profileId: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  reasoningEffort: z.string().nullable().default(null),
});
export type RuntimeSelection = z.infer<typeof RuntimeSelectionSchema>;

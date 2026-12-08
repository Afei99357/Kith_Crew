import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimeBilling } from "@kith/adapter-contract";
import { isLocalUrl } from "../acp/opencode-billing.js";

/** pi's agent folder: Kith's profile root, pi's own override, or ~/.pi/agent. */
export function piConfigRoot(profileConfigRoot?: string | null): string {
  return (
    profileConfigRoot || process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent")
  );
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * pi has no billing of its own: it runs whatever provider the user set up. A custom provider
 * (models.json) on this machine or the local network is local; a pi login is a subscription
 * (OAuth) or an API key, as recorded in auth.json. Keys from the environment stay unknown.
 */
export function piBilling(provider: string | null, configRoot: string): RuntimeBilling {
  if (!provider) return "unknown";
  const models = readJson(join(configRoot, "models.json")) as {
    providers?: Record<string, { baseUrl?: unknown }>;
  } | null;
  const url = models?.providers?.[provider]?.baseUrl;
  if (typeof url === "string") return isLocalUrl(url) ? "local" : "unknown";
  const auth = readJson(join(configRoot, "auth.json")) as Record<string, { type?: unknown }> | null;
  const type = auth?.[provider]?.type;
  if (type === "oauth") return "subscription";
  if (type === "api_key") return "api-key";
  return "unknown";
}

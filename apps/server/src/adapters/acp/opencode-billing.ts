import { join } from "node:path";
import type { RuntimeBilling } from "@kith/adapter-contract";
import { readJsonc } from "../../util/jsonc.js";

/**
 * OpenCode serves models from several sources through one runtime, so billing follows the
 * model's provider (the part of its id before "/"), not the runtime.
 */
const HOSTED: Record<string, RuntimeBilling> = {
  // OpenCode Go is a flat-rate subscription.
  "opencode-go": "subscription",
  // OpenCode Zen and OpenRouter bill credits or an API key per token.
  opencode: "api-key",
  openrouter: "api-key",
};

/** A model server on this machine or the local network: localhost, *.local, private IPs. */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::1" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host)
  );
}

/** Custom providers' base URLs from opencode.json(c); comments and trailing commas allowed. */
export function customProviderUrls(configRoot: string): Map<string, string> {
  const urls = new Map<string, string>();
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const parsed = readJsonc(join(configRoot, name)) as {
      provider?: Record<string, { options?: { baseURL?: unknown } }>;
      providers?: Record<string, { settings?: { baseURL?: unknown } }>;
    } | null;
    // An unreadable config leaves its custom providers unknown.
    if (!parsed) continue;
    for (const [id, provider] of Object.entries(parsed.provider ?? {})) {
      const url = provider?.options?.baseURL;
      if (typeof url === "string") urls.set(id, url);
    }
    for (const [id, provider] of Object.entries(parsed.providers ?? {})) {
      const url = provider?.settings?.baseURL;
      if (typeof url === "string") urls.set(id, url);
    }
  }
  return urls;
}

export function opencodeBilling(model: string | null, configRoot: string | null): RuntimeBilling {
  const provider = model?.includes("/") ? model.slice(0, model.indexOf("/")) : null;
  if (!provider) return "unknown";
  const url = configRoot ? customProviderUrls(configRoot).get(provider) : undefined;
  if (url) return isLocalUrl(url) ? "local" : "unknown";
  return HOSTED[provider] ?? "unknown";
}

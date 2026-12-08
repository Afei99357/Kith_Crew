import { hostname, networkInterfaces } from "node:os";
import { canonicalHost, isLoopback } from "@kith/contracts";

/** The proxy settings srt forwards through (it then dials nothing itself), in any case. */
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/** The proxy variable set in Kith's environment, by its name (`HTTP_PROXY`), or null. */
export function kithProxy(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of PROXY_VARIABLES)
    for (const spelled of [name, name.toLowerCase()]) if (env[spelled]?.trim()) return spelled;
  return null;
}

/**
 * The proxy variable whose proxy runs on this machine, or null. Such a proxy reaches this
 * machine's own addresses (Kith's server among them), and it resolves and dials the names it is
 * given, so neither srt nor Kith can see where it connects. A proxy elsewhere can't reach them.
 */
export function localProxy(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = new Set(
    Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .map((entry) => canonicalHost(entry.address)),
  );
  for (const name of PROXY_VARIABLES)
    for (const spelled of [name, name.toLowerCase()]) {
      const value = env[spelled]?.trim();
      if (!value) continue;
      let host: string;
      try {
        host = new URL(value.includes("://") ? value : `http://${value}`).hostname;
      } catch {
        continue;
      }
      const name = canonicalHost(host.replace(/^\[|\]$/g, ""));
      if (isLoopback(name) || own.has(name) || name === hostname().toLowerCase()) return spelled;
    }
  return null;
}

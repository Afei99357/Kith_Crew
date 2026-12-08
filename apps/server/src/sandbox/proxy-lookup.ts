// Loaded by the sandbox and job hosts at runtime, so it must not import local files.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

type Lookup = (name: string) => Promise<Array<{ address: string; family: number }>>;

const LOOKUP_MS = 3000;
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/**
 * Behind a proxy srt forwards a connection by name and the proxy resolves and dials it, so srt's
 * connect-time address check never runs. Kith looks the name up itself: the first address on this
 * machine or the local network (by `isLocal`), which then decides as if the agent had named it;
 * null for a name that points elsewhere, can't be looked up, or isn't proxied.
 */
export async function localAddressOf(
  name: string,
  env: NodeJS.ProcessEnv,
  isLocal: (address: string) => boolean,
  lookup: Lookup = (host) => dnsLookup(host, { all: true }),
): Promise<string | null> {
  const proxied = PROXY_VARIABLES.some((v) => env[v]?.trim() || env[v.toLowerCase()]?.trim());
  if (!proxied || isIP(name)) return null;
  const addresses = await Promise.race([
    lookup(name).catch(() => []),
    new Promise<[]>((resolve) => setTimeout(() => resolve([]), LOOKUP_MS).unref()),
  ]);
  return addresses.map(({ address }) => address.toLowerCase()).find(isLocal) ?? null;
}

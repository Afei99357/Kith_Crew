// Host names as the sandbox's proxy dials them. Shared by the server, the sandbox host (loaded by
// URL under Node's type stripping, so this file must not import anything) and the web app.

/**
 * The canonical form of a host as spelled in a request: WHATWG URL host parsing (so `127.1`,
 * `2130706433`, `0x7f000001` and octal forms become `127.0.0.1`), lowercase, no brackets, no
 * trailing dot, and IPv4-mapped IPv6 (`::ffff:127.0.0.1`) turned into its IPv4 address.
 */
export function canonicalHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const ipv6 = host.includes(":");
  let name: string;
  try {
    name = new URL(`http://${ipv6 ? `[${host}]` : host}/`).hostname;
  } catch {
    return host.replace(/\.+$/, "");
  }
  if (name.startsWith("[")) {
    name = name.slice(1, -1);
    const mapped = name.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const high = Number.parseInt(mapped[1]!, 16);
      const low = Number.parseInt(mapped[2]!, 16);
      return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    return name;
  }
  return name.replace(/\.+$/, "");
}

/** A local address (any spelling): it can reach anything running on this machine. */
export function isLoopback(host: string): boolean {
  const name = canonicalHost(host);
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "::1" ||
    name === "::" ||
    name === "0.0.0.0" ||
    /^127\.\d+\.\d+\.\d+$/.test(name)
  );
}

/**
 * This machine or the local network: loopback, private and link-local addresses, and `.local`
 * names. Local services there are reachable by default (agent access design); the internet asks.
 */
export function isLocalService(host: string): boolean {
  const name = canonicalHost(host);
  return (
    isLoopback(name) ||
    name.endsWith(".local") ||
    /^10\.\d+\.\d+\.\d+$/.test(name) ||
    /^192\.168\.\d+\.\d+$/.test(name) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(name) ||
    /^169\.254\.\d+\.\d+$/.test(name) ||
    /^f[cd][0-9a-f]{2}:/.test(name) ||
    /^fe[89ab][0-9a-f]:/.test(name)
  );
}

/** Docker's network API: control of the machine, refused like Kith's own server. */
export const DOCKER_API_PORTS = [2375, 2376];
/**
 * Docker's API socket files. Hidden from sessions that may use local sockets, so Docker's API
 * stays out of reach as it is over its ports (a rootless Docker's socket is in the session's
 * runtime folder, which is hidden anyway).
 */
export const DOCKER_API_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock"];

/** Kith's default port: another Kith server may listen there. */
export const DEFAULT_KITH_PORT = 8787;

export const KITH_SERVER_REFUSAL = "Kith's own server can't be reached from an agent.";

/**
 * A connection to a Kith server: one of its ports on a local address or on one of this machine's
 * own addresses (`localAddresses`, canonical). Refused without a question.
 */
export function isKithServer(
  host: string,
  port: number | null,
  kithPorts: Iterable<number>,
  localAddresses: Iterable<string> = [],
): boolean {
  if (port === null || ![...kithPorts].includes(port)) return false;
  const name = canonicalHost(host);
  return isLoopback(name) || [...localAddresses].some((address) => canonicalHost(address) === name);
}

/** `host:port` for local addresses (the port says which local service), else the host. */
export function siteLabel(host: string, port: number | null): string {
  const name = canonicalHost(host);
  if (port === null || !isLoopback(name)) return name;
  return name.includes(":") ? `[${name}]:${port}` : `${name}:${port}`;
}

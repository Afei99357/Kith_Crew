/**
 * macOS: the sandbox library's proxy listens on 127.0.0.1 only, but tells programs its address is
 * `localhost`. A program that resolves localhost to ::1 first and doesn't fall back to 127.0.0.1
 * (Codex does exactly this) can't reach the network at all inside the sandbox ("error sending
 * request", "workspace routing discovery failed"). So Kith also answers on [::1] at the same
 * port and passes each connection through to the proxy. The sandbox's profile already lets
 * programs connect to localhost at that port, ::1 included. Linux needs none of this: Kith's own
 * bridge into the sandbox listens on both.
 *
 * Runs under Node's own type stripping (loaded by URL from the sandbox and job hosts).
 */
import { connect, createServer, type Server } from "node:net";

/** Listens on [::1]:port for each proxy port and forwards to 127.0.0.1:port. Never throws. */
export function bridgeLoopbackIpv6(
  ports: Array<number | undefined>,
  platform: NodeJS.Platform = process.platform,
): Server[] {
  if (platform !== "darwin") return [];
  const servers: Server[] = [];
  for (const port of new Set(ports.filter((value): value is number => Boolean(value)))) {
    // Each direction stays open until its own side ends (a client may finish sending first).
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      const proxy = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
      const fail = () => {
        socket.destroy();
        proxy.destroy();
      };
      socket.on("error", fail);
      proxy.on("error", fail);
      socket.pipe(proxy).pipe(socket);
    });
    // No IPv6, or the port is taken on ::1: things stay as they were (127.0.0.1 still works).
    server.on("error", () => server.close());
    server.listen(port, "::1");
    server.unref();
    servers.push(server);
  }
  return servers;
}

/**
 * macOS: the sandbox proxy listens on 127.0.0.1 only, while programs are told "localhost"; one
 * that tries ::1 first and doesn't fall back (Codex) reached nothing. Kith answers on [::1] at
 * the same port and passes connections through.
 */
import { type AddressInfo, connect, createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { bridgeLoopbackIpv6 } from "../apps/server/src/sandbox/loopback-bridge.js";

const send = (host: string, port: number, text: string) =>
  new Promise<string>((resolve, reject) => {
    const socket = connect(port, host, () => socket.end(text));
    let got = "";
    socket.on("data", (data) => (got += data));
    socket.on("close", () => resolve(got));
    socket.on("error", reject);
  });

describe("reaching the proxy over ::1 on a Mac", () => {
  it("a connection to [::1]:port reaches the proxy on 127.0.0.1:port", async () => {
    // A stand-in proxy, IPv4 only, as the sandbox library starts it.
    const proxy = createServer((socket) =>
      socket.on("data", (data) => socket.end(`proxy got ${data}`)),
    );
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as AddressInfo;
    await expect(send("::1", port, "hello")).rejects.toThrow(/ECONNREFUSED/);
    const bridges = bridgeLoopbackIpv6([port, port, undefined], "darwin");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bridges).toHaveLength(1);
    expect(await send("::1", port, "hello")).toBe("proxy got hello");
    expect(await send("127.0.0.1", port, "direct")).toBe("proxy got direct");
    for (const bridge of bridges) bridge.close();
    proxy.close();
  });

  it("does nothing on Linux, where Kith's own bridge listens on both", () => {
    expect(bridgeLoopbackIpv6([1234], "linux")).toEqual([]);
  });

  it("a port already taken on ::1 leaves things as they were, without throwing", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "::1", resolve));
    const { port } = taken.address() as AddressInfo;
    const [bridge] = bridgeLoopbackIpv6([port], "darwin");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bridge!.listening).toBe(false);
    taken.close();
  });
});

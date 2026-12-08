import { describe, expect, it, vi } from "vitest";
import { api } from "./api.js";
import { reviseApproach, sendChatMessage } from "./pages/chatSend.js";

const lead = (phase: string) =>
  ({ run: { phase, generation: 1, revision: 2 } }) as unknown as Parameters<
    typeof sendChatMessage
  >[1]["lead"];

function client() {
  return {
    startLead: vi.fn(async () => ({}) as never),
    reviseLead: vi.fn(async () => ({}) as never),
  };
}

describe("a message typed in the Chat box answers the lead's open question; buttons don't", () => {
  it("the Chat composer sends fromChat, to start or to revise", async () => {
    const c = client();
    await sendChatMessage(c, {
      taskId: "t1",
      lead: lead("working"),
      text: "Desktop",
      requestId: "r1",
    });
    expect(c.startLead).toHaveBeenCalledWith("t1", "Desktop", undefined, "r1", { fromChat: true });
    await sendChatMessage(c, {
      taskId: "t1",
      lead: lead("awaiting_approval"),
      text: "Exploration",
      requestId: "r2",
    });
    expect(c.reviseLead).toHaveBeenCalledWith(
      "t1",
      lead("awaiting_approval"),
      "Exploration",
      undefined,
      {
        fromChat: true,
      },
    );
  });

  it("Revise approach does not send fromChat", async () => {
    const c = client();
    await reviseApproach(c, "t1", lead("awaiting_approval"), "Smaller steps");
    expect(c.reviseLead).toHaveBeenCalledWith("t1", lead("awaiting_approval"), "Smaller steps");
  });

  it("the request body carries fromChat only when asked", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    try {
      await api.reviseLead("t1", lead("awaiting_approval"), "a");
      await api.reviseLead("t1", lead("awaiting_approval"), "b", undefined, { fromChat: true });
      await api.startLead("t1", "c", undefined, "r1");
      await api.startLead("t1", "d", undefined, "r2", { fromChat: true });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(bodies).toEqual([
      { generation: 1, revision: 2, text: "a" },
      { generation: 1, revision: 2, text: "b", fromChat: true },
      { text: "c", requestId: "r1" },
      { text: "d", requestId: "r2", fromChat: true },
    ]);
  });
});

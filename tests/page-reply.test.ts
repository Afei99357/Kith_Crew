import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../apps/server/src/logger.js";
import type { PageService } from "../apps/server/src/pages/page-service.js";
import { Reply } from "../apps/server/src/pages/page-session.js";

const message = {
  id: "msg_1",
  pageId: "pg_1",
  role: "assistant",
  text: "",
  status: "streaming",
} as ConstructorParameters<typeof Reply>[1];

function pages(exists: boolean) {
  return {
    repository: {
      appendMessageText: () => {
        throw new Error("disk full");
      },
    },
    emitMessage: () => {},
    get: () => (exists ? { id: "pg_1" } : null),
  } as unknown as PageService;
}

describe("a page reply's streamed text", () => {
  it("is logged when it can't be saved and the page still exists", () => {
    const logger = createLogger({ toStdout: false, level: "error" });
    const warn = vi.spyOn(logger, "warn");
    const reply = new Reply(pages(true), message, logger);
    reply.add("Hello", null);
    reply.flush();
    expect(warn).toHaveBeenCalledWith(
      "Page reply text was not saved",
      expect.objectContaining({ pageId: "pg_1", messageId: "msg_1", error: "disk full" }),
    );
  });

  it("is dropped quietly when the page was deleted meanwhile", () => {
    const logger = createLogger({ toStdout: false, level: "error" });
    const warn = vi.spyOn(logger, "warn");
    const reply = new Reply(pages(false), message, logger);
    reply.add("Hello", null);
    reply.flush();
    expect(warn).not.toHaveBeenCalled();
  });
});

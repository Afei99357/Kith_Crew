import { describe, expect, it } from "vitest";
import { ApiError } from "../apps/web/src/api.js";

describe("API error parsing", () => {
  it("survives empty or non-JSON error responses", () => {
    const error = new ApiError(null, 502, "Bad Gateway");
    expect(error.code).toBe("HTTP_ERROR");
    expect(error.message).toContain("502");
    expect(error.message).toContain("server may be restarting");
  });
});

import { describe, expect, it } from "vitest";
import { plainCommand } from "./commandDisplay.js";

describe("plainCommand", () => {
  it("drops the shell wrapper Kith runs a check in", () => {
    expect(plainCommand("/bin/bash -lc python -m unittest")).toBe("python -m unittest");
    expect(plainCommand("/bin/sh -c npm test")).toBe("npm test");
  });
  it("leaves other commands alone", () => {
    expect(plainCommand("npm test")).toBe("npm test");
    expect(plainCommand("/usr/bin/pytest -q")).toBe("/usr/bin/pytest -q");
  });
});

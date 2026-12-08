import { describe, expect, it } from "vitest";
import { slugifyProjectName } from "../apps/web/src/projectName.js";

describe("project folder names", () => {
  it("turns a display name into a safe folder name", () => {
    expect(slugifyProjectName("My Cool App")).toBe("my-cool-app");
    expect(slugifyProjectName("  API_v2.0  ")).toBe("api_v2.0");
    expect(slugifyProjectName("Café — Déjà vu")).toBe("caf-d-j-vu");
    expect(slugifyProjectName("---")).toBe("");
    expect(slugifyProjectName("a".repeat(120))).toHaveLength(80);
  });
});

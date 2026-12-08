import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { piBilling } from "../apps/server/src/adapters/pi/pi-billing.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pi billing", () => {
  it("follows the provider: local servers, logins and API keys", () => {
    const root = mkdtempSync(join(tmpdir(), "kith-pi-billing-"));
    dirs.push(root);
    writeFileSync(
      join(root, "models.json"),
      JSON.stringify({
        providers: {
          lan: { baseUrl: "http://192.168.1.5:1234/v1" },
          remote: { baseUrl: "https://api.example.com/v1" },
        },
      }),
    );
    writeFileSync(
      join(root, "auth.json"),
      JSON.stringify({ anthropic: { type: "oauth" }, openai: { type: "api_key" } }),
    );
    expect(piBilling("lan", root)).toBe("local");
    expect(piBilling("remote", root)).toBe("unknown");
    expect(piBilling("anthropic", root)).toBe("subscription");
    expect(piBilling("openai", root)).toBe("api-key");
    expect(piBilling("google", root)).toBe("unknown");
    expect(piBilling(null, root)).toBe("unknown");
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isLocalUrl, opencodeBilling } from "../apps/server/src/adapters/acp/opencode-billing.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("OpenCode billing follows the model's source", () => {
  it("classifies hosted, subscription, local and unknown providers", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-oc-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "opencode.json"),
      `{
        // a comment, and a URL with // inside a string
        "provider": {
          "intuition": { "options": { "baseURL": "http://intuition.local:1234/v1" } },
          "lab": { "options": { "baseURL": "http://192.168.1.20:8080/v1" } },
          "gateway": { "options": { "baseURL": "https://llm.example.com/v1" } },
        },
      }`,
    );
    expect(opencodeBilling("opencode-go/deepseek-v4-pro", dir)).toBe("subscription");
    expect(opencodeBilling("opencode/deepseek-v4.1-flash", dir)).toBe("api-key");
    expect(opencodeBilling("openrouter/anthropic/claude-haiku", dir)).toBe("api-key");
    expect(opencodeBilling("intuition/qwen3.8-27b", dir)).toBe("local");
    expect(opencodeBilling("lab/llama", dir)).toBe("local");
    expect(opencodeBilling("gateway/model", dir)).toBe("unknown");
    expect(opencodeBilling("anthropic/claude-haiku", dir)).toBe("unknown");
    expect(opencodeBilling(null, dir)).toBe("unknown");
  });

  it("recognizes local model servers", () => {
    for (const url of [
      "http://localhost:1234/v1",
      "http://127.0.0.1:11434",
      "http://[::1]:8080",
      "http://box.local:1234",
      "http://10.0.0.5",
      "http://172.20.1.1",
    ])
      expect(isLocalUrl(url), url).toBe(true);
    for (const url of ["https://openrouter.ai/api/v1", "http://172.40.0.1", "not a url"])
      expect(isLocalUrl(url), url).toBe(false);
  });
});

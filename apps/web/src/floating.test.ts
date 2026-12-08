import { describe, expect, it } from "vitest";
import { placeBubble } from "./floating.js";

const viewport = { width: 1400, height: 900 };
const at = (top: number, left = 400) => ({ top, bottom: top + 16, left, right: left + 16 });

describe("placing an ⓘ bubble", () => {
  it("opens below the ⓘ when it fits", () => {
    expect(placeBubble(at(100), { width: 420, height: 180 }, viewport)).toEqual({
      top: 124,
      left: 392,
      maxHeight: null,
    });
  });

  it("opens above when the ⓘ is near the bottom (the New task dialog's last row)", () => {
    const spot = placeBubble(at(820), { width: 420, height: 180 }, viewport);
    expect(spot).toEqual({ top: 820 - 8 - 180, left: 392, maxHeight: null });
  });

  it("never runs past the window's sides", () => {
    expect(placeBubble(at(100, 1300), { width: 420, height: 100 }, viewport).left).toBe(
      1400 - 420 - 8,
    );
    expect(placeBubble(at(100, 0), { width: 420, height: 100 }, viewport).left).toBe(8);
    expect(placeBubble(at(100, 600), { width: 420, height: 100 }, viewport, "end").left).toBe(
      600 + 16 + 8 - 420,
    );
  });

  it("too tall for either side: the roomier side, scrolling within it", () => {
    const tall = { width: 420, height: 2000 };
    expect(placeBubble(at(200), tall, viewport)).toEqual({
      top: 224,
      left: 392,
      maxHeight: 900 - 216 - 16,
    });
    expect(placeBubble(at(700), tall, viewport)).toEqual({
      top: 8,
      left: 392,
      maxHeight: 700 - 16,
    });
  });
});

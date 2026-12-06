import { describe, expect, it } from "vitest";
import { RATE_LIMIT, RATE_WINDOW_MS, RateWindow } from "../src/limits.ts";

describe("RateWindow", () => {
  it(`allows ${RATE_LIMIT} frames in any ${RATE_WINDOW_MS} ms and refuses the next until the oldest ages out`, () => {
    const w = new RateWindow(RATE_LIMIT, RATE_WINDOW_MS);
    for (let i = 0; i < RATE_LIMIT; i++) expect(w.hit(1000 + i)).toBe(true);
    expect(w.hit(1000 + RATE_WINDOW_MS - 1)).toBe(false);
    expect(w.hit(1000 + RATE_WINDOW_MS)).toBe(true);
    expect(w.hit(1000 + RATE_WINDOW_MS)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { usd } from "../src/format.ts";

describe("usd", () => {
  it("keeps $0.00 for a true zero, shows sub-cent spend as <$0.01, and rounds cents otherwise (issue #68)", () => {
    expect(usd(0)).toBe("$0.00");
    expect(usd(25)).toBe("<$0.01");
    expect(usd(9_999)).toBe("<$0.01");
    expect(usd(10_000)).toBe("$0.01");
    expect(usd(4_100_000)).toBe("$4.10");
  });
});

import { describe, expect, it } from "vitest";
import { MAX_TEXT_BYTES, messageRefusal } from "../src/message.ts";

/** The frame live.ts sends for a message.post. */
const frame = (text: string) =>
  JSON.stringify({ t: "cmd", command_id: "c".repeat(32), cmd: { kind: "message.post", subject: `room:${crypto.randomUUID()}`, body: { text } } });
const refusal = (text: string) => messageRefusal(text, frame(text));

describe("messageRefusal (issue #28)", () => {
  it("allows exactly MAX_TEXT_BYTES of 3-byte text, and refuses the 10,000 such characters the old maxLength let through", () => {
    expect(refusal("字".repeat(MAX_TEXT_BYTES / 3))).toBeNull();
    expect(refusal("字".repeat(10_000))).toBe("text_too_long");
  });

  it("refuses text one byte over as text_too_long, and escape-heavy text whose frame passes MAX_FRAME_BYTES as frame_too_large", () => {
    expect(refusal("a".repeat(MAX_TEXT_BYTES + 1))).toBe("text_too_long");
    expect(refusal('"'.repeat(MAX_TEXT_BYTES))).toBe("frame_too_large"); // 12 KiB of text, 24 KiB once JSON-escaped
  });
});

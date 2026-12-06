// message.post limits as the room enforces them (src/limits.ts, issue #13), checked before sending (issue #28).
import { MAX_FRAME_BYTES, MAX_TEXT_BYTES } from "../../src/limits.ts";

export { MAX_TEXT_BYTES };

export const textBytes = (s: string) => new TextEncoder().encode(s).byteLength;

/** Why the room would refuse this message.post before applying it, or null. `frame` is the JSON that would be sent. */
export function messageRefusal(text: string, frame: string): "text_too_long" | "frame_too_large" | null {
  if (textBytes(text) > MAX_TEXT_BYTES) return "text_too_long";
  // Quotes, backslashes and control characters grow when JSON-escaped, so text under the limit can still overflow.
  if (textBytes(frame) > MAX_FRAME_BYTES) return "frame_too_large";
  return null;
}

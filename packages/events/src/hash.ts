import canonicalize from "canonicalize";
import type { EventRow } from "./schema.ts";

/** Hash scheme version stored in every row's hash_v. Bump it, never change v1 in place. */
export const HASH_V = 1;

/** RFC 8785 canonical JSON. */
export function jcs(value: unknown): string {
  const text = canonicalize(value);
  if (text === undefined) throw new TypeError("value has no JSON representation");
  return text;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type UnsealedEvent = Omit<EventRow, "hash">;

/**
 * hash_v 1: sha256(JCS {room_id, cmd_digest, every column except hash}).
 * body is hashed as parsed JSON, not as stored text. cmd_digest is the causing command's digest, or null.
 */
export async function eventHash(roomId: string, cmdDigest: string | null, row: UnsealedEvent): Promise<string> {
  return sha256Hex(jcs({ ...row, body: JSON.parse(row.body) as unknown, room_id: roomId, cmd_digest: cmdDigest }));
}

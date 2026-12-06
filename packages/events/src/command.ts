import { jcs, sha256Hex } from "./hash.ts";
import type { CommandRow } from "./schema.ts";

/** sha256(JCS(command)). The command itself is not stored; only this digest is. */
export const commandDigest = (command: unknown): Promise<string> => sha256Hex(jcs(command));

export interface SigningInput { room_id: string; command_id: string; cmd_digest: string; grant_id: string | null; grant_rev: number | null }

/**
 * The bytes an agent signs with its Ed25519 key: JCS {room_id, command_id, cmd_digest, grant_id, grant_rev}.
 * grant_id is included because every delegated grant starts at rev 1 (PR #7 security review).
 */
export function signingPayload(p: SigningInput): Uint8Array<ArrayBuffer> {
  const text = jcs({ room_id: p.room_id, command_id: p.command_id, cmd_digest: p.cmd_digest, grant_id: p.grant_id, grant_rev: p.grant_rev });
  return new Uint8Array(new TextEncoder().encode(text));
}

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** Verifies a stored command row's base64url sig against the agent's raw Ed25519 public key. Never throws.
 *  A key isSafeEd25519Key refuses never verifies. */
export async function verifyCommandSig(publicKeyRaw: Uint8Array<ArrayBuffer>, roomId: string, row: CommandRow): Promise<boolean> {
  if (!row.sig || !isSafeEd25519Key(publicKeyRaw)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", publicKeyRaw, { name: "Ed25519" }, false, ["verify"]);
    const payload = signingPayload({ room_id: roomId, command_id: row.command_id, cmd_digest: row.cmd_digest, grant_id: row.grant_id, grant_rev: row.grant_rev });
    return await crypto.subtle.verify("Ed25519", key, fromBase64url(row.sig), payload);
  } catch {
    return false;
  }
}

const P = 2n ** 255n - 19n;
/** y of an order-8 point; p - Y8 is the other. With 0, 1 and p - 1 these are every point of small order. */
const Y8 = 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n;
const SMALL_ORDER_Y = new Set([0n, 1n, P - 1n, Y8, P - Y8]);

/**
 * False for a raw Ed25519 public key that anyone can forge signatures for: a point of small order (the identity
 * "signs" every message with R = identity, S = 0) or a non-canonical encoding (y >= p). The sign bit is ignored,
 * as in libsodium's check. Mixed-order keys pass: forging for one still needs the private key.
 */
export function isSafeEd25519Key(raw: Uint8Array): boolean {
  if (raw.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? raw[i]! & 0x7f : raw[i]!);
  return y < P && !SMALL_ORDER_Y.has(y);
}

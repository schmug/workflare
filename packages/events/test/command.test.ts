import { describe, expect, it } from "vitest";
import type { webcrypto } from "node:crypto";
import { commandDigest, isSafeEd25519Key, signingPayload, verifyCommandSig, type CommandRow } from "../src/index.ts";

const ROOM = "room:friday";
const b64url = (b: ArrayBuffer) => Buffer.from(b).toString("base64url");

async function signedRow(grantRev = 3): Promise<{ row: CommandRow; publicKey: Uint8Array<ArrayBuffer> }> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  const cmd = { type: "message.post", subject: "room:friday", body: { doc: "yjs:msg-1" } };
  const cmd_digest = await commandDigest(cmd);
  const payload = signingPayload({ room_id: ROOM, command_id: "cmd-1", cmd_digest, grant_id: "grant-7", grant_rev: grantRev });
  const sig = b64url(await crypto.subtle.sign("Ed25519", kp.privateKey, payload));
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const row: CommandRow = {
    command_id: "cmd-1", received_at: 1_790_000_000_000, actor: "agent:rook", cmd_digest,
    key_id: "key-rook-1", grant_id: "grant-7", grant_rev: grantRev, sig, outcome: "applied",
  };
  return { row, publicKey };
}

describe("command signatures", () => {
  it("digests commands with JCS, so key order does not matter", async () => {
    expect(await commandDigest({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(await commandDigest({ a: [2, { c: 4, d: 3 }], b: 1 }));
  });

  it("verifies a stored agent command from the commands row alone", async () => {
    const { row, publicKey } = await signedRow();
    expect(await verifyCommandSig(publicKey, ROOM, row)).toBe(true);
  });

  it("rejects the signature when the room, grant, grant revision or digest differ", async () => {
    const { row, publicKey } = await signedRow();
    expect(await verifyCommandSig(publicKey, "room:other", row)).toBe(false);
    expect(await verifyCommandSig(publicKey, ROOM, { ...row, grant_rev: 4 })).toBe(false);
    expect(await verifyCommandSig(publicKey, ROOM, { ...row, cmd_digest: "e".repeat(64) })).toBe(false);
    expect(await verifyCommandSig(publicKey, ROOM, { ...row, grant_id: "grant-8" })).toBe(false);
  });

  it("refuses a small-order or non-canonical public key, even with a signature that verifies against it (PR #41 review)", async () => {
    const { row, publicKey } = await signedRow();
    // With the identity point as the key, R = identity and S = 0 verify for any message in workerd.
    const identity = new Uint8Array(32); identity[0] = 1;
    const forged = new Uint8Array(64); forged[0] = 1;
    expect(await verifyCommandSig(identity, ROOM, { ...row, sig: b64url(forged.buffer) })).toBe(false);
    const hex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
    const smallOrder = [
      "00".repeat(32), "01" + "00".repeat(31), "ec" + "ff".repeat(30) + "7f",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
      "01" + "00".repeat(30) + "80", // the identity with the sign bit set
      "ee" + "ff".repeat(30) + "7f", // y = p + 1, a non-canonical encoding of the identity
    ];
    for (const k of smallOrder) expect(isSafeEd25519Key(hex(k)), k).toBe(false);
    expect(isSafeEd25519Key(publicKey)).toBe(true);
    expect(isSafeEd25519Key(publicKey.slice(1))).toBe(false);
  });

  it("returns false for an unsigned row instead of throwing", async () => {
    const { row, publicKey } = await signedRow();
    expect(await verifyCommandSig(publicKey, ROOM, { ...row, sig: null })).toBe(false);
  });
});

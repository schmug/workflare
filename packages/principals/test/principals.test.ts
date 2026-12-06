import { describe, expect, it } from "vitest";
import type { webcrypto } from "node:crypto";
import {
  authorize, delegate, issueRoot, regrant, revoke, signInPayload, verifySignIn,
  type AgentPrincipal, type Grant, type SignIn,
} from "../src/index.ts";

const NOW = 1_790_000_000_000;
const HOUR = 3_600_000;
const b64url = (b: ArrayBuffer) => Buffer.from(b).toString("base64url");

const P = (id: string, sponsor = "user:schmug", revoked_at: number | null = null): AgentPrincipal =>
  ({ id, sponsor, key_id: `k-${id}`, public_key: "", created_at: NOW - HOUR, revoked_at });
const people: Record<string, AgentPrincipal> = {
  "agent:rook": P("agent:rook"), "agent:wren": P("agent:wren"), "agent:finch": P("agent:finch"),
  "agent:eve-bot": P("agent:eve-bot", "user:eve"),
};

const root: Grant = issueRoot(
  { id: "g-root", principal: "agent:rook", room: "friday", actions: ["message.post", "run.start", "tool.call"], expires_at: NOW + 8 * HOUR },
  { actor: "user:schmug", now: NOW },
);

function world(grants: Grant[], principals: Record<string, AgentPrincipal> = people) {
  const m = new Map(grants.map((g) => [g.id, g]));
  return { lookup: (id: string) => m.get(id), principalOf: (id: string) => principals[id] };
}
const ctx = (over: Partial<{ principal: string; room: string; now: number }> = {}) => ({ principal: "agent:rook", room: "friday", now: NOW, ...over });
const use = (over: Partial<{ action: string; grantId: string; grantRev: number }> = {}) => ({ action: "message.post", grantId: "g-root", grantRev: 1, ...over });
const why = (d: ReturnType<typeof authorize>) => (d.ok ? "ok" : d.reason);

function chain(...holders: string[]): Grant[] {
  const out: Grant[] = [root];
  holders.forEach((h, i) => {
    const r = delegate(out.at(-1)!, { id: `g-${i}`, principal: h, actions: ["tool.call"], expires_at: NOW + HOUR }, { actor: out.at(-1)!.principal, now: NOW });
    if (!r.ok) throw new Error(`delegate to ${h}: ${r.reason}`);
    out.push(r.grant);
  });
  return out;
}

describe("authorize", () => {
  it("allows a granted action in its room at the current grant revision", () => {
    const w = world([root]);
    expect(authorize(ctx(), use(), w.lookup, w.principalOf)).toMatchObject({ ok: true });
  });

  it("denies an unknown grant, another room, an ungranted action, another principal and a stale revision", () => {
    const w = world([root, { ...root, id: "g-wren", principal: "agent:wren" }]);
    const out = [
      authorize(ctx(), use({ grantId: "g-nope" }), w.lookup, w.principalOf),
      authorize(ctx({ room: "monday" }), use(), w.lookup, w.principalOf),
      authorize(ctx(), use({ action: "mail.send" }), w.lookup, w.principalOf),
      authorize(ctx(), use({ grantId: "g-wren" }), w.lookup, w.principalOf),
      authorize(ctx(), use({ grantRev: 0 }), w.lookup, w.principalOf),
    ].map(why);
    expect(out).toEqual(["no_grant", "wrong_room", "action_not_granted", "wrong_principal", "stale_rev"]);
  });

  it("expires on the server clock, and fails closed on a non-finite clock or expiry", () => {
    const w = world([root]);
    expect(why(authorize(ctx({ now: root.expires_at }), use(), w.lookup, w.principalOf))).toBe("expired");
    expect(why(authorize(ctx({ now: Number.NaN }), use(), w.lookup, w.principalOf))).toBe("expired");
    const nanRoot = world([{ ...root, expires_at: Number.NaN }]);
    expect(why(authorize(ctx(), use(), nanRoot.lookup, nanRoot.principalOf))).toBe("expired");
  });

  it("denies when any principal on the chain is revoked or missing, not just the leaf", () => {
    const g = chain("agent:wren", "agent:finch");
    const finch = { principal: "agent:finch" };
    const ok = world(g);
    expect(why(authorize(ctx(finch), use({ action: "tool.call", grantId: "g-1" }), ok.lookup, ok.principalOf))).toBe("ok");
    const wrenRevoked = world(g, { ...people, "agent:wren": P("agent:wren", "user:schmug", NOW - 1) });
    expect(why(authorize(ctx(finch), use({ action: "tool.call", grantId: "g-1" }), wrenRevoked.lookup, wrenRevoked.principalOf))).toBe("principal_revoked");
    const { ["agent:wren"]: _gone, ...noWren } = people;
    const wrenMissing = world(g, noWren);
    expect(why(authorize(ctx(finch), use({ action: "tool.call", grantId: "g-1" }), wrenMissing.lookup, wrenMissing.principalOf))).toBe("principal_revoked");
    const rootHolderRevoked = world(g, { ...people, "agent:rook": P("agent:rook", "user:schmug", NOW - 1) });
    expect(why(authorize(ctx(finch), use({ action: "tool.call", grantId: "g-1" }), rootHolderRevoked.lookup, rootHolderRevoked.principalOf))).toBe("principal_revoked");
  });

  it("denies a root not issued by its holder's sponsor, a missing parent, a cycle and an over-deep chain", () => {
    const foreign = world([{ ...root, issued_by: "user:mallory" }]);
    expect(why(authorize(ctx(), use(), foreign.lookup, foreign.principalOf))).toBe("broken_chain");
    const [, wren] = chain("agent:wren");
    const orphan = world([wren!]);
    expect(why(authorize(ctx({ principal: "agent:wren" }), use({ action: "tool.call", grantId: "g-0" }), orphan.lookup, orphan.principalOf))).toBe("broken_chain");
    const loop = world([{ ...wren!, parent: "g-0" }]);
    expect(why(authorize(ctx({ principal: "agent:wren" }), use({ action: "tool.call", grantId: "g-0" }), loop.lookup, loop.principalOf))).toBe("broken_chain");
    const holders = Array.from({ length: 9 }, (_, i) => `agent:a${i}`);
    const deep = chain(...holders);
    const many = Object.fromEntries(holders.map((h) => [h, P(h)]));
    const dw = world(deep, { ...people, ...many });
    expect(why(authorize(ctx({ principal: "agent:a8" }), use({ action: "tool.call", grantId: "g-8" }), dw.lookup, dw.principalOf))).toBe("broken_chain");
    expect(why(authorize(ctx({ principal: "agent:a7" }), use({ action: "tool.call", grantId: "g-7" }), dw.lookup, dw.principalOf))).toBe("ok");
  });

  it("denies a delegated grant held by an agent acting for a different sponsor", () => {
    const g = chain("agent:eve-bot");
    const w = world(g);
    expect(why(authorize(ctx({ principal: "agent:eve-bot" }), use({ action: "tool.call", grantId: "g-0" }), w.lookup, w.principalOf))).toBe("broken_chain");
  });
});

describe("delegation", () => {
  const child = { id: "g-wren", principal: "agent:wren", actions: ["tool.call"], expires_at: NOW + HOUR };
  const asRook = { actor: "agent:rook", now: NOW };

  it("lets the holder hand on a narrower, shorter grant, and authorizes through the whole chain", () => {
    const r = delegate(root, child, asRook);
    if (!r.ok) throw new Error(r.reason);
    expect(r.grant).toMatchObject({ parent: "g-root", parent_rev: 1, parent_issuance: root.issuance, room: "friday", rev: 1, issued_by: "agent:rook" });
    const w = world([root, r.grant]);
    expect(why(authorize(ctx({ principal: "agent:wren" }), use({ action: "tool.call", grantId: "g-wren" }), w.lookup, w.principalOf))).toBe("ok");
  });

  it("refuses broader actions, a longer or non-finite lifetime, and an actor who does not hold the parent", () => {
    const out = [
      delegate(root, { ...child, actions: ["tool.call", "mail.send"] }, asRook),
      delegate(root, { ...child, expires_at: root.expires_at + 1 }, asRook),
      delegate(root, { ...child, expires_at: Number.NaN }, asRook),
      delegate(root, child, { actor: "agent:wren", now: NOW }),
      delegate(root, child, { actor: "agent:rook", now: Number.NaN }),
    ].map((r) => (r.ok ? "ok" : r.reason));
    expect(out).toEqual(["actions_exceed_parent", "outlives_parent", "outlives_parent", "not_holder", "parent_inactive"]);
  });

  it("re-checks the chain, so a stored child widened after delegation is denied", () => {
    const r = delegate(root, child, asRook);
    if (!r.ok) throw new Error(r.reason);
    const w = world([root, { ...r.grant, actions: ["tool.call", "mail.send"] }]);
    expect(why(authorize(ctx({ principal: "agent:wren" }), use({ action: "mail.send", grantId: "g-wren" }), w.lookup, w.principalOf))).toBe("broken_chain");
  });

  it("revoking the parent denies the child, and no regrant revives it, even one made from a stale copy", () => {
    const r = delegate(root, child, asRook);
    if (!r.ok) throw new Error(r.reason);
    const wrenAsk = [ctx({ principal: "agent:wren", now: NOW + 5 }), use({ action: "tool.call", grantId: "g-wren" })] as const;
    const revoked = revoke(root, NOW + 1);
    let w = world([revoked, r.grant]);
    expect(why(authorize(...wrenAsk, w.lookup, w.principalOf))).toBe("revoked");
    const again = regrant(revoked, {}, NOW + 2);
    expect(again).toMatchObject({ rev: 2, revoked_at: null });
    w = world([again, r.grant]);
    expect(why(authorize(...wrenAsk, w.lookup, w.principalOf))).toBe("broken_chain");
    expect(why(authorize(ctx({ now: NOW + 5 }), use({ grantRev: 2 }), w.lookup, w.principalOf))).toBe("ok");
    expect(why(authorize(ctx({ now: NOW + 5 }), use({ grantRev: 1 }), w.lookup, w.principalOf))).toBe("stale_rev");
    // A child issued under rev 2; a regrant made from a stale rev-1 copy also lands on rev 2, with a new issuance.
    const r2 = delegate(again, { ...child, id: "g-wren-2" }, { actor: "agent:rook", now: NOW + 3 });
    if (!r2.ok) throw new Error(r2.reason);
    const staleRegrant = regrant(root, {}, NOW + 4);
    expect(staleRegrant.rev).toBe(2);
    w = world([staleRegrant, r2.grant]);
    expect(why(authorize(ctx({ principal: "agent:wren", now: NOW + 5 }), use({ action: "tool.call", grantId: "g-wren-2" }), w.lookup, w.principalOf))).toBe("broken_chain");
  });
});

describe("agent sign-in", () => {
  async function signed(over: Partial<SignIn> = {}) {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
    const principal: AgentPrincipal = { ...people["agent:rook"]!, key_id: "k-rook-1", public_key: b64url(await crypto.subtle.exportKey("raw", kp.publicKey)) };
    const msg: SignIn = { room_id: "friday", principal: "agent:rook", key_id: "k-rook-1", nonce: "n-123", ts: NOW, ...over };
    const sig = b64url(await crypto.subtle.sign("Ed25519", kp.privateKey, signInPayload(msg)));
    return { principal, msg, sig };
  }
  const expected = { room_id: "friday", nonce: "n-123", now: NOW + 5_000 };

  it("accepts a fresh signature over the connection's challenge", async () => {
    const { principal, msg, sig } = await signed();
    expect(await verifySignIn(principal, msg, sig, expected)).toEqual({ ok: true });
  });

  it("rejects another room, nonce, key id or principal, a stale or missing timestamp, and a revoked principal", async () => {
    const { principal, msg, sig } = await signed();
    const results = await Promise.all([
      verifySignIn(principal, msg, sig, { ...expected, room_id: "monday" }),
      verifySignIn(principal, msg, sig, { ...expected, nonce: "n-999" }),
      verifySignIn(principal, { ...msg, key_id: "k-rook-0" }, sig, expected),
      verifySignIn(principal, { ...msg, principal: "agent:wren" }, sig, expected),
      verifySignIn(principal, msg, sig, { ...expected, now: NOW + 61_000 }),
      verifySignIn(principal, { ...msg, ts: undefined as unknown as number }, sig, expected),
      verifySignIn({ ...principal, revoked_at: NOW }, msg, sig, expected),
    ]);
    expect(results.map((r) => (r.ok ? "ok" : r.reason))).toEqual(["wrong_room", "wrong_nonce", "wrong_key", "wrong_key", "stale", "stale", "principal_revoked"]);
  });

  it("rejects a valid signature from another key, and non-canonical base64url", async () => {
    const a = await signed();
    const b = await signed();
    expect(await verifySignIn(a.principal, a.msg, b.sig, expected)).toEqual({ ok: false, reason: "bad_signature" });
    const std = Buffer.from(a.sig, "base64url").toString("base64");
    expect(await verifySignIn(a.principal, a.msg, std, expected)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifySignIn(a.principal, a.msg, ` ${a.sig}`, expected)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects the small-order identity key, which WebCrypto accepts with R = identity, S = 0 for any message (#35)", async () => {
    const { principal, msg } = await signed();
    const forged = b64url(new Uint8Array([1, ...new Uint8Array(63)]).buffer);
    const identity = { ...principal, public_key: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
    expect(await verifySignIn(identity, msg, forged, expected)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("never throws, even on a null message", async () => {
    const { principal, sig } = await signed();
    await expect(verifySignIn(principal, null as unknown as SignIn, sig, expected)).resolves.toMatchObject({ ok: false });
  });
});

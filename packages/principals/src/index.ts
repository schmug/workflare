// Agent principals, grants and sign-in (ADR-2; workmoot model, minimal). Pure: callers own storage and clocks.
// Rules, from workmoot's acceptance tests T01-T05 and the PR #7 security review:
// - A principal is persistent and separate from its sponsor (the human it acts for) and from any run.
// - A grant names one principal, one room, a set of actions, an expiry, a revision and an issuance id.
// - Delegation only narrows: fewer or equal actions, same room, no longer lifetime, issued by the holder,
//   to a principal with the same sponsor as the root holder.
// - authorize() re-checks the whole chain on every call: every grant live and unexpired on the server clock,
//   every principal on it present and unrevoked, every link intact.
// - Revoking a grant denies everything delegated from it. A regrant is a new revision with a new issuance id
//   and revives nothing, even when made from a stale copy: children are pinned to the parent's issuance.
// - Server-derived facts (who, which room, what time) arrive in a separate context argument from anything
//   the client sent, so a caller can't let a command body supply them.
// - Comparisons are written so NaN and missing values fail closed.
import { isSafeEd25519Key, jcs } from "@workflare/events";

export interface AgentPrincipal {
  id: string;            // agent:<id>
  sponsor: string;       // user:<id> the agent acts for
  key_id: string;
  public_key: string;    // raw Ed25519, base64url
  created_at: number;
  revoked_at: number | null;
}

export interface Grant {
  id: string;
  principal: string;
  room: string;
  actions: string[];
  parent: string | null;
  parent_rev: number | null;
  parent_issuance: string | null;
  issued_by: string;     // root: the holder's sponsor; child: the parent's holder
  expires_at: number;    // ms, server clock
  rev: number;
  issuance: string;      // unique per revision; children pin it
  revoked_at: number | null;
}

/** Facts the server derived; never taken from a command. */
export interface AuthContext { principal: string; room: string; now: number }
/** What the command names. */
export interface GrantUse { action: string; grantId: string; grantRev: number }
/** Who is acting and when, for issuing grants. */
export interface ActorContext { actor: string; now: number }

export type DenyReason =
  | "no_grant" | "principal_revoked" | "wrong_principal" | "stale_rev" | "revoked" | "expired"
  | "wrong_room" | "action_not_granted" | "broken_chain";
export type Decision = { ok: true; grant: Grant } | { ok: false; reason: DenyReason };

export const MAX_CHAIN = 8;

const live = (p: AgentPrincipal | undefined): p is AgentPrincipal => p !== undefined && p.revoked_at === null;

export function authorize(
  ctx: AuthContext,
  use: GrantUse,
  lookup: (grantId: string) => Grant | undefined,
  principalOf: (principalId: string) => AgentPrincipal | undefined,
): Decision {
  const deny = (reason: DenyReason): Decision => ({ ok: false, reason });
  const leaf = lookup(use.grantId);
  if (!leaf) return deny("no_grant");
  if (!live(principalOf(ctx.principal))) return deny("principal_revoked");
  if (leaf.principal !== ctx.principal) return deny("wrong_principal");
  if (leaf.rev !== use.grantRev) return deny("stale_rev");

  const holders: AgentPrincipal[] = [];
  let g: Grant = leaf;
  for (let depth = 0; ; depth++) {
    const holder = principalOf(g.principal);
    if (!live(holder)) return deny("principal_revoked");
    holders.push(holder);
    if (g.revoked_at !== null) return deny("revoked");
    if (!(ctx.now < g.expires_at)) return deny("expired");
    if (g.room !== ctx.room) return deny("wrong_room");
    if (!g.actions.includes(use.action)) return deny("action_not_granted");
    if (g.parent === null) {
      if (g.issued_by !== holder.sponsor) return deny("broken_chain");
      if (!holders.every((h) => h.sponsor === holder.sponsor)) return deny("broken_chain");
      return { ok: true, grant: leaf };
    }
    const parent = lookup(g.parent);
    if (!parent || depth >= MAX_CHAIN || !linksTo(g, parent)) return deny("broken_chain");
    g = parent;
  }
}

function linksTo(child: Grant, parent: Grant): boolean {
  return child.parent_rev === parent.rev
    && child.parent_issuance === parent.issuance
    && child.room === parent.room
    && child.issued_by === parent.principal
    && child.expires_at <= parent.expires_at
    && child.actions.every((a) => parent.actions.includes(a));
}

export interface RootRequest { id: string; principal: string; room: string; actions: string[]; expires_at: number }

/** A root grant, issued by a human. authorize() only honours it if the actor is the principal's sponsor. */
export const issueRoot = (req: RootRequest, ctx: ActorContext): Grant => ({
  id: req.id, principal: req.principal, room: req.room, actions: [...req.actions],
  parent: null, parent_rev: null, parent_issuance: null, issued_by: ctx.actor,
  expires_at: req.expires_at, rev: 1, issuance: crypto.randomUUID(), revoked_at: null,
});

export interface DelegateRequest { id: string; principal: string; actions: string[]; expires_at: number }
export type DelegateResult =
  | { ok: true; grant: Grant }
  | { ok: false; reason: "parent_inactive" | "not_holder" | "actions_exceed_parent" | "outlives_parent" };

/** Hands on part of `parent`. The delegator is ctx.actor (server-derived), never a field of the request. */
export function delegate(parent: Grant, req: DelegateRequest, ctx: ActorContext): DelegateResult {
  if (parent.revoked_at !== null || !(ctx.now < parent.expires_at)) return { ok: false, reason: "parent_inactive" };
  if (ctx.actor !== parent.principal) return { ok: false, reason: "not_holder" };
  if (!req.actions.every((a) => parent.actions.includes(a))) return { ok: false, reason: "actions_exceed_parent" };
  if (!(req.expires_at <= parent.expires_at)) return { ok: false, reason: "outlives_parent" };
  return {
    ok: true,
    grant: {
      id: req.id, principal: req.principal, room: parent.room, actions: [...req.actions],
      parent: parent.id, parent_rev: parent.rev, parent_issuance: parent.issuance, issued_by: ctx.actor,
      expires_at: req.expires_at, rev: 1, issuance: crypto.randomUUID(), revoked_at: null,
    },
  };
}

export const revoke = (g: Grant, now: number): Grant => ({ ...g, revoked_at: now });

/**
 * A new revision of the same grant, with a new issuance id. Commands signed under an older revision stop
 * authorizing and children issued under any earlier issuance stay dead. Apply it to the stored row inside
 * the same storage transaction that writes it back (RoomDO's single-threaded storage makes that one step).
 */
export const regrant = (g: Grant, changes: Partial<Pick<Grant, "actions" | "expires_at">>, _now: number): Grant =>
  ({ ...g, ...changes, rev: g.rev + 1, issuance: crypto.randomUUID(), revoked_at: null });

/**
 * What an AgentDO signs to join a room. `nonce` is issued by RoomDO for one WebSocket connection and
 * consumed on first use whatever the outcome, so a signed sign-in can't be replayed on another connection.
 */
export interface SignIn { room_id: string; principal: string; key_id: string; nonce: string; ts: number }

export const signInPayload = (s: SignIn): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(jcs({ room_id: s.room_id, principal: s.principal, key_id: s.key_id, nonce: s.nonce, ts: s.ts })));

export type SignInResult =
  | { ok: true }
  | { ok: false; reason: "malformed" | "principal_revoked" | "wrong_key" | "wrong_room" | "wrong_nonce" | "stale" | "bad_signature" };

/** Strict base64url: URL alphabet only, no padding or whitespace, exact decoded length. */
function strictBase64url(s: string, bytes: number): Uint8Array<ArrayBuffer> | null {
  if (typeof s !== "string" || s.length !== Math.ceil((bytes * 4) / 3) || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const out = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  if (out.length !== bytes) return null;
  const re = btoa(String.fromCharCode(...out)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return re === s ? out : null;
}

/** Verifies an agent's sign-in against the nonce RoomDO issued for this connection. Never throws. A key
 *  isSafeEd25519Key refuses never verifies. */
export async function verifySignIn(
  principal: AgentPrincipal,
  msg: SignIn,
  sig: string,
  expected: { room_id: string; nonce: string; now: number; maxSkewMs?: number },
): Promise<SignInResult> {
  try {
    if (!msg || typeof msg !== "object" || !principal) return { ok: false, reason: "malformed" };
    if (principal.revoked_at !== null) return { ok: false, reason: "principal_revoked" };
    if (msg.principal !== principal.id || msg.key_id !== principal.key_id) return { ok: false, reason: "wrong_key" };
    if (msg.room_id !== expected.room_id) return { ok: false, reason: "wrong_room" };
    if (msg.nonce !== expected.nonce) return { ok: false, reason: "wrong_nonce" };
    if (!(Math.abs(expected.now - msg.ts) <= (expected.maxSkewMs ?? 60_000))) return { ok: false, reason: "stale" };
    const key = strictBase64url(principal.public_key, 32);
    const signature = strictBase64url(sig, 64);
    // WebCrypto accepts small-order keys, for which R = identity, S = 0 verifies any message (issue #35).
    if (!key || !signature || !isSafeEd25519Key(key)) return { ok: false, reason: "bad_signature" };
    const pub = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return (await crypto.subtle.verify("Ed25519", pub, signature, signInPayload(msg))) ? { ok: true } : { ok: false, reason: "bad_signature" };
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
}

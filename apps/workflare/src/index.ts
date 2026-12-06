// wf-app entry (ADR-1). Room routes are gated by Cloudflare Access; the Worker is the only place a
// principal is minted, and it overwrites every x-wf-* header before forwarding to RoomDO.
// A room WebSocket opens only for the room's members: the Worker reads WorkspaceDO's membership index and
// refuses a non-member, an unknown room, or an unreadable index with 403 before touching the RoomDO.
// Routes: POST /rooms creates a room: WorkspaceDO mints its id, the caller becomes creator and first member, and the
// answer is 201 {room}. The optional body {name} is a display name the RoomDO keeps beside its log, never in it.
// POST /rooms takes an optional Idempotency-Key ([A-Za-z0-9_-]{1,64}, scoped to the caller): a repeat with the same
// body answers 201 with the same id, minting nothing and re-trying the RoomDO create; with another body it answers 422.
// GET /rooms lists the caller's rooms with their display names; GET /me answers the caller's principal.
// GET /rooms/:id/ws opens the room socket. Members are added and removed by room commands over that socket.
// No room route answers differently for a room the caller isn't in than for one that doesn't exist (issue #16):
// ids are minted, the socket route answers 403 for both, and every other /rooms/:id path is 404 for any id.
// Dev and preview only, when WF_FIXTURES is "1" (issue #36): POST /rooms/:id/fixture starts the Friday replay (fixture.ts)
// with the caller sponsoring its agents, answering 202, or 409 with the reason it can't. It replays at speed 1 unless
// ?speed=N (an integer, 1 to MAX_FIXTURE_SPEED) says otherwise; drift scores wall-clock minutes, so a sped-up replay
// shows no drift (fixture.ts, Clock). A bad speed is 400. DELETE stops it
// for the member who started it (204, else 409). Like the socket route, it answers 403 for a non-member or unknown
// room. Without WF_FIXTURES the path is 404 like any other.
// POST /rooms/:id/agent brings the real agent (agent.ts, issue #38) into the room with the caller as its sponsor: the
// Worker asks AgentDO for its key and calls RoomDO.admitAgent, which admits and grants it in one step; 204, or 409 with
// the reason. A repeat renews the grant. Like the socket route, it answers 403 for a non-member or unknown room.
// GET /rooms/:id/docs/:doc/ws (issue #86) opens a live doc's socket: the same Origin check, Access principal and
// WorkspaceDO membership gate as the room socket (403 for a non-member or unknown room), a minted doc id (UUIDv4, else
// 400), then RoomDO.docLookup: a doc the room never created is 404 here, so no DocDO is ever addressed for it, and
// over DOC_LOOKUP_RATE per principal per minute is 429. Then the request goes to DocDO `${room}:${doc}` with
// x-wf-principal and x-wf-room set here and nothing else x-wf-*. This file is the only one that sets x-wf-principal
// toward DocDO (scripts/principal-setters.sh). The DocDO answers a plain GET from a member 426, the membership probe.
// GET /rooms/:id/docs/:doc/proposals/<sha256> (issue #87) goes the same way to the DocDO, which answers a member with that
// proposal's update bytes and what it replaces, once a decision.request has bound it. POST /rooms/:id/fixture/proposal
// {doc, find, replace} (WF_FIXTURES only) has a fixture agent, sponsored by the caller, propose that edit (fixture.ts).
// GET /rooms/:id/verify (issue #51) answers a member with RoomDO.verify(): the chain checked against the latest R2
// anchor and each agent command's sig, as ids, seqs and hashes. 403 for a non-member or unknown room.
// Passkey step-up (issue #84), all on the request's own origin and WF_RP_ID (503 when it isn't set):
// GET /passkeys lists the caller's passkeys. POST /passkeys/options opens a registration ceremony in WorkspaceDO (with an
// assertion challenge when the caller already holds a passkey); POST /passkeys {registration, assertion?} completes
// it. A first passkey needs a fresh Access sign-in (409 reauth_required otherwise). POST
// /rooms/:id/decisions/:decision/step-up answers the decision's sponsor with the WebAuthn options that approve it,
// with their passkeys from WorkspaceDO handed to RoomDO; 403 for a non-member or unknown room like the socket route,
// 409 with the reason otherwise. The approval itself is decision.resolve over the room socket.
// Passkey recovery (issue #110), same origin and RP ID rules: GET /passkeys also says whether the caller holds a live
// recovery code. POST /passkeys answers a first passkey with its recovery code, the one time it is shown; a person who
// held passkeys before and now holds none gets 409 recovery_required instead. POST /passkeys/confirm {purpose: "code"}
// or {purpose: "remove", id} answers assertion options; POST /passkeys/recovery-code {assertion} then issues a new code,
// and POST /passkeys/remove {id, assertion} removes a passkey that isn't the caller's last. POST /passkeys/recover/options
// (fresh sign-in) and POST /passkeys/recover {code, registration} replace every passkey the caller holds with the new one
// and issue a new code, RECOVERY_RATE times an hour at most. After a removal or a recovery, WorkspaceDO tells each room the
// index lists the caller in from its alarm (RoomDO.passkeysChanged). Answers carrying a code are Cache-Control: no-store.
import { z } from "zod";
import { getAgentByName } from "agents";
import { accessPrincipal } from "./access.ts";
import { AGENT_ACTIONS, GRANT_TTL_MS, REAL_AGENT } from "./agent.ts";
import { ROOM_ID } from "./ids.ts";
import { MAX_FIND, MAX_REPLACE } from "./proposal.ts";
import { DOC_ID, sha256Hex } from "@workflare/events";
import { MAX_CREATE_BODY_BYTES, MAX_PASSKEY_BODY_BYTES, MAX_ROOM_NAME } from "./limits.ts";
import { WORKSPACE, type ConfirmOptions, type Minted, type PasskeyOptions } from "./workspace.ts";
import type { StepUpOptions } from "./room.ts";

export { AgentDO } from "./agent.ts";
export { DocDO } from "./doc.ts";
export { FixtureDO } from "./fixture.ts";
export { RoomDO } from "./room.ts";
export { WorkspaceDO } from "./workspace.ts";

const SOCKET_PATH = /^\/rooms\/([^/]+)\/ws$/;
const FIXTURE_PATH = /^\/rooms\/([^/]+)\/fixture$/;
const AGENT_PATH = /^\/rooms\/([^/]+)\/agent$/;
const VERIFY_PATH = /^\/rooms\/([^/]+)\/verify$/;
/** A doc's socket, or one of its proposals' bytes (issue #87). */
const DOC_SOCKET_PATH = /^\/rooms\/([^/]+)\/docs\/([^/]+)\/(ws|proposals\/[0-9a-f]{64})$/;
const FIXTURE_PROPOSAL_PATH = /^\/rooms\/([^/]+)\/fixture\/proposal$/;
const STEP_UP_PATH = /^\/rooms\/([^/]+)\/decisions\/([A-Za-z0-9_-]{1,64})\/step-up$/;
/** Methods each non-socket route answers, as its Allow header. */
const ROUTES = new Map([["/me", "GET"], ["/rooms", "GET, POST"], ["/passkeys", "GET, POST"], ["/passkeys/options", "POST"],
  ["/passkeys/confirm", "POST"], ["/passkeys/recovery-code", "POST"], ["/passkeys/remove", "POST"], ["/passkeys/recover/options", "POST"],
  ["/passkeys/recover", "POST"]]);
// The command_id charset. Two Idempotency-Key headers arrive joined by ", " and so fail it too.
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,64}$/;
/** The fastest ?speed= the fixture route takes. RoomDO's rate limit still paces each agent, so ~20 s is the floor. */
export const MAX_FIXTURE_SPEED = 1000;

// The display name is free text: it goes to RoomDO storage only, never into an event. One line of text: no control
// characters, line or paragraph separators, or bidi embedding/override/isolate controls (which can spoof a name).
const FixtureProposalBody = z.strictObject({ doc: z.string().regex(DOC_ID), find: z.string().min(1).max(MAX_FIND), replace: z.string().max(MAX_REPLACE) });
const MAX_PROPOSAL_BODY_BYTES = 32_768;

const CreateBody = z.strictObject({
  name: z.string().transform((s) => s.normalize("NFC").trim())
    .pipe(z.string().min(1).max(MAX_ROOM_NAME).regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]*$/u)).optional(),
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    const socket = SOCKET_PATH.exec(url.pathname);
    const fixture = env.WF_FIXTURES === "1" ? FIXTURE_PATH.exec(url.pathname) : null;
    const fixtureProposal = env.WF_FIXTURES === "1" ? FIXTURE_PROPOSAL_PATH.exec(url.pathname) : null;
    const agent = AGENT_PATH.exec(url.pathname);
    const verify = VERIFY_PATH.exec(url.pathname);
    const docSocket = DOC_SOCKET_PATH.exec(url.pathname);
    const stepUp = STEP_UP_PATH.exec(url.pathname);
    const proposalGet = docSocket !== null && docSocket[3] !== "ws";
    const allow = ROUTES.get(url.pathname) ?? (fixture ? "POST, DELETE" : agent || stepUp || fixtureProposal ? "POST" : verify || proposalGet ? "GET" : undefined);
    if (allow === undefined && socket === null && docSocket === null) return new Response("not found", { status: 404 });
    const room = socket?.[1] ?? fixture?.[1] ?? fixtureProposal?.[1] ?? agent?.[1] ?? verify?.[1] ?? stepUp?.[1] ?? docSocket?.[1];
    if (room !== undefined && !ROOM_ID.test(room)) return new Response("bad room id", { status: 400 });
    if (docSocket !== null && !DOC_ID.test(docSocket[2]!)) return new Response("bad doc id", { status: 400 });
    // Browsers always send Origin on WebSocket handshakes and cross-origin POSTs, and WebSockets have no CORS,
    // so this is what stops another site from driving a member's Access session (cross-site WebSocket hijacking).
    const origin = req.headers.get("Origin");
    if (origin !== null && origin !== url.origin) return new Response("cross-origin request refused", { status: 403 });
    if (allow !== undefined && !allow.split(", ").includes(req.method)) return new Response("method not allowed", { status: 405, headers: { Allow: allow } });
    const auth = await accessPrincipal(req, env);
    if (!auth.ok) return new Response(auth.reason, { status: auth.status });
    if (url.pathname === "/me") return Response.json({ principal: auth.principal });
    if (url.pathname === "/rooms") return req.method === "POST" ? createRoom(req, env, auth.principal) : listRooms(env, auth.principal);
    if (url.pathname.startsWith("/passkeys")) return passkeyRoute(req, env, url, auth.principal, auth.iat);
    if (room === undefined) return new Response("not found", { status: 404 });
    if (!(await isMember(env, room, auth.principal))) return new Response("forbidden", { status: 403 });
    if (fixture) return fixtureRoute(req, env, room, auth.principal);
    if (fixtureProposal) return fixtureProposalRoute(req, env, room, auth.principal);
    if (agent) return agentRoute(env, room, auth.principal);
    if (verify) return verifyRoute(env, room);
    if (stepUp) return stepUpRoute(env, url, room, stepUp[2]!, auth.principal);
    const headers = new Headers(req.headers);
    for (const k of [...headers.keys()]) if (k.startsWith("x-wf-")) headers.delete(k);
    headers.set("x-wf-principal", auth.principal);
    headers.set("x-wf-room", room);
    if (docSocket !== null) {
      // Only a doc the room created reaches a DocDO: any other id would instantiate one per request.
      const found = await env.ROOM.getByName(room).docLookup(auth.principal, docSocket[2]!);
      if (found === "rate_limited") return new Response("rate_limited", { status: 429 });
      if (found === "missing") return new Response("no such doc", { status: 404 });
      return env.DOC.getByName(`${room}:${docSocket[2]!}`).fetch(new Request(req, { headers }));
    }
    return env.ROOM.getByName(room).fetch(new Request(req, { headers }));
  },
} satisfies ExportedHandler<Env>;

/** POST /rooms. The id is minted and recorded in WorkspaceDO, within the creator's limits, before any RoomDO is
 *  addressed, so a refused create never instantiates one. */
async function createRoom(req: Request, env: Env, principal: string): Promise<Response> {
  const key = req.headers.get("Idempotency-Key");
  if (key !== null && !IDEMPOTENCY_KEY.test(key)) return new Response("bad idempotency key", { status: 400 });
  const text = await readCapped(req, MAX_CREATE_BODY_BYTES);
  if (text === null) return new Response("body too large", { status: 413 });
  let input: unknown = {};
  try { if (text !== "") input = JSON.parse(text); } catch { return new Response("bad body", { status: 400 }); }
  const body = CreateBody.safeParse(input);
  if (!body.success) return new Response("bad body", { status: 400 });
  const name = body.data.name ?? null;
  // "Same request" means the same display name after parsing: v1 is NFC + trim, and an absent name is null.
  const idem = key === null ? null : { key, digest: await sha256Hex(name === null ? "v1:-" : `v1:+${name}`) };
  let minted: Minted;
  try {
    minted = await env.WORKSPACE.getByName(WORKSPACE).mintRoom(principal, idem);
  } catch (e) {
    console.error("room directory unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
  if (!minted.ok) return new Response(minted.reason, { status: minted.reason === "key_reused" ? 422 : 429 });
  const { room } = minted;
  try {
    if (!(await env.ROOM.getByName(room).create(room, principal, name))) throw new Error("minted room id already in use");
  } catch (e) {
    console.error("room create failed; its directory row stays", e);
    return new Response("unavailable", { status: 503 });
  }
  return Response.json({ room }, { status: 201 });
}

/** POST or DELETE /rooms/:id/fixture, for a member of `room`. The caller's Access principal is the sponsor and the
 *  only one who can stop the replay; nothing in the request names a principal. */
async function fixtureRoute(req: Request, env: Env, room: string, principal: string): Promise<Response> {
  const fx = env.FIXTURE.getByName(room);
  try {
    if (req.method === "DELETE") return (await fx.stop(principal)) ? new Response(null, { status: 204 }) : new Response("no replay to stop", { status: 409 });
    const raw = new URL(req.url).searchParams.get("speed");
    const speed = raw === null ? 1 : /^[1-9][0-9]{0,3}$/.test(raw) ? Number(raw) : NaN;
    if (!(speed >= 1 && speed <= MAX_FIXTURE_SPEED)) return new Response("bad speed", { status: 400 });
    const started = await fx.start(room, principal, { speed });
    return started.ok ? new Response(null, { status: 202 }) : new Response(started.reason, { status: 409 });
  } catch (e) {
    console.error("fixture runner unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
}

/** POST /rooms/:id/fixture/proposal {doc, find, replace}, for a member of `room` (issue #87; dev and preview only): a
 *  fixture agent the caller sponsors proposes that edit to the doc, as a doc.edit decision the caller resolves. 202, or
 *  409 with the reason. */
async function fixtureProposalRoute(req: Request, env: Env, room: string, principal: string): Promise<Response> {
  const text = await readCapped(req, MAX_PROPOSAL_BODY_BYTES);
  if (text === null) return new Response("body too large", { status: 413 });
  let input: unknown;
  try { input = JSON.parse(text); } catch { return new Response("bad body", { status: 400 }); }
  const body = FixtureProposalBody.safeParse(input);
  if (!body.success) return new Response("bad body", { status: 400 });
  try {
    // As for a doc socket: only a doc the room created reaches a DocDO.
    const found = await env.ROOM.getByName(room).docLookup(principal, body.data.doc);
    if (found === "rate_limited") return new Response("rate_limited", { status: 429 });
    if (found === "missing") return new Response("no such doc", { status: 404 });
    const r = await env.FIXTURE.getByName(room).propose(room, principal, body.data);
    return r.ok ? Response.json({ decision: r.decision }, { status: 202 }) : new Response(r.reason, { status: 409 });
  } catch (e) {
    console.error("fixture proposal unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
}

/** POST /rooms/:id/agent, for a member of `room`: admits the real agent with the caller's Access principal as sponsor. */
async function agentRoute(env: Env, room: string, principal: string): Promise<Response> {
  try {
    const key = await (await getAgentByName(env.AGENT, REAL_AGENT.slice("agent:".length))).publicKey(room);
    const admitted = await env.ROOM.getByName(room).admitAgent(principal, key, { actions: [...AGENT_ACTIONS], expires_at: Date.now() + GRANT_TTL_MS });
    return admitted.ok ? new Response(null, { status: 204 }) : new Response(admitted.reason, { status: 409 });
  } catch (e) {
    console.error("agent admission unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
}

/** GET /rooms/:id/verify, for a member of `room` (issue #51): the chain checked against the latest R2 anchor, and each
 *  applied agent command's sig. 200 whatever the result; the body says ok or names the break. */
async function verifyRoute(env: Env, room: string): Promise<Response> {
  try {
    return Response.json(await env.ROOM.getByName(room).verify());
  } catch (e) {
    console.error("verify unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
}

/** The passkey routes for `principal` (issues #84, #110), on this request's origin. */
async function passkeyRoute(req: Request, env: Env, url: URL, principal: string, iat: number): Promise<Response> {
  const rpID = env.WF_RP_ID;
  if (!rpID) return new Response("step_up_unconfigured", { status: 503 });
  const workspace = env.WORKSPACE.getByName(WORKSPACE);
  try {
    if (req.method === "GET") {
      const [passkeys, recovery_code] = await Promise.all([workspace.passkeys(principal), workspace.hasRecoveryCode(principal)]);
      return Response.json({ passkeys, recovery_code });
    }
    if (url.pathname === "/passkeys/options" || url.pathname === "/passkeys/recover/options") {
      // The RPC stub's type drops the WebAuthn option types; the value is plain JSON.
      const r = (await (url.pathname === "/passkeys/options"
        ? workspace.passkeyOptions(principal, rpID, url.origin, iat) : workspace.recoverOptions(principal, rpID, url.origin, iat))) as unknown as PasskeyOptions;
      return r.ok ? Response.json({ registration: r.registration, authentication: r.authentication }) : new Response(r.reason, { status: 409 });
    }
    const text = await readCapped(req, MAX_PASSKEY_BODY_BYTES);
    if (text === null) return new Response("body too large", { status: 413 });
    const input = (() => { try { return JSON.parse(text) as unknown; } catch { return null; } })();
    if (url.pathname === "/passkeys") {
      const body = PasskeyBody.safeParse(input);
      if (!body.success) return new Response("bad body", { status: 400 });
      const r = await workspace.addPasskey(principal, rpID, url.origin, iat, body.data as never);
      return r.ok ? noStore({ id: r.id, recovery_code: r.recovery_code }, 201) : new Response(r.reason, { status: 409 });
    }
    if (url.pathname === "/passkeys/confirm") {
      const body = ConfirmBody.safeParse(input);
      if (!body.success) return new Response("bad body", { status: 400 });
      const r = (await workspace.confirmOptions(principal, rpID, url.origin, body.data)) as unknown as ConfirmOptions;
      return r.ok ? Response.json({ authentication: r.authentication }) : new Response(r.reason, { status: 409 });
    }
    if (url.pathname === "/passkeys/recovery-code") {
      const body = CodeBody.safeParse(input);
      if (!body.success) return new Response("bad body", { status: 400 });
      const r = await workspace.replaceRecoveryCode(principal, rpID, url.origin, body.data.assertion as never);
      return r.ok ? noStore({ recovery_code: r.recovery_code }, 201) : new Response(r.reason, { status: 409 });
    }
    if (url.pathname === "/passkeys/remove") {
      const body = RemoveBody.safeParse(input);
      if (!body.success) return new Response("bad body", { status: 400 });
      const r = await workspace.removePasskey(principal, rpID, url.origin, body.data.id, body.data.assertion as never);
      return r.ok ? new Response(null, { status: 204 }) : new Response(r.reason, { status: 409 });
    }
    const body = RecoverBody.safeParse(input);
    if (!body.success) return new Response("bad body", { status: 400 });
    const r = await workspace.recover(principal, rpID, url.origin, iat, body.data.code, body.data.registration as never);
    if (!r.ok) return new Response(r.reason, { status: 409 });
    return noStore({ id: r.id, recovery_code: r.recovery_code, removed: r.removed }, 201);
  } catch (e) {
    console.error("passkeys unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
}

/** A JSON answer that carries a recovery code: never stored by a cache or the browser. */
const noStore = (body: unknown, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const WebAuthnJSON = z.record(z.string(), z.unknown());
const PasskeyBody = z.strictObject({ registration: WebAuthnJSON, assertion: WebAuthnJSON.optional() });
/** A credential id as WebAuthn gives it: base64url. */
const CredentialId = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/);
const ConfirmBody = z.discriminatedUnion("purpose", [
  z.strictObject({ purpose: z.literal("code") }), z.strictObject({ purpose: z.literal("remove"), id: CredentialId }),
]);
const CodeBody = z.strictObject({ assertion: WebAuthnJSON });
const RemoveBody = z.strictObject({ id: CredentialId, assertion: WebAuthnJSON });
const RecoverBody = z.strictObject({ code: z.string().max(100), registration: WebAuthnJSON });

/** POST /rooms/:id/decisions/:decision/step-up, for a member of `room` (issue #84): the options that approve the
 *  decision with the caller's passkey, on this request's origin. */
async function stepUpRoute(env: Env, url: URL, room: string, decision: string, principal: string): Promise<Response> {
  const rpID = env.WF_RP_ID;
  if (!rpID) return new Response("step_up_unconfigured", { status: 503 });
  try {
    const { creds, gen } = await env.WORKSPACE.getByName(WORKSPACE).stepUpCredentials(principal);
    const r = (await env.ROOM.getByName(room).stepUpOptions(principal, decision, url.origin, rpID, creds, gen)) as unknown as StepUpOptions;
    return r.ok ? Response.json({ options: r.options, tier: r.tier, phrase: r.phrase }) : new Response(r.reason, { status: 409 });
  } catch (e) {
    console.error("step-up unavailable", e);
    return new Response("unavailable", { status: 503 });
  }
}

/** GET /rooms: the rooms WorkspaceDO's index lists for `principal` that the RoomDO also confirms, with display names.
 *  Only the caller's own rooms are ever contacted, so the answer says nothing about rooms they aren't in. Bounded
 *  per principal (issue #21), since each room listed costs one RoomDO.summary call. */
async function listRooms(env: Env, principal: string): Promise<Response> {
  const workspace = env.WORKSPACE.getByName(WORKSPACE);
  let ids: string[];
  try {
    if (!(await workspace.allowList(principal))) return new Response("list_rate", { status: 429 });
    ids = await workspace.roomsOf(principal);
  } catch (e) {
    console.error("membership index unreadable", e);
    return new Response("unavailable", { status: 503 });
  }
  const rooms = await Promise.all(ids.map(async (room) => {
    try {
      const s = await env.ROOM.getByName(room).summary(principal);
      return s === null ? null : { room, name: s.name };
    } catch (e) {
      console.error("room summary unavailable; left out of the list", e);
      return null;
    }
  }));
  return Response.json({ rooms: rooms.filter((r) => r !== null) });
}

/** The request body as text, or null once it passes `max` bytes. */
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(bytes);
}

/** Fails closed: an unknown room, a non-member, or an index that can't be read all answer false. */
async function isMember(env: Env, room: string, principal: string): Promise<boolean> {
  try {
    return (await env.WORKSPACE.getByName(WORKSPACE).isMember(room, principal)) === true;
  } catch (e) {
    console.error("membership index unreadable", e);
    return false;
  }
}

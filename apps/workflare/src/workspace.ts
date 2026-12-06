// WorkspaceDO: the workspace directory. It mints room ids (issue #16) and holds the room-membership index the
// Worker gate reads, so a non-member is refused without the room's DO ever being contacted.
// Invariants:
// - Room ids are minted here, never chosen by a client. `directory` records every id minted, with its creator,
//   before the Worker contacts the RoomDO; a create that then fails keeps its row forever (no DELETE, issue #22).
//   The row counts against MAX_ROOMS_PER_CREATOR only while confirmed (a `rooms` row exists) or still an
//   unexpired reservation (created within RESERVATION_GRACE_MS); ROOM_CREATE_RATE counts it either way, since
//   that limit bounds RoomDO instantiation, not the lifetime total.
// - mintRoom checks the creator's limits and inserts with no await in between, so concurrent creates can't overshoot.
// - Idempotency keys (issue #18) are scoped to the creator: unique on (creator, idem_key), stored only here, never in
//   an event. A repeat of (creator, key) with the same request digest returns the held id without minting or counting
//   against the limits; with a different digest it is refused and nothing changes. A key is bound only when it mints.
// - The index is derived. Each RoomDO owns its members table and the member.* events; it pushes its full member
//   set here, tagged with its head seq, after every membership commit and again from its alarm.
// - A push older than the stored seq is ignored, so a reordered push can't restore a removed member. A push at the
//   stored seq is applied: every push at one seq carries the same committed set, and a revoke reserves the seq of
//   its member.left, so a removal that never committed is corrected by the room's next push instead of sticking.
// - RoomDO revokes here before it commits member.left and pushes after it commits member.joined, so the index can
//   lag only toward "not a member". RoomDO re-checks its own table on connect and per command regardless.
// - Idempotency-Key replays and GET /rooms are each bounded by their own in-memory per-principal request rate
//   (issue #21), separate from the creation limits above: a replay never spends MAX_ROOMS_PER_CREATOR or
//   ROOM_CREATE_RATE, and a rate refusal never differs by room existence (issue #16).
// - Passkeys (issue #84) are per person and cross-room, so they live here: `passkeys` holds each credential's public key,
//   owned by the Access principal that registered it. A person's first passkey needs only a fresh Access sign-in
//   (BOOTSTRAP_FRESH_MS, so a stolen session cookie, which keeps its old iat, can't enrol one); every later one also needs
//   an assertion from a passkey they already hold, so a hijacked session can't add the attacker's. That rule is checked
//   again in the same synchronous block as the INSERT, after every await, so a stale or concurrent bootstrap can't slip
//   past a passkey registered meanwhile. Each principal has one live ceremony: a challenge row (registration, plus an
//   assertion challenge when they hold a passkey) and the origin that asked, consumed before any await.
//   WebAuthn's user.id is random bytes kept per principal; nothing personal goes to the authenticator. Counters are
//   not tracked (synced passkeys report 0); the single-use challenge is what stops a replay.
// - Recovery (issue #110). A person's first passkey also issues a recovery code: RECOVERY_CODE_CHARS Crockford base32
//   characters (128 bits), shown once and stored only as the SHA-256 of its normalized form in `passkey_recovery`,
//   one live code per person. That row also marks the person as enrolled: once it exists, holding no passkey no longer
//   lets a fresh sign-in alone add one (recovery_required), since a fresh Access sign-in is often silent while Google is
//   signed in. The only way back from zero is recover: a recovery ceremony (registration options, no assertion), a
//   fresh sign-in and the code, which in one synchronous block deletes every passkey they held, registers the new one
//   and replaces the code, so no window opens with zero passkeys. A person can remove a passkey, or replace their code,
//   only with an assertion from a passkey they hold, over a single-use challenge bound to that purpose; the last passkey
//   can't be removed, so the zero state never arises any other way. Rows for people who held passkeys before #110 are
//   made at construction with no code; they make one with an assertion. The code never leaves this DO except in the
//   one response that issues it.
// - Each removal or recovery moves the person's passkey generation (`passkey_gens`) on in the same transaction as the
//   delete, and in that transaction queues a notice for every room the index lists them in (`passkey_outbox`). The
//   alarm delivers them, PASSKEY_NOTICE_BATCH rooms per run, through RoomDO.passkeysChanged, so no request fans out to
//   an unbounded number of rooms, and a room that fails is retried rather than skipped. A newer notice replaces an
//   undelivered plain one (a removal's) for the same person, since the room keeps only the highest generation; a
//   recovery's carries its member.passkeys_reset and is kept. Who sees a reset is decided here, in the recovery's own
//   transaction: every room the index lists them in then, and no other, whenever the notice lands and whatever their
//   membership is by then. A room the index gains them in later (a membership push that lagged its commit) is sent
//   only their generation, so it still refuses old snapshots; it logs no reset, since nothing orders that join against
//   the recovery. The Worker reads the generation with their passkeys
//   (stepUpCredentials) when opening a step-up, so a room refuses a passkey snapshot taken before a change it has seen.
//   Recoveries are limited to RECOVERY_RATE per RECOVERY_WINDOW_MS per person, counted in `passkey_recoveries`.
//   An add, new code or removal confirmed by a passkey reads the generation before its awaits and goes ahead only if it
//   hasn't moved, so a recovery in between wins even when it re-registers the very passkey that confirmed.
// - RPC only. There is no fetch handler, so nothing outside wf-app reaches it.
import { DurableObject } from "cloudflare:workers";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { sha256Hex } from "@workflare/events";
import { mintRoomId } from "./ids.ts";
import {
  LIST_RATE, LIST_WINDOW_MS, MAX_LISTED_ROOMS, MAX_ROOMS_PER_CREATOR, RateWindow, REPLAY_RATE, REPLAY_WINDOW_MS,
  BOOTSTRAP_FRESH_MS, MAX_PASSKEYS, PASSKEY_CEREMONY_MS, PASSKEY_NOTICE_ATTEMPTS, PASSKEY_NOTICE_BATCH, PASSKEY_NOTICE_RETRY_MS,
  RECOVERY_CODE_CHARS, RECOVERY_RATE, RECOVERY_WINDOW_MS, RESERVATION_GRACE_MS, ROOM_CREATE_RATE, ROOM_CREATE_WINDOW_MS,
} from "./limits.ts";

export type Minted =
  | { ok: true; room: string }
  | { ok: false; reason: "room_limit" | "room_rate" | "key_reused" | "replay_rate" };

/** A POST /rooms Idempotency-Key and the digest of the request it was first sent with. */
export interface Idempotency { key: string; digest: string }

/** A stored passkey as a room needs it to check an assertion: the public key in base64url (issue #84). */
export interface PasskeyCredential { id: string; public_key: string; transports: string[] }

export type PasskeyOptions =
  | { ok: true; registration: PublicKeyCredentialCreationOptionsJSON; authentication: PublicKeyCredentialRequestOptionsJSON | null }
  | { ok: false; reason: "reauth_required" | "recovery_required" | "passkey_limit" | "recovery_limit" };

/** recovery_code is set when this passkey was the person's first: the one time the code is ever shown. */
export type PasskeyAdded =
  | { ok: true; id: string; recovery_code: string | null }
  | { ok: false; reason: "no_ceremony" | "reauth_required" | "recovery_required" | "assertion_required" | "invalid" | "passkey_limit" | "known_passkey" };

/** What a passkey confirmation is for (issue #110): replacing the recovery code, or removing one passkey. */
export type ConfirmPurpose = { purpose: "code" } | { purpose: "remove"; id: string };
export type ConfirmOptions =
  | { ok: true; authentication: PublicKeyCredentialRequestOptionsJSON } | { ok: false; reason: "no_passkey" | "unknown_passkey" | "last_passkey" };
export type CodeIssued = { ok: true; recovery_code: string } | { ok: false; reason: "no_ceremony" | "invalid" };
export type PasskeyRemoved = { ok: true; gen: number } | { ok: false; reason: "no_ceremony" | "invalid" | "unknown_passkey" | "last_passkey" | "same_passkey" };
export type Recovered =
  | { ok: true; id: string; recovery_code: string; removed: number; gen: number }
  | { ok: false; reason: "no_ceremony" | "reauth_required" | "invalid" | "wrong_code" | "known_passkey" | "recovery_limit" };

/** M1 has one workspace (plan: M1 scope). Room ids are not namespaced by workspace yet. */
export const WORKSPACE = "default";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (room TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS room_members (room TEXT NOT NULL, principal TEXT NOT NULL, PRIMARY KEY (room, principal));
CREATE TABLE IF NOT EXISTS directory (room TEXT PRIMARY KEY, creator TEXT NOT NULL, created_at INTEGER NOT NULL,
  idem_key TEXT, request_digest TEXT);
CREATE INDEX IF NOT EXISTS directory_creator ON directory(creator, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS directory_idem ON directory(creator, idem_key) WHERE idem_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, principal TEXT NOT NULL, public_key TEXT NOT NULL, transports TEXT NOT NULL,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS passkeys_principal ON passkeys(principal, created_at);
CREATE TABLE IF NOT EXISTS passkey_users (principal TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_ceremonies (principal TEXT PRIMARY KEY, register TEXT NOT NULL, assert TEXT, origin TEXT NOT NULL,
  expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_recovery (principal TEXT PRIMARY KEY, code_hash TEXT, issued_at INTEGER);
CREATE TABLE IF NOT EXISTS passkey_recover_ceremonies (principal TEXT PRIMARY KEY, register TEXT NOT NULL, origin TEXT NOT NULL,
  expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_confirms (principal TEXT PRIMARY KEY, purpose TEXT NOT NULL, challenge TEXT NOT NULL,
  origin TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_gens (principal TEXT PRIMARY KEY, gen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_outbox (principal TEXT NOT NULL, room TEXT NOT NULL, gen INTEGER NOT NULL, removed INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (principal, room, gen));
CREATE TABLE IF NOT EXISTS passkey_recoveries (principal TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS passkey_recoveries_principal ON passkey_recoveries(principal, at);
INSERT OR IGNORE INTO passkey_recovery (principal, code_hash, issued_at) SELECT DISTINCT principal, NULL, NULL FROM passkeys;
`;

export class WorkspaceDO extends DurableObject<Env> {
  // Request-rate bounds (issue #21), keyed by principal, in memory: they reset on eviction, which only shortens a
  // burst since this DO stays warm exactly while it is busy. A resettable cost bound, not a security invariant.
  private readonly replayWindows = new Map<string, RateWindow>();
  private readonly listWindows = new Map<string, RateWindow>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
    // A change whose notices were queued but whose alarm was never set (the isolate died in between) gets one now.
    if (ctx.storage.sql.exec("SELECT 1 FROM passkey_outbox LIMIT 1").toArray().length > 0) {
      void ctx.blockConcurrencyWhile(() => this.scheduleNotices());
    }
  }

  /** Mints a room id for `creator` and records it in the directory, unless that would pass the creator's lifetime or
   *  hourly limit. The lifetime count (MAX_ROOMS_PER_CREATOR) only includes a directory row that is confirmed (a
   *  `rooms` row exists, meaning RoomDO.create's first index push landed) or an unexpired reservation (minted
   *  within RESERVATION_GRACE_MS); the hourly count (ROOM_CREATE_RATE) includes every row regardless (issue #22).
   *  With `idem`, a key this creator already used returns its room instead, bounded by REPLAY_RATE (issue #21)
   *  rather than the creation limits, which a replay never spends, however old its reservation. The Worker is the
   *  only caller. */
  mintRoom(creator: string, idem: Idempotency | null = null): Minted {
    const sql = this.ctx.storage.sql;
    if (idem !== null) {
      const held = sql.exec<{ room: string; request_digest: string }>(
        "SELECT room, request_digest FROM directory WHERE creator = ? AND idem_key = ?", creator, idem.key).toArray()[0];
      if (held) {
        if (held.request_digest !== idem.digest) return { ok: false, reason: "key_reused" };
        if (!this.rateFor(this.replayWindows, creator, REPLAY_RATE, REPLAY_WINDOW_MS).hit(Date.now())) {
          return { ok: false, reason: "replay_rate" };
        }
        return { ok: true, room: held.room };
      }
    }
    const now = Date.now();
    const { total, recent } = sql.exec<{ total: number; recent: number }>(
      `SELECT count(*) FILTER (WHERE r.room IS NOT NULL OR d.created_at > ?) AS total,
              count(*) FILTER (WHERE d.created_at > ?) AS recent
       FROM directory d LEFT JOIN rooms r ON r.room = d.room
       WHERE d.creator = ?`,
      now - RESERVATION_GRACE_MS, now - ROOM_CREATE_WINDOW_MS, creator).one();
    if (total >= MAX_ROOMS_PER_CREATOR) return { ok: false, reason: "room_limit" };
    if (recent >= ROOM_CREATE_RATE) return { ok: false, reason: "room_rate" };
    const room = mintRoomId();
    sql.exec("INSERT INTO directory (room, creator, created_at, idem_key, request_digest) VALUES (?, ?, ?, ?, ?)",
      room, creator, now, idem?.key ?? null, idem?.digest ?? null);
    return { ok: true, room };
  }

  /** Whether `principal`'s GET /rooms rate allows one more summary fan-out (issue #21): LIST_RATE per
   *  LIST_WINDOW_MS. The Worker checks this before roomsOf and never fans out to RoomDO.summary if it refuses. */
  allowList(principal: string): boolean {
    return this.rateFor(this.listWindows, principal, LIST_RATE, LIST_WINDOW_MS).hit(Date.now());
  }

  private rateFor(windows: Map<string, RateWindow>, key: string, limit: number, windowMs: number): RateWindow {
    let w = windows.get(key);
    if (!w) windows.set(key, w = new RateWindow(limit, windowMs));
    return w;
  }

  /** The rooms the index lists `principal` in, newest first, at most MAX_LISTED_ROOMS. */
  roomsOf(principal: string): string[] {
    return this.ctx.storage.sql.exec<{ room: string }>(
      "SELECT m.room FROM room_members m LEFT JOIN directory d ON d.room = m.room WHERE m.principal = ? ORDER BY d.created_at DESC, m.room LIMIT ?",
      principal, MAX_LISTED_ROOMS).toArray().map((r) => r.room);
  }

  isMember(room: string, principal: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM room_members WHERE room = ? AND principal = ?", room, principal).toArray().length === 1;
  }

  /** Replaces the room's member set unless `seq` is older than the held seq (last push or revoke), and schedules any
   *  notices that backfills before it answers, so none is left queued with no alarm. */
  async syncRoom(room: string, seq: number, members: string[]): Promise<void> {
    const sql = this.ctx.storage.sql;
    let queued = false;
    this.ctx.storage.transactionSync(() => {
      const held = sql.exec<{ seq: number }>("SELECT seq FROM rooms WHERE room = ?", room).toArray()[0]?.seq ?? 0;
      if (!(seq >= held)) return;
      sql.exec("INSERT INTO rooms (room, seq) VALUES (?, ?) ON CONFLICT (room) DO UPDATE SET seq = excluded.seq", room, seq);
      const before = new Set(sql.exec<{ principal: string }>("SELECT principal FROM room_members WHERE room = ?", room).toArray().map((r) => r.principal));
      sql.exec("DELETE FROM room_members WHERE room = ?", room);
      for (const p of members) {
        sql.exec("INSERT INTO room_members (room, principal) VALUES (?, ?)", room, p);
        if (!before.has(p) && this.backfillNotices(room, p)) queued = true;
      }
    });
    if (queued) await this.scheduleNotices();
  }

  /** Drops one member ahead of the room committing member.left at `seq`; pushes older than that are then ignored. */
  revoke(room: string, principal: string, seq: number): void {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM room_members WHERE room = ? AND principal = ?", room, principal);
      sql.exec("INSERT INTO rooms (room, seq) VALUES (?, ?) ON CONFLICT (room) DO UPDATE SET seq = max(seq, excluded.seq)", room, seq);
    });
  }

  /** The registration options for `principal`'s next passkey, made on `origin` for `rpID`, and the assertion options
   *  they must also answer when they already hold one. Replaces any ceremony they had open. A first passkey needs a
   *  fresh Access sign-in (`iat` within BOOTSTRAP_FRESH_MS of now), and never to have held one before (issue #110). */
  async passkeyOptions(principal: string, rpID: string, origin: string, iat: number): Promise<PasskeyOptions> {
    const now = Date.now();
    const held = this.credentials(principal);
    if (held.length === 0 && this.enrolled(principal)) return { ok: false, reason: "recovery_required" };
    if (held.length === 0 && !(now - iat <= BOOTSTRAP_FRESH_MS)) return { ok: false, reason: "reauth_required" };
    if (held.length >= MAX_PASSKEYS) return { ok: false, reason: "passkey_limit" };
    const sql = this.ctx.storage.sql;
    const registration = await this.registrationOptions(principal, rpID, held);
    const authentication = held.length === 0 ? null : await generateAuthenticationOptions({
      rpID, userVerification: "required", timeout: PASSKEY_CEREMONY_MS, allowCredentials: held.map((c) => ({ id: c.id, transports: c.transports })),
    });
    sql.exec("INSERT OR REPLACE INTO passkey_ceremonies (principal, register, assert, origin, expires_at) VALUES (?, ?, ?, ?, ?)",
      principal, registration.challenge, authentication?.challenge ?? null, origin, Date.now() + PASSKEY_CEREMONY_MS);
    return { ok: true, registration, authentication };
  }

  /** Registers the passkey in `registration` for `principal`, answering their open ceremony on `origin`. */
  async addPasskey(principal: string, rpID: string, origin: string, iat: number,
    body: { registration: RegistrationResponseJSON; assertion?: AuthenticationResponseJSON }): Promise<PasskeyAdded> {
    const sql = this.ctx.storage.sql;
    // Consumed before any await: one ceremony, one attempt.
    const c = sql.exec<{ register: string; assert: string | null; origin: string; expires_at: number }>(
      "DELETE FROM passkey_ceremonies WHERE principal = ? RETURNING register, assert, origin, expires_at", principal).toArray()[0];
    if (!c || !(Date.now() < c.expires_at) || c.origin !== origin) return { ok: false, reason: "no_ceremony" };
    const gen = this.gen(principal);
    let provenKey: string | null = null;
    try {
      if (body.assertion !== undefined && c.assert !== null) provenKey = await this.verifyOwn(principal, body.assertion, c.assert, origin, rpID);
      const reg = await verifyRegistrationResponse({
        response: body.registration, expectedChallenge: c.register, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      });
      if (!reg.verified || crossOrigin(body.registration.response.clientDataJSON)) return { ok: false, reason: "invalid" };
      const cred = reg.registrationInfo.credential;
      const code = await newRecoveryCode();
      // No await from here to the INSERT: the bootstrap rule is decided on what is stored now.
      const held = this.credentials(principal).length;
      if (held === 0 && !(Date.now() - iat <= BOOTSTRAP_FRESH_MS)) return { ok: false, reason: "reauth_required" };
      if (held === 0 && this.enrolled(principal)) return { ok: false, reason: "recovery_required" };
      // The passkey that confirmed must still stand: a removal or recovery may have dropped it while we awaited, or
      // re-registered its id, even under the same key.
      if (held > 0 && !(provenKey !== null && this.stillConfirmed(principal, gen, body.assertion!.id, provenKey))) {
        return { ok: false, reason: "assertion_required" };
      }
      if (held >= MAX_PASSKEYS) return { ok: false, reason: "passkey_limit" };
      if (sql.exec("SELECT 1 FROM passkeys WHERE id = ?", cred.id).toArray().length > 0) return { ok: false, reason: "known_passkey" };
      this.ctx.storage.transactionSync(() => {
        this.insertPasskey(principal, cred, body.registration);
        if (held === 0) this.storeCode(principal, code.hash);
      });
      return { ok: true, id: cred.id, recovery_code: held === 0 ? code.code : null };
    } catch {
      // The library throws on any malformed or mismatched response.
      return { ok: false, reason: "invalid" };
    }
  }

  /** The registration options for a new passkey of `principal`'s, excluding `held`. */
  private async registrationOptions(principal: string, rpID: string, held: PasskeyCredential[]): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const sql = this.ctx.storage.sql;
    let userId = sql.exec<{ user_id: string }>("SELECT user_id FROM passkey_users WHERE principal = ?", principal).toArray()[0]?.user_id;
    if (userId === undefined) {
      userId = isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(32)));
      sql.exec("INSERT INTO passkey_users (principal, user_id) VALUES (?, ?)", principal, userId);
    }
    return generateRegistrationOptions({
      rpName: "Workflare", rpID, userName: "Workflare", userID: isoBase64URL.toBuffer(userId), attestationType: "none",
      excludeCredentials: held.map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" }, timeout: PASSKEY_CEREMONY_MS,
    });
  }

  private insertPasskey(principal: string, cred: { id: string; publicKey: Uint8Array<ArrayBuffer> }, registration: RegistrationResponseJSON): void {
    this.ctx.storage.sql.exec("INSERT INTO passkeys (id, principal, public_key, transports, created_at) VALUES (?, ?, ?, ?, ?)",
      cred.id, principal, isoBase64URL.fromBuffer(cred.publicKey), JSON.stringify(registration.response.transports ?? []), Date.now());
  }

  /** Whether `principal` has held a passkey since recovery codes exist (issue #110): a `passkey_recovery` row. */
  private enrolled(principal: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM passkey_recovery WHERE principal = ?", principal).toArray().length === 1;
  }

  /** Makes `hash` `principal`'s one live recovery code. */
  private storeCode(principal: string, hash: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO passkey_recovery (principal, code_hash, issued_at) VALUES (?, ?, ?) ON CONFLICT (principal) DO UPDATE SET code_hash = excluded.code_hash, issued_at = excluded.issued_at",
      principal, hash, Date.now());
  }

  /** Moves `principal`'s passkey generation on after a passkey of theirs is deleted, and returns the new one. */
  private bumpGen(principal: string): number {
    return this.ctx.storage.sql.exec<{ gen: number }>(
      "INSERT INTO passkey_gens (principal, gen) VALUES (?, 1) ON CONFLICT (principal) DO UPDATE SET gen = gen + 1 RETURNING gen", principal).one().gen;
  }

  /** `principal`'s passkeys and their passkey generation, read together: what the Worker hands a room opening a step-up,
   *  so the room can refuse a snapshot older than a removal or recovery it has heard of (issue #110). */
  stepUpCredentials(principal: string): { creds: PasskeyCredential[]; gen: number } {
    return { creds: this.credentials(principal), gen: this.gen(principal) };
  }

  /** `principal`'s passkey generation: 0 until a passkey of theirs is first deleted. */
  private gen(principal: string): number {
    return this.ctx.storage.sql.exec<{ gen: number }>("SELECT gen FROM passkey_gens WHERE principal = ?", principal).toArray()[0]?.gen ?? 0;
  }

  /** Whether the passkey that confirmed a change still stands: no removal or recovery since `gen` was read, before the
   *  confirmation's awaits, and `principal` still holds `id` with the `key` it verified against. */
  private stillConfirmed(principal: string, gen: number, id: string, key: string): boolean {
    return this.gen(principal) === gen && this.holds(principal, id, key);
  }

  /** Queues generation `gen` of `principal`'s passkeys for every room the index lists them in, replacing any plain
   *  notice not yet delivered. Runs inside the change's transaction; the caller then calls scheduleNotices. */
  private queueNotices(principal: string, gen: number, reset: { removed: number } | null): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM passkey_outbox WHERE principal = ? AND removed IS NULL", principal);
    sql.exec("INSERT INTO passkey_outbox (principal, room, gen, removed) SELECT principal, room, ?, ? FROM room_members WHERE principal = ?",
      gen, reset?.removed ?? null, principal);
  }

  /** Queues, for one room the index just gained `principal` in, their current passkey generation, with no reset: the
   *  index didn't list them there when any reset happened. Runs inside syncRoom's transaction. */
  private backfillNotices(room: string, principal: string): boolean {
    const gen = this.gen(principal);
    if (gen === 0) return false;
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO passkey_outbox (principal, room, gen) VALUES (?, ?, ?)", principal, room, gen);
    return true;
  }

  /** Runs the alarm now for a newly queued notice, pulling in one that waits on a retry's backoff: a change that drops
   *  a passkey must not wait behind another room's failure. */
  private async scheduleNotices(): Promise<void> {
    const now = Date.now();
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > now) await this.ctx.storage.setAlarm(now);
  }

  /** Delivers up to PASSKEY_NOTICE_BATCH queued passkey notices (issue #110), oldest first, and comes back for the rest.
   *  A notice whose room fails stays for a retry, until PASSKEY_NOTICE_ATTEMPTS, then is dropped and logged: that room
   *  keeps a stale step-up for at most STEP_UP_MS, and misses a reset event. */
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const batch = sql.exec<{ principal: string; room: string; gen: number; removed: number | null; attempts: number }>(
      "SELECT principal, room, gen, removed, attempts FROM passkey_outbox ORDER BY rowid LIMIT ?", PASSKEY_NOTICE_BATCH).toArray();
    const told = await Promise.allSettled(batch.map((n) => this.env.ROOM.getByName(n.room).passkeysChanged(n.principal, n.gen,
      n.removed === null ? null : { removed: n.removed })));
    let failed = false;
    told.forEach((t, i) => {
      const n = batch[i]!;
      if (t.status === "rejected" && n.attempts + 1 < PASSKEY_NOTICE_ATTEMPTS) {
        failed = true;
        console.error("room missed a passkey change; will retry", t.reason);
        sql.exec("UPDATE passkey_outbox SET attempts = attempts + 1 WHERE principal = ? AND room = ? AND gen = ?", n.principal, n.room, n.gen);
        return;
      }
      if (t.status === "rejected") console.error("room missed a passkey change; giving up", t.reason);
      sql.exec("DELETE FROM passkey_outbox WHERE principal = ? AND room = ? AND gen = ?", n.principal, n.room, n.gen);
    });
    // Backs off only when every notice left is a retry; one never tried yet, queued meanwhile, goes now.
    const fresh = sql.exec("SELECT 1 FROM passkey_outbox WHERE attempts = 0 LIMIT 1").toArray().length > 0;
    if (fresh || sql.exec("SELECT 1 FROM passkey_outbox LIMIT 1").toArray().length > 0) {
      const backoff = failed && !fresh;
      await this.ctx.storage.setAlarm(Date.now() + (backoff ? PASSKEY_NOTICE_RETRY_MS : 0));
      // A change committed while that write was in flight may have set an earlier alarm that the write then replaced;
      // its notice is in the outbox by now, so look again and make the last write the earlier one.
      if (backoff && sql.exec("SELECT 1 FROM passkey_outbox WHERE attempts = 0 LIMIT 1").toArray().length > 0) {
        await this.ctx.storage.setAlarm(Date.now());
      }
    }
  }

  /** Whether `principal` has made RECOVERY_RATE recoveries in the last RECOVERY_WINDOW_MS. */
  private recoveryLimited(principal: string): boolean {
    const since = Date.now() - RECOVERY_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM passkey_recoveries WHERE principal = ? AND at <= ?", principal, since);
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM passkey_recoveries WHERE principal = ?", principal).one().n >= RECOVERY_RATE;
  }

  /** `principal`'s live code's hash, or null. */
  private codeHash(principal: string): string | null {
    return this.ctx.storage.sql.exec<{ code_hash: string | null }>("SELECT code_hash FROM passkey_recovery WHERE principal = ?", principal).toArray()[0]?.code_hash ?? null;
  }

  /** Whether `principal` holds a live recovery code. */
  hasRecoveryCode(principal: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM passkey_recovery WHERE principal = ? AND code_hash IS NOT NULL", principal).toArray().length === 1;
  }

  /** The assertion options that confirm `confirm` with one of `principal`'s passkeys, on `origin` (issue #110).
   *  Replaces any confirmation they had open. Removing needs a passkey they hold that isn't their last, confirmed by
   *  another one, so the target is left out of the passkeys offered. */
  async confirmOptions(principal: string, rpID: string, origin: string, confirm: ConfirmPurpose): Promise<ConfirmOptions> {
    const held = this.credentials(principal);
    if (held.length === 0) return { ok: false, reason: "no_passkey" };
    if (confirm.purpose === "remove") {
      if (!held.some((c) => c.id === confirm.id)) return { ok: false, reason: "unknown_passkey" };
      if (held.length === 1) return { ok: false, reason: "last_passkey" };
    }
    const offered = confirm.purpose === "remove" ? held.filter((c) => c.id !== confirm.id) : held;
    const authentication = await generateAuthenticationOptions({
      rpID, userVerification: "required", timeout: PASSKEY_CEREMONY_MS, allowCredentials: offered.map((c) => ({ id: c.id, transports: c.transports })),
    });
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO passkey_confirms (principal, purpose, challenge, origin, expires_at) VALUES (?, ?, ?, ?, ?)",
      principal, purposeKey(confirm), authentication.challenge, origin, Date.now() + PASSKEY_CEREMONY_MS);
    return { ok: true, authentication };
  }

  /** Consumes `principal`'s open confirmation and checks that it was for `confirm` and that `assertion` answers it.
   *  Deleted before any await, so any outcome uses it up. */
  private async confirmed(principal: string, rpID: string, origin: string, confirm: ConfirmPurpose,
    assertion: AuthenticationResponseJSON): Promise<{ ok: true; key: string; gen: number } | { ok: false; reason: "no_ceremony" | "invalid" }> {
    const c = this.ctx.storage.sql.exec<{ purpose: string; challenge: string; origin: string; expires_at: number }>(
      "DELETE FROM passkey_confirms WHERE principal = ? RETURNING purpose, challenge, origin, expires_at", principal).toArray()[0];
    if (!c || !(Date.now() < c.expires_at) || c.origin !== origin || c.purpose !== purposeKey(confirm)) return { ok: false, reason: "no_ceremony" };
    const gen = this.gen(principal);
    try {
      const key = await this.verifyOwn(principal, assertion, c.challenge, origin, rpID);
      return key === null ? { ok: false, reason: "invalid" } : { ok: true, key, gen };
    } catch {
      // The library throws on any malformed or mismatched response.
      return { ok: false, reason: "invalid" };
    }
  }

  /** Replaces `principal`'s recovery code, confirmed by `assertion` (issue #110). The new code is in the answer only. */
  async replaceRecoveryCode(principal: string, rpID: string, origin: string, assertion: AuthenticationResponseJSON): Promise<CodeIssued> {
    // Read before any await: a code issued meanwhile, by another rotation or a recovery, wins, so no stale completion
    // hands back a code that is already dead.
    const held = this.codeHash(principal);
    const r = await this.confirmed(principal, rpID, origin, { purpose: "code" }, assertion);
    if (!r.ok) return r;
    const code = await newRecoveryCode();
    // A recovery while we awaited replaced every passkey and issued its own code, which stands: even one that
    // re-registered the confirming passkey moved the generation on.
    if (!this.stillConfirmed(principal, r.gen, assertion.id, r.key)) return { ok: false, reason: "invalid" };
    if (this.codeHash(principal) !== held) return { ok: false, reason: "invalid" };
    this.storeCode(principal, code.hash);
    return { ok: true, recovery_code: code.code };
  }

  /** Removes `principal`'s passkey `id`, confirmed by `assertion` (issue #110). Never their last. */
  async removePasskey(principal: string, rpID: string, origin: string, id: string, assertion: AuthenticationResponseJSON): Promise<PasskeyRemoved> {
    const r = await this.confirmed(principal, rpID, origin, { purpose: "remove", id }, assertion);
    if (!r.ok) return r;
    if (assertion.id === id) return { ok: false, reason: "same_passkey" };
    // Decided on what is stored now, after the await.
    const held = this.credentials(principal);
    if (!this.stillConfirmed(principal, r.gen, assertion.id, r.key)) return { ok: false, reason: "invalid" };
    if (!held.some((c) => c.id === id)) return { ok: false, reason: "unknown_passkey" };
    if (held.length === 1) return { ok: false, reason: "last_passkey" };
    let gen = 0;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM passkeys WHERE id = ? AND principal = ?", id, principal);
      gen = this.bumpGen(principal);
      this.queueNotices(principal, gen, null);
    });
    await this.scheduleNotices();
    return { ok: true, gen };
  }

  /** The registration options for a recovery (issue #110): no assertion, since the person may hold no working passkey,
   *  but a fresh Access sign-in. Replaces any recovery ceremony they had open. */
  async recoverOptions(principal: string, rpID: string, origin: string, iat: number): Promise<PasskeyOptions> {
    if (!(Date.now() - iat <= BOOTSTRAP_FRESH_MS)) return { ok: false, reason: "reauth_required" };
    if (this.recoveryLimited(principal)) return { ok: false, reason: "recovery_limit" };
    const registration = await this.registrationOptions(principal, rpID, []);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO passkey_recover_ceremonies (principal, register, origin, expires_at) VALUES (?, ?, ?, ?)",
      principal, registration.challenge, origin, Date.now() + PASSKEY_CEREMONY_MS);
    return { ok: true, registration, authentication: null };
  }

  /** Recovers `principal` with their recovery `code` (issue #110): deletes every passkey they hold, registers the one in
   *  `registration` and issues a new code, in one synchronous block after the last await. */
  async recover(principal: string, rpID: string, origin: string, iat: number, code: string, registration: RegistrationResponseJSON): Promise<Recovered> {
    const sql = this.ctx.storage.sql;
    // Consumed before any await: one ceremony, one guess.
    const c = sql.exec<{ register: string; origin: string; expires_at: number }>(
      "DELETE FROM passkey_recover_ceremonies WHERE principal = ? RETURNING register, origin, expires_at", principal).toArray()[0];
    if (!c || !(Date.now() < c.expires_at) || c.origin !== origin) return { ok: false, reason: "no_ceremony" };
    const typed = normalizeRecoveryCode(code);
    const typedHash = typed === null ? null : await sha256Hex(typed);
    let cred: { id: string; publicKey: Uint8Array<ArrayBuffer> };
    try {
      const reg = await verifyRegistrationResponse({
        response: registration, expectedChallenge: c.register, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      });
      if (!reg.verified || crossOrigin(registration.response.clientDataJSON)) return { ok: false, reason: "invalid" };
      cred = reg.registrationInfo.credential;
    } catch {
      return { ok: false, reason: "invalid" };
    }
    const next = await newRecoveryCode();
    // No await from here on: the sign-in, the code and the swap are decided on what is stored now.
    if (!(Date.now() - iat <= BOOTSTRAP_FRESH_MS)) return { ok: false, reason: "reauth_required" };
    if (this.recoveryLimited(principal)) return { ok: false, reason: "recovery_limit" };
    const held = sql.exec<{ code_hash: string | null }>("SELECT code_hash FROM passkey_recovery WHERE principal = ?", principal).toArray()[0]?.code_hash;
    if (typedHash === null || held === undefined || held === null || held !== typedHash) return { ok: false, reason: "wrong_code" };
    if (sql.exec("SELECT 1 FROM passkeys WHERE id = ? AND principal != ?", cred.id, principal).toArray().length > 0) {
      return { ok: false, reason: "known_passkey" };
    }
    let removed = 0;
    let gen = 0;
    this.ctx.storage.transactionSync(() => {
      removed = sql.exec("DELETE FROM passkeys WHERE principal = ?", principal).rowsWritten;
      gen = this.bumpGen(principal);
      sql.exec("DELETE FROM passkey_ceremonies WHERE principal = ?", principal);
      sql.exec("DELETE FROM passkey_confirms WHERE principal = ?", principal);
      this.insertPasskey(principal, cred, registration);
      this.storeCode(principal, next.hash);
      sql.exec("INSERT INTO passkey_recoveries (principal, at) VALUES (?, ?)", principal, Date.now());
      this.queueNotices(principal, gen, { removed });
    });
    await this.scheduleNotices();
    return { ok: true, id: cred.id, recovery_code: next.code, removed, gen };
  }

  /** Whether `assertion` answers `challenge` with a passkey `principal` holds: the public key it verified against, or
   *  null. A caller that awaits after this re-checks it with `stillConfirmed`, since a recovery can re-register the id. */
  private async verifyOwn(principal: string, assertion: AuthenticationResponseJSON, challenge: string, origin: string, rpID: string): Promise<string | null> {
    const own = this.credentials(principal).find((c) => c.id === assertion.id);
    if (!own || crossOrigin(assertion.response.clientDataJSON)) return null;
    const r = await verifyAuthenticationResponse({
      response: assertion, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id: own.id, publicKey: isoBase64URL.toBuffer(own.public_key), counter: 0 },
    });
    return r.verified ? own.public_key : null;
  }

  /** Whether `principal` holds passkey `id` with public key `key` now. */
  private holds(principal: string, id: string, key: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM passkeys WHERE principal = ? AND id = ? AND public_key = ?", principal, id, key).toArray().length === 1;
  }

  /** `principal`'s passkeys, oldest first: what a room snapshots when it opens a step-up. */
  credentials(principal: string): PasskeyCredential[] {
    return this.ctx.storage.sql.exec<{ id: string; public_key: string; transports: string }>(
      "SELECT id, public_key, transports FROM passkeys WHERE principal = ? ORDER BY created_at, id", principal).toArray()
      .map((r) => ({ id: r.id, public_key: r.public_key, transports: JSON.parse(r.transports) as string[] }));
  }

  /** `principal`'s passkeys as the UI lists them. */
  passkeys(principal: string): { id: string; created_at: number }[] {
    return this.ctx.storage.sql.exec<{ id: string; created_at: number }>(
      "SELECT id, created_at FROM passkeys WHERE principal = ? ORDER BY created_at, id", principal).toArray();
  }
}

const purposeKey = (c: ConfirmPurpose): string => (c.purpose === "code" ? "code" : `remove:${c.id}`);

/** Crockford base32: no I, L, O or U, so a code read aloud or retyped survives. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A fresh recovery code: 128 random bits as RECOVERY_CODE_CHARS Crockford base32 characters, in groups of five with a
 *  last group of six for reading, and the SHA-256 that is all WorkspaceDO keeps of it. */
export async function newRecoveryCode(): Promise<{ code: string; hash: string }> {
  let bits = 0n;
  for (const b of crypto.getRandomValues(new Uint8Array(16))) bits = (bits << 8n) | BigInt(b);
  // 128 bits, padded to 130 so the last character carries the low three.
  bits <<= 2n;
  let raw = "";
  for (let i = RECOVERY_CODE_CHARS - 1; i >= 0; i--) raw += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)];
  return { code: raw.match(/.{5}(?=.{6})|.+$/g)!.join("-"), hash: await sha256Hex(raw) };
}

/** A typed recovery code in the form its hash was taken over, or null when it can't be one. Case, spaces and dashes
 *  don't matter, and O, I and L read as 0, 1 and 1, as Crockford base32 has it. */
export function normalizeRecoveryCode(typed: string): string | null {
  const s = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === RECOVERY_CODE_CHARS && [...s].every((ch) => CROCKFORD.includes(ch)) ? s : null;
}

/** Whether a response's clientDataJSON says it came from a cross-origin frame, which the app never is (issue #84). */
export function crossOrigin(clientDataJSON: string): boolean {
  try {
    return (JSON.parse(new TextDecoder().decode(isoBase64URL.toBuffer(clientDataJSON))) as { crossOrigin?: unknown }).crossOrigin === true;
  } catch {
    return true;
  }
}

// Spike 5 (issue #82): one Yjs doc per hibernating DocDO, synced over y-protocols sync + awareness frames that this
// file handles itself (option b). Nothing here survives a hibernation in memory except the sockets and their
// attachments: the doc reloads from SQLite on the next frame, and awareness lives in SQLite keyed by Yjs clientID.
import { DurableObject } from "cloudflare:workers";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
/** SQLite rows cap at 2 MB; snapshot chunks stay well under. */
export const CHUNK_BYTES = 1_000_000;
/** Fold the update log into the snapshot once it holds this many rows or bytes. */
const COMPACT_ROWS = 500;
const COMPACT_BYTES = 1_000_000;
/** The platform's own WebSocket message limit (32 MiB since 2025-10-31). A full-state sync step 2 is one frame, so a
 *  lower cap would stop a peer from seeding or recovering a doc bigger than the cap. */
const MAX_FRAME_BYTES = 32 * 1_048_576;
/** A well-behaved client sends one awareness entry, its own; a few hundred bytes of presence. */
const MAX_AWARENESS_BYTES = 65_536;
const MAX_AWARENESS_ENTRIES = 8;
// Open sockets per principal and per doc. The doc cap bounds a newcomer's awareness snapshot at 64 × 64 KiB = 4 MiB.
const MAX_SOCKETS_PER_PRINCIPAL = 8;
const MAX_SOCKETS = 64;
// A newcomer's awareness snapshot goes out in frames of about this size, so no room size can push it past the cap.
const AWARENESS_BATCH_BYTES = 1_048_576;
const RATE_LIMIT = 600; // frames per window per principal: typing at 10 Hz plus awareness, with room to spare
const RATE_WINDOW_MS = 60_000;
const CONNECT_RATE = 10; // upgrades per window per principal, as RoomDO (apps/workflare/src/limits.ts)
// Frame bytes per window per principal: two full-state syncs at the frame cap. Each big update re-snapshots the doc.
const BYTE_BUDGET = 64 * 1_048_576;
const PRINCIPAL = /^(user|agent):[A-Za-z0-9._@-]{1,128}$/;
/** `${room}:${doc}`: a room holds many docs, each its own DocDO (spike finding; see README). */
const DOC_NAME = /^([A-Za-z0-9_-]{1,64}):([A-Za-z0-9_-]{1,64})$/;

// The CHECKs hold rows to CHUNK_BYTES, under the platform's 2 MB row limit, which local workerd doesn't enforce.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS members (principal TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS snapshot (i INTEGER PRIMARY KEY, data BLOB NOT NULL CHECK (length(data) <= 1000000));
CREATE TABLE IF NOT EXISTS updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL CHECK (length(data) <= 1000000));
CREATE TABLE IF NOT EXISTS awareness (client INTEGER PRIMARY KEY, principal TEXT NOT NULL, clock INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stats (k TEXT PRIMARY KEY, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rate (principal TEXT NOT NULL, kind TEXT NOT NULL, t INTEGER NOT NULL, n INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rate_by ON rate (principal, kind, t);
CREATE INDEX IF NOT EXISTS rate_t ON rate (t);
`;

/** A socket is tied to one principal and, once known, one Yjs clientID (the #421 fix). */
type Attachment = { principal: string; client: number; step1?: true };
type Entry = { client: number; clock: number; state: string };

export class DocDO extends DurableObject<Env> {
  private doc: Y.Doc | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(SCHEMA);
      this.bump("boots");
      // A client with no open socket left while we slept: the close that wakes us is already gone from
      // getWebSockets() here, so clear its state now and tell the peers, or webSocketClose finds nothing to clear.
      const live = new Set(this.sockets().map((s) => this.att(s).client));
      for (const e of ctx.storage.sql.exec<Entry>("SELECT client, clock, state FROM awareness").toArray()) {
        if (!live.has(e.client)) this.remove(e.client, null);
      }
    });
  }

  override async fetch(req: Request): Promise<Response> {
    const principal = req.headers.get("x-wf-principal");
    if (principal === null || !PRINCIPAL.test(principal)) return new Response("unauthenticated", { status: 401 });
    const room = req.headers.get("x-wf-room");
    const name = DOC_NAME.exec(this.ctx.id.name ?? "");
    if (!room || !name || name[1] !== room) return new Response("room mismatch", { status: 409 });
    if (!this.isMember(principal)) return new Response("forbidden", { status: 403 });
    if (req.headers.get("Upgrade") !== "websocket") return new Response("websocket required", { status: 426 });
    // Every upgrade costs a snapshot (up to 4 MiB), and a reconnect of a held clientID passes the socket caps.
    if (!this.charge(principal, "connect", CONNECT_RATE)) return new Response("rate_limited", { status: 429 });
    const param = new URL(req.url).searchParams.get("client");
    // Required, so the server knows the client before it sends the awareness snapshot that has to leave it out.
    const client = param === null ? NaN : Number(param);
    if (!(Number.isSafeInteger(client) && client >= 0 && client < 2 ** 32)) return new Response("bad client", { status: 400 });
    // First, so a removed member's idle socket neither holds its clientID nor shows up in the snapshot below.
    const others = this.revokeNonMembers().filter((s) => this.att(s).client !== client);
    if (!this.mayClaim(client, principal)) return new Response("client id taken", { status: 409 });
    if (others.length >= MAX_SOCKETS) return new Response("doc full", { status: 429 });
    if (others.filter((s) => this.att(s).principal === principal).length >= MAX_SOCKETS_PER_PRINCIPAL) return new Response("too many sockets", { status: 429 });
    const { 0: peer, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ principal, client } satisfies Attachment);
    this.supersede(server, client);
    // Our state vector first, so the newcomer sends what we lack; then every live peer's awareness, before the
    // newcomer's own step 1 is even answered (the #420 fix: it never has to wait for a peer to renew).
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    sync.writeSyncStep1(enc, this.ydoc());
    server.send(encoding.toUint8Array(enc));
    // Not the joining client's own row: an older socket's state would replace the fresh local one, at a higher clock.
    for (const frame of awarenessFrames(this.liveAwareness(client))) server.send(frame);
    return new Response(null, { status: 101, webSocket: peer });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    this.bump("messages");
    const att = this.att(ws);
    // A socket the server already closed (superseded or revoked) may still have frames in flight.
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!this.charge(att.principal, "frame", RATE_LIMIT)) return close(ws, 1013, "rate_limited");
    // A text frame is refused below, but only after all of it arrived; its UTF-8 size is at most 3 bytes a code unit.
    if (!this.charge(att.principal, "byte", BYTE_BUDGET, typeof data === "string" ? data.length * 3 : data.byteLength)) return close(ws, 1013, "rate_limited");
    if (!this.isMember(att.principal)) return close(ws, 1008, "not a member");
    if (typeof data === "string" || data.byteLength > MAX_FRAME_BYTES) return close(ws, 1003, "bad frame");
    try {
      const dec = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        // A sync message is a type and one length-prefixed payload; padding after it would ride the frame cap free.
        const probe = decoding.clone(dec);
        decoding.readVarUint(probe);
        decoding.readVarUint8Array(probe);
        if (decoding.hasContent(probe)) return close(ws, 1003, "bad frame");
        // Each step 1 is answered with everything the sender lacks, up to the whole doc, so a socket gets one.
        if (decoding.peekVarUint(dec) === sync.messageYjsSyncStep1) {
          if (att.step1) return close(ws, 1008, "one sync step 1 per socket");
          ws.serializeAttachment({ ...att, step1: true });
        }
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MSG_SYNC);
        // Step 2 and updates land through ydoc()'s "update" handler, which persists and fans out.
        sync.readSyncMessage(dec, reply, this.ydoc(), ws);
        if (encoding.length(reply) > 1) ws.send(encoding.toUint8Array(reply));
      } else if (type === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(dec);
        if (update.byteLength > MAX_AWARENESS_BYTES) return close(ws, 1009, "awareness too large");
        // Nothing may trail the update, so the 64 KiB bound covers the whole frame.
        if (decoding.hasContent(dec)) return close(ws, 1003, "bad frame");
        this.awareness(ws, att, update);
      } else {
        close(ws, 1003, "bad frame");
      }
    } catch {
      close(ws, 1003, "bad frame");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.bump("closes");
    this.leave(ws);
    close(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.leave(ws);
  }

  /** The doc, loaded from the snapshot chunks plus the update log on the first frame after a wake. */
  private ydoc(): Y.Doc {
    if (this.doc !== null) return this.doc;
    const doc = new Y.Doc();
    const sql = this.ctx.storage.sql;
    const chunks = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot ORDER BY i").toArray().map((r) => new Uint8Array(r.data));
    if (chunks.length > 0) Y.applyUpdate(doc, concat(chunks));
    for (const r of sql.exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")) Y.applyUpdate(doc, new Uint8Array(r.data));
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      // A full-state step 2 can pass the 2 MB row limit, so a big update goes straight into the chunked snapshot.
      if (update.byteLength > CHUNK_BYTES) this.compact();
      else sql.exec("INSERT INTO updates (data) VALUES (?)", update);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      sync.writeUpdate(enc, update);
      this.broadcast(encoding.toUint8Array(enc), origin);
      const log = sql.exec<{ n: number; b: number }>("SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS b FROM updates").one();
      if (log.n >= COMPACT_ROWS || log.b >= COMPACT_BYTES) this.compact();
    });
    this.doc = doc;
    return doc;
  }

  /** Replaces the snapshot with the doc's full state, chunked under the row limit, and empties the update log. */
  private compact(): void {
    const state = Y.encodeStateAsUpdate(this.ydoc());
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM snapshot");
      for (let i = 0; i * CHUNK_BYTES < state.byteLength; i++) {
        sql.exec("INSERT INTO snapshot (i, data) VALUES (?, ?)", i, state.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
      }
      sql.exec("DELETE FROM updates");
    });
  }

  /** Takes only the socket's own client's entry from a frame, so no socket can speak for (or erase) another peer. */
  private awareness(ws: WebSocket, att: Attachment, update: Uint8Array): void {
    const entries = readAwareness(update);
    if (entries === null) return close(ws, 1003, "too many awareness entries");
    const own = entries.find((e) => e.client === att.client);
    if (!own) return;
    // Peers parse every state they get; one that isn't a JSON object (or null) would break them all.
    if (!isState(own.state)) return close(ws, 1003, "bad awareness state");
    const sql = this.ctx.storage.sql;
    if (own.state === "null") return this.remove(own.client, ws);
    const entry = { ...own, clock: this.tick() };
    sql.exec("INSERT OR REPLACE INTO awareness (client, principal, clock, state) VALUES (?, ?, ?, ?)", entry.client, att.principal, entry.clock, entry.state);
    this.broadcast(awarenessFrame([entry]), ws);
  }

  /** On close, clears only the closing socket's client, and not while another socket of the same client is open. */
  private leave(ws: WebSocket): void {
    const { client } = this.att(ws);
    const rest = this.sockets().filter((s) => s !== ws);
    if (!rest.some((s) => this.att(s).client === client)) this.remove(client, ws);
    if (rest.length === 0) this.emptied();
  }

  private emptied(): void {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM updates LIMIT 1").toArray().length > 0) this.compact();
  }

  /** One open socket per client: on a reconnect the older one is closed, so its late frames can't overwrite the new
   *  state. Its close leaves the state alone, since the new socket still holds the client. */
  private supersede(ws: WebSocket, client: number): void {
    for (const s of this.sockets()) if (s !== ws && this.att(s).client === client) close(s, 1000, "superseded");
  }

  /** Closes every removed member's socket and clears their state in one pass, without re-entering broadcast, then
   *  tells the rest in bounded frames. Returns the members' open sockets. */
  private revokeNonMembers(): WebSocket[] {
    const member = new Map<string, boolean>();
    const keep: WebSocket[] = [], gone: WebSocket[] = [];
    for (const s of this.sockets()) {
      const { principal } = this.att(s);
      if (!member.has(principal)) member.set(principal, this.isMember(principal));
      (member.get(principal) ? keep : gone).push(s);
    }
    if (gone.length === 0) return keep;
    for (const s of gone) close(s, 1008, "not a member");
    const held = new Set(keep.map((s) => this.att(s).client));
    const cleared: Entry[] = [];
    for (const c of new Set(gone.map((s) => this.att(s).client))) {
      const e = held.has(c) ? null : this.clear(c);
      if (e) cleared.push(e);
    }
    for (const f of awarenessFrames(cleared)) for (const s of keep) send(s, f);
    if (keep.length === 0) this.emptied();
    return keep;
  }

  /** Deletes a client's row and returns its removal. Nothing of it is kept: clocks come from one doc-wide counter, so
   *  whatever clock a peer remembers for a removed client, the client's next state is stamped past it. */
  private clear(client: number): Entry | null {
    if (this.ctx.storage.sql.exec("DELETE FROM awareness WHERE client = ? RETURNING client", client).toArray().length === 0) return null;
    return { client, clock: this.tick(), state: "null" };
  }

  private remove(client: number, except: unknown): void {
    const e = this.clear(client);
    if (e) this.broadcast(awarenessFrame([e]), except);
  }

  /** The doc-wide awareness clock: every relayed entry is stamped past every clock the doc has handed out. Server-owned:
   *  a client's own clock is ignored, so no client can drive it to 2^53, where it would stop advancing. */
  private tick(): number {
    const sql = this.ctx.storage.sql;
    const next = Number(sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'clock'").toArray()[0]?.v ?? 0) + 1;
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('clock', ?)", String(next));
    return next;
  }

  /** A Yjs clientID belongs to the principal whose socket or stored state holds it; nobody else may take it. */
  private mayClaim(client: number, principal: string): boolean {
    if (this.sockets().some((s) => { const a = this.att(s); return a.client === client && a.principal !== principal; })) return false;
    const row = this.ctx.storage.sql.exec<{ principal: string }>("SELECT principal FROM awareness WHERE client = ?", client).toArray()[0];
    return !row || row.principal === principal;
  }

  /** Live peers' rows, read from the cursor one at a time, leaving out `self`. */
  private *liveAwareness(self: number): Generator<Entry> {
    const live = new Set(this.sockets().map((s) => this.att(s).client));
    for (const e of this.ctx.storage.sql.exec<Entry>("SELECT client, clock, state FROM awareness")) {
      if (e.client !== self && live.has(e.client)) yield e;
    }
  }

  /** Sends to every open socket but `except`, re-checking membership first: a removed member's idle socket is closed,
   *  never sent to. */
  private broadcast(frame: Uint8Array, except: unknown): void {
    for (const s of this.revokeNonMembers()) if (s !== except) send(s, frame);
  }

  private sockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((s) => s.readyState === WebSocket.OPEN);
  }

  private att(ws: WebSocket): Attachment {
    return ws.deserializeAttachment() as Attachment;
  }

  private isMember(principal: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM members WHERE principal = ?", principal).toArray().length > 0;
  }

  /** Charges `n` to the principal's `kind` window, if it fits. The windows live in SQLite, not memory, so a hibernation
   *  or eviction between bursts can't hand a principal a fresh budget; a refused attempt adds no row, so retries can't
   *  grow the table or extend the lockout. */
  private charge(principal: string, kind: string, limit: number, n = 1): boolean {
    const sql = this.ctx.storage.sql, now = Date.now();
    // Every principal's expired rows, so ones who left while the DO stayed up don't pile up.
    sql.exec("DELETE FROM rate WHERE t <= ?", now - RATE_WINDOW_MS);
    const used = sql.exec<{ s: number }>("SELECT coalesce(sum(n), 0) AS s FROM rate WHERE principal = ? AND kind = ?", principal, kind).one().s;
    if (used + n > limit) return false;
    sql.exec("INSERT INTO rate (principal, kind, t, n) VALUES (?, ?, ?, ?)", principal, kind, now, n);
    return true;
  }

  private bump(k: string): void {
    this.ctx.storage.sql.exec("INSERT INTO stats (k, n) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET n = n + 1", k);
  }

  // ---- test and measurement RPC (stand-ins for what wf-app's Worker and RoomDO would do) ----

  async addMember(principal: string): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO members (principal) VALUES (?)", principal);
  }

  async removeMember(principal: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM members WHERE principal = ?", principal);
  }

  async measure(): Promise<{ boots: number; messages: number; snapshotBytes: number; chunks: number; updates: number; stateVector: number[]; text: string }> {
    const sql = this.ctx.storage.sql;
    const stat = (k: string) => sql.exec<{ n: number }>("SELECT n FROM stats WHERE k = ?", k).toArray()[0]?.n ?? 0;
    const snap = sql.exec<{ n: number; b: number }>("SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS b FROM snapshot").one();
    const doc = this.ydoc();
    return {
      boots: stat("boots"), messages: stat("messages"), snapshotBytes: snap.b, chunks: snap.n,
      updates: sql.exec<{ n: number }>("SELECT count(*) AS n FROM updates").one().n,
      stateVector: [...Y.encodeStateVector(doc)], text: doc.getText("t").toString(),
    };
  }

  async awarenessRows(): Promise<Entry[]> {
    return this.ctx.storage.sql.exec<Entry>("SELECT client, clock, state FROM awareness ORDER BY client").toArray();
  }
}

function isState(state: string): boolean {
  try {
    const v: unknown = JSON.parse(state);
    return v === null || (typeof v === "object" && !Array.isArray(v));
  } catch {
    return false;
  }
}

/** The frame's entries, or null when it declares more than a client ever sends (checked before decoding any). */
export function readAwareness(update: Uint8Array): Entry[] | null {
  const dec = decoding.createDecoder(update);
  const n = decoding.readVarUint(dec);
  if (n > MAX_AWARENESS_ENTRIES) return null;
  const out: Entry[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ client: decoding.readVarUint(dec), clock: decoding.readVarUint(dec), state: decoding.readVarString(dec) });
  }
  return out;
}

function* awarenessFrames(entries: Iterable<Entry>): Generator<Uint8Array> {
  let batch: Entry[] = [], bytes = 0;
  for (const e of entries) {
    const size = e.state.length * 3 + 24; // worst-case UTF-8 plus the varints
    if (batch.length > 0 && bytes + size > AWARENESS_BATCH_BYTES) { yield awarenessFrame(batch); batch = []; bytes = 0; }
    batch.push(e);
    bytes += size;
  }
  if (batch.length > 0) yield awarenessFrame(batch);
}

function awarenessFrame(entries: Entry[]): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, entries.length);
  for (const e of entries) {
    encoding.writeVarUint(inner, e.client);
    encoding.writeVarUint(inner, e.clock);
    encoding.writeVarString(inner, e.state);
  }
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_AWARENESS);
  encoding.writeVarUint8Array(enc, encoding.toUint8Array(inner));
  return encoding.toUint8Array(enc);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

function send(ws: WebSocket, frame: Uint8Array): void {
  try { ws.send(frame); } catch { /* closing */ }
}

function close(ws: WebSocket, code: number, reason: string): void {
  try { ws.close(code, reason); } catch { /* already closing */ }
}

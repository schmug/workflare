// DocDO (issue #86): one live doc's Yjs state, synced over y-protocols sync and awareness frames that this file handles
// itself (Spike 5, option b). One DocDO per doc, named `${room}:${doc}`; RoomDO mints the doc id and owns membership.
// Nothing survives hibernation in memory but the sockets and their attachments: the doc reloads from SQLite on the
// next frame, and awareness, the connect and pull rate windows and membership live in SQLite. The per-frame rate
// windows live in each socket's attachment (chargeFrame), so they survive hibernation without a SQLite write per frame.
// Invariants:
// - Identity: x-wf-principal names the socket's principal, and only the Worker sets it (index.ts; enforced by
//   scripts/principal-setters.sh). It must be a user: principal, as Access mints; agents don't open doc sockets yet (W6).
//   Every member of the room may read and edit every doc in it; there is no per-doc grant.
// - Membership comes only from RoomDO. On a connect by a principal missing from the local `members` table, the DocDO
//   pulls RoomDO.docAccess(doc), which RoomDO answers in its command queue, from committed state only, as {seq,
//   members}, and applies it only if seq >= held() (see below). The only push is a removal: RoomDO calls
//   revokeMembers(principals, seq, token) before it commits member.left, which deletes the rows, places a hold at seq
//   under that removal attempt's random token, and closes those principals' sockets with 1008 in one pass. So a pull
//   computed before a removal can't restore the removed member, a stub holder can take access away but never grant it,
//   and a positive local row is safe to trust without a pull. If the removal then fails to commit, RoomDO calls
//   release(token), which lifts that attempt's hold and no other: a late release from an aborted attempt can't lower
//   the hold of a retry at the same seq. A release that arrives before its revoke leaves a tombstone, so the late
//   revoke places no hold. Failing a release, the member stays locked out until a pull at or past seq (fails closed).
//   held() is the larger of held_seq, the seq of the newest pull applied, which only rises, and every unreleased hold;
//   a pull at or past a hold's seq already reflects that removal if it committed, so applying it retires the hold.
// - Membership is re-checked on connect, on every frame and before every broadcast, as RoomDO does (spike finding 4).
// - Storage is Yjs-version neutral as far as Yjs 13 can parse: a sync update or step 2 is stored and relayed as the
//   exact bytes the client sent, and only if applying it changed the doc (an update was emitted or pending structs
//   changed). The server calls only Y.applyUpdate and Y.encodeStateAsUpdate (step 1 answers and compaction), so
//   compaction re-encodes with Yjs 13: moving stored docs to Yjs 14 is a server switch and a re-encode, not a no-op.
//   An update Yjs 13 can't parse closes the socket with 1003 and is neither stored nor relayed. meta.format says
//   which encoding the snapshot holds.
// - Any throw while applying or persisting drops the in-memory doc, so it reloads from SQLite and never runs ahead of
//   storage. SQLite writes come before any send, and the output gate holds every send until they are durable.
// - The snapshot is chunked at CHUNK_BYTES, under the 2 MB row limit; the log folds into it at COMPACT_ROWS or
//   COMPACT_BYTES, when the last socket closes, when an update is larger than a chunk, and when the log is non-empty and
//   the snapshot is older than SNAPSHOT_EVERY_MS. A doc is capped at MAX_DOC_BYTES stored (snapshot plus log); a frame
//   that would pass it, even after a compaction, is refused unapplied with 1009. The cap keeps every full-state step 2
//   well under the 32 MiB WebSocket message limit and the doc's memory well under the DO's.
// - Each compaction records its generation, digest (sha256 of the snapshot bytes) and size in the same transaction,
//   folds the editors since the last report into report_editors, and makes a report due at report_at. The report pokes
//   RoomDO.docSnapshotted(doc), which reads snapshotInfo() back and appends doc.snapshotted; the poke carries nothing,
//   so no caller can hand RoomDO a digest. Reports go at most every REPORT_EVERY_MS; later generations coalesce. A
//   failed poke retries on the alarm. The log can lag the doc's snapshots, never lead them.
// - The server keeps no timers. Its one alarm (arm()) is set to the earliest pending deadline: a due report's
//   report_at, and, while the log is non-empty, snap_at + SNAPSHOT_EVERY_MS, so an edit followed by an idle open
//   socket still compacts on time. The alarm compacts first if that is due, then reports only once report_at has
//   passed. Pings get the runtime's auto-response.
// - Proposals (issue #87, W6): an agent's edit arrives as a proposal, never through a socket. stageProposal({find,
//   replace}) builds it on a fork (proposal.ts) and keeps the update bytes, keyed by their sha256, in `proposals`; the
//   doc doesn't change. It takes no principal and grants nothing. RoomDO binds a proposal to the decision.request that
//   names it (bindProposal), and only its sponsor's approval applies it (applyProposal), in RoomDO's queue before the
//   room commits decision.resolved. applyProposal applies the bound decision's bytes once: a digest bound to another
//   decision, bytes that don't hash to their key or a second apply are refused, as are a stale proposal (proposal.ts)
//   and one a person holds. Held, decided here from the awareness this DocDO stores: some live socket's principal, other
//   than the approver, has a y-prosemirror selection overlapping the proposal's span, both ends included. An applied
//   update is stored and relayed like a socket's, with the agent as its editor. Deny and expiry never reach the DocDO,
//   so the doc stays byte-identical. A proposal goes stale for good the moment a committed update leaves its paragraph
//   different (checkStale), and is then rejected on its own: the row is marked stale and stale_at is set, and the alarm
//   pokes RoomDO.proposalsStale(doc), which reads staleProposals() back and denies each still-pending decision. The poke
//   carries nothing, and a failed one retries on the alarm. bindProposal and applyProposal are limited to room.ts by
//   scripts/principal-setters.sh. Members fetch a proposal's bytes and meta with GET .../proposals/<digest>.
// - Reading (issue #88, W7): readText() gives the doc's text blocks as plain text, one per line, for Lark to propose an
//   edit against. It takes no principal and changes nothing; scripts/principal-setters.sh limits it to agent.ts, which
//   reads only a doc its sponsor's message named and the room accepted as its own. A doc past MAX_READ_BYTES of text
//   answers too_large, so a prompt never carries more. It also gives the text's sha256, and stageProposal(edit, base)
//   refuses doc_changed unless the doc's text still has that digest, so an edit is staged only against the text the
//   model saw: a concurrent edit can't move its find into a paragraph the model never read.
import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { Actor, DOC_ID, MAX_DOC_BYTES, MAX_SNAPSHOT_EDITORS, type DocSnapshotInfo } from "@workflare/events";
import { ROOM_ID } from "./ids.ts";
import { buildEdit, FRAGMENT, isStale, overlaps, plain, selectionOf, spanOf, texts, validEdit, type Edit, type ProposalMeta } from "./proposal.ts";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
/** SQLite rows cap at 2 MB; snapshot chunks and log rows stay well under (CHECKs below, since local workerd doesn't). */
export const CHUNK_BYTES = 1_000_000;
const COMPACT_ROWS = 500;
const COMPACT_BYTES = 1_000_000;
/** The log folds into a fresh snapshot (and report) once the snapshot is this old and anything changed since. */
export const SNAPSHOT_EVERY_MS = 10 * 60_000;
/** Largest stored doc (snapshot plus log bytes), shared with the browser. A full-state step 2 is about this size, one
 *  frame each way. */
export { MAX_DOC_BYTES };
/** Largest frame: a full-state step 2 of a doc at the cap, with room for the message header. */
export const MAX_FRAME_BYTES = MAX_DOC_BYTES + 65_536;
/** Largest awareness frame payload, and largest single awareness state (its JSON): user, color and a cursor need a few
 *  hundred bytes. Each permitted state is relayed to every peer, so this and DOC_AWARENESS_RATE bound the fan-out. */
export const MAX_AWARENESS_BYTES = 4_096;
export const MAX_AWARENESS_STATE_BYTES = 2_048;
/** Awareness states relayed per principal per DOC_RATE_WINDOW_MS; more are dropped, not relayed or stored. The
 *  browser sends at most one per AWARENESS_MIN_INTERVAL_MS (doc-client.ts), 240 a minute, so one tab never hits it. */
export const DOC_AWARENESS_RATE = 360;
const MAX_AWARENESS_ENTRIES = 8;
// Open sockets per principal and per doc. The doc cap bounds a newcomer's awareness snapshot at 64 × 64 KiB = 4 MiB.
export const MAX_SOCKETS_PER_PRINCIPAL = 8;
export const MAX_SOCKETS = 64;
const AWARENESS_BATCH_BYTES = 1_048_576;
export const DOC_FRAME_RATE = 600; // frames per window per principal: typing at 10 Hz plus awareness, with room to spare
export const DOC_RATE_WINDOW_MS = 60_000;
export const DOC_CONNECT_RATE = 10; // upgrades per window per principal, as RoomDO
/** Membership pulls per window per principal: a connect by someone missing from the local table asks RoomDO. */
export const DOC_PULL_RATE = 10;
/** Frame bytes per window per principal. */
export const DOC_BYTE_BUDGET = 64 * 1_048_576;
/** Snapshot reports to the room log: the first waits REPORT_DELAY_MS, then at most one per REPORT_EVERY_MS. */
export const REPORT_DELAY_MS = 1_000;
export const REPORT_EVERY_MS = 5 * 60_000;
const REPORT_RETRY_MS = 30_000;
/** The longest display name a peer's awareness state carries. */
export const MAX_AWARENESS_NAME = 64;
/** What the snapshot holds: Yjs 13's v1 update encoding. */
const DOC_FORMAT = "yjs13-v1";
const DOC_NAME = new RegExp(`^(${ROOM_ID.source.slice(1, -1)}):(${DOC_ID.source.slice(1, -1)})$`);

const HOLDS = "CREATE TABLE IF NOT EXISTS holds (token TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL, released INTEGER NOT NULL);";
/** state is staged, applied or stale; decision is the decision.request bound to it (issue #87). */
const PROPOSALS = `CREATE TABLE IF NOT EXISTS proposals (digest TEXT PRIMARY KEY, data BLOB NOT NULL CHECK (length(data) <= 1000000),
  meta TEXT NOT NULL, at INTEGER NOT NULL, decision TEXT, state TEXT NOT NULL);`;
/** Proposals a doc keeps unbound; staging past it is refused. Unbound ones go after PROPOSAL_KEEP_MS, bound ones once
 *  their decision is past its TTL. */
export const MAX_STAGED = 32;
const PROPOSAL_KEEP_MS = 3_600_000;
const BOUND_KEEP_MS = 48 * 3_600_000;
const PROPOSAL_PATH = /\/proposals\/([0-9a-f]{64})$/;
/** The most text readText gives (issue #88): about 6,000 tokens, so a prompt stays within the run's budget. */
export const MAX_READ_BYTES = 24 * 1024;
/** How long a released hold's tombstone is kept, against its own revoke arriving late. */
const TOMBSTONE_MS = 24 * 60 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS members (principal TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS snapshot (i INTEGER PRIMARY KEY, data BLOB NOT NULL CHECK (length(data) <= 1000000));
CREATE TABLE IF NOT EXISTS updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL CHECK (length(data) <= 1000000));
CREATE TABLE IF NOT EXISTS awareness (client INTEGER PRIMARY KEY, principal TEXT NOT NULL, clock INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS editors (principal TEXT PRIMARY KEY);
${HOLDS}
${PROPOSALS}
CREATE TABLE IF NOT EXISTS rate (principal TEXT NOT NULL, kind TEXT NOT NULL, t INTEGER NOT NULL, n INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rate_by ON rate (principal, kind, t);
CREATE INDEX IF NOT EXISTS rate_t ON rate (t);
`;

/** A socket is tied to one principal and one Yjs clientID (the #421 fix). */
type Attachment = { principal: string; client: number; step1?: true; rate?: Bucket[] };
/** One RATE_SLOT_MS of a socket's frames: [slot start, frames, bytes, awareness states relayed]. */
type Bucket = [number, number, number, number];
const RATE_SLOT_MS = 5_000;
type Entry = { client: number; clock: number; state: string };
export type DocAccess = { seq: number; members: string[] };

export class DocDO extends DurableObject<Env> {
  private doc: Y.Doc | null = null;
  /** Per-principal sums of their sockets' rate buckets (see chargeFrame); rebuilt from the attachments after a wake. */
  private windows = new Map<string, Bucket[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      if (!this.ready()) return;
      ctx.storage.sql.exec(HOLDS); // for a doc initialized before holds had their own table
      ctx.storage.sql.exec(PROPOSALS); // and before proposals (issue #87)
      // A client with no open socket left while we slept: the close that woke us is already gone from getWebSockets()
      // here, so clear its state now and tell the peers, or webSocketClose finds nothing to clear (spike finding 5).
      const live = new Set(this.sockets().map((s) => this.att(s).client));
      for (const e of ctx.storage.sql.exec<Entry>("SELECT client, clock, state FROM awareness").toArray()) {
        if (!live.has(e.client)) this.remove(e.client, null);
      }
    });
  }

  /** Creates this doc's tables. RoomDO calls it before it commits doc.created; idempotent, and it takes no principal. */
  async init(room: string, doc: string): Promise<void> {
    if (!ROOM_ID.test(room) || !DOC_ID.test(doc) || this.ctx.id.name !== `${room}:${doc}`) throw new Error("doc name does not match this DocDO");
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(SCHEMA);
      sql.exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('format', ?), ('snap_gen', '0'), ('held_seq', '0'), ('snap_at', ?)", DOC_FORMAT, String(Date.now()));
    });
  }

  override async fetch(req: Request): Promise<Response> {
    const principal = req.headers.get("x-wf-principal");
    if (principal === null || !principal.startsWith("user:") || !Actor.safeParse(principal).success) return new Response("unauthenticated", { status: 401 });
    const name = DOC_NAME.exec(this.ctx.id.name ?? "");
    if (!name || req.headers.get("x-wf-room") !== name[1]) return new Response("room mismatch", { status: 409 });
    // Checked without writing: a name RoomDO never created stays empty.
    if (!this.ready()) return new Response("no such doc", { status: 404 });
    if (!this.isMember(principal)) {
      if (!this.charge(principal, "pull", DOC_PULL_RATE)) return new Response("rate_limited", { status: 429 });
      let access: DocAccess | null;
      try {
        access = await this.env.ROOM.getByName(name[1]!).docAccess(name[2]!);
      } catch (e) {
        console.error("doc membership pull failed", e);
        return new Response("unavailable", { status: 503 });
      }
      if (access === null) return new Response("no such doc", { status: 404 });
      // No await from here to acceptWebSocket: a revoke that lands during the pull placed a hold, and is seen here.
      const held = this.held();
      if (access.seq >= held) this.setMembers(access);
      // Ignored as stale while a removal is in flight: answer 503, which the client retries, not a final 403.
      if (!this.isMember(principal)) return access.seq < held ? new Response("membership settling", { status: 503 }) : new Response("forbidden", { status: 403 });
    }
    const proposal = PROPOSAL_PATH.exec(new URL(req.url).pathname);
    if (proposal && req.method === "GET") return this.proposalResponse(proposal[1]!);
    // After the member check, so a plain GET answers 426 exactly when the handshake would be admitted (issue #24 probe).
    if (req.headers.get("Upgrade") !== "websocket") return new Response("websocket required", { status: 426 });
    if (!this.charge(principal, "connect", DOC_CONNECT_RATE)) return new Response("rate_limited", { status: 429 });
    const param = new URL(req.url).searchParams.get("client");
    // Required, so the server knows the client before it sends the awareness snapshot that has to leave it out.
    const client = param === null || !/^[0-9]{1,10}$/.test(param) ? NaN : Number(param);
    if (!(Number.isSafeInteger(client) && client >= 0 && client < 2 ** 32)) return new Response("bad client", { status: 400 });
    // First, so a removed member's idle socket neither holds its clientID nor shows up in the snapshot below.
    const others = this.revokeNonMembers().filter((s) => this.att(s).client !== client);
    if (!this.mayClaim(client, principal)) return new Response("client id taken", { status: 409 });
    if (others.length >= MAX_SOCKETS) return new Response("doc full", { status: 429 });
    if (others.filter((s) => this.att(s).principal === principal).length >= MAX_SOCKETS_PER_PRINCIPAL) return new Response("too many sockets", { status: 429 });
    const { 0: peer, 1: server } = new WebSocketPair();
    // Yjs frames are binary: never let them surface as Blob (compat date 2026-09-20, spike finding 8).
    server.binaryType = "arraybuffer";
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ principal, client } satisfies Attachment);
    this.supersede(server, client);
    // Our state vector first, so the newcomer sends what we lack; then every live peer's awareness (the #420 fix).
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    sync.writeSyncStep1(enc, this.ydoc());
    server.send(encoding.toUint8Array(enc));
    for (const frame of awarenessFrames(this.liveAwareness(client))) server.send(frame);
    return new Response(null, { status: 101, webSocket: peer });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const att = this.att(ws);
    // A text frame is refused below, but only after all of it arrived; its UTF-8 size is at most 3 bytes a code unit.
    if (!this.chargeFrame(ws, att, typeof data === "string" ? data.length * 3 : data.byteLength)) return close(ws, 1013, "rate_limited");
    if (!this.isMember(att.principal)) return this.revokeAndClose(ws);
    if (typeof data === "string") return close(ws, 1003, "bad frame");
    if (data.byteLength > MAX_FRAME_BYTES) return close(ws, 1009, "frame too large");
    try {
      const dec = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        const kind = decoding.readVarUint(dec);
        const payload = decoding.readVarUint8Array(dec);
        // A sync message is a type and one payload; padding after it would ride the frame cap free.
        if (decoding.hasContent(dec)) return close(ws, 1003, "bad frame");
        if (kind === sync.messageYjsSyncStep1) {
          // Each step 1 is answered with everything the sender lacks, up to the whole doc, so a socket gets one.
          if (att.step1) return close(ws, 1008, "one sync step 1 per socket");
          att.step1 = true;
          ws.serializeAttachment(att);
          const reply = encoding.createEncoder();
          encoding.writeVarUint(reply, MSG_SYNC);
          sync.writeSyncStep2(reply, this.ydoc(), payload);
          ws.send(encoding.toUint8Array(reply));
        } else if (kind === sync.messageYjsSyncStep2 || kind === sync.messageYjsUpdate) {
          this.receive(ws, att, payload);
        } else {
          close(ws, 1003, "bad frame");
        }
      } else if (type === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(dec);
        if (update.byteLength > MAX_AWARENESS_BYTES) return close(ws, 1009, "awareness too large");
        if (decoding.hasContent(dec)) return close(ws, 1003, "bad frame");
        this.awareness(ws, att, update);
      } else {
        close(ws, 1003, "bad frame");
      }
    } catch (e) {
      // Whatever applyUpdate or the write did before throwing, memory must not run ahead of storage.
      this.doc = null;
      console.error("doc frame refused", e);
      close(ws, 1003, "bad frame");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.leave(ws);
    close(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.leave(ws);
  }

  /** The pending deadlines (see the header): a log whose snapshot is SNAPSHOT_EVERY_MS old compacts, and a due
   *  report whose report_at has passed pokes RoomDO, which reads snapshotInfo() back and appends doc.snapshotted. */
  override async alarm(): Promise<void> {
    const name = DOC_NAME.exec(this.ctx.id.name ?? "");
    if (!name || !this.ready()) return;
    if (this.logRows() > 0 && Date.now() >= this.snapshotDue()) this.compact();
    const staleAt = this.meta("stale_at");
    if (staleAt !== null && Date.now() >= Number(staleAt)) {
      const seq = this.meta("stale_seq");
      try {
        await this.env.ROOM.getByName(name[1]!).proposalsStale(name[2]!);
        // A proposal that went stale during the await bumped stale_seq; it is reported next.
        if (this.meta("stale_seq") === seq) this.ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'stale_at'");
      } catch (e) {
        console.error("stale proposal report failed; retrying", e);
        this.setMeta("stale_at", String(Date.now() + REPORT_RETRY_MS));
      }
    }
    if (this.meta("report_due") !== null && Date.now() >= this.reportAt()) {
      let gen: number;
      try {
        gen = await this.env.ROOM.getByName(name[1]!).docSnapshotted(name[2]!);
      } catch (e) {
        console.error("snapshot report failed; retrying", e);
        this.setMeta("report_at", String(Date.now() + REPORT_RETRY_MS));
        this.arm();
        return;
      }
      const now = Date.now();
      this.setMeta("reported_at", String(now));
      // A compaction during the await made a newer generation; it is reported next, with these editors folded in.
      if (gen >= Number(this.meta("snap_gen"))) {
        this.ctx.storage.sql.exec("DELETE FROM meta WHERE k IN ('report_due', 'report_editors', 'report_at')");
      } else {
        // That compaction set report_at from the reported_at before this one, so move it out from this report.
        this.setMeta("report_at", String(now + REPORT_EVERY_MS));
      }
    }
    this.arm();
  }

  /** The current snapshot as the room log records it, read in one synchronous block, or null before the first. */
  async snapshotInfo(): Promise<DocSnapshotInfo | null> {
    if (!this.ready()) return null;
    const gen = Number(this.meta("snap_gen"));
    if (gen === 0) return null;
    const editors = (JSON.parse(this.meta("report_editors") ?? "[]") as string[]).slice(0, MAX_SNAPSHOT_EDITORS);
    return { gen, digest: this.meta("snap_digest")!, bytes: Number(this.meta("snap_bytes")), editors };
  }

  /** Removes `principals` before RoomDO commits their removal at `seq` (see the header), holding pulls older than seq
   *  under the attempt's `token`: closes their sockets 1008. */
  async revokeMembers(principals: string[], seq: number, token: string): Promise<void> {
    if (!Array.isArray(principals) || !principals.every((p) => typeof p === "string") || !Number.isSafeInteger(seq) || !isToken(token)) throw new Error("bad revoke");
    if (!this.ready()) return;
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const p of principals) sql.exec("DELETE FROM members WHERE principal = ?", p);
      // A tombstone (its release came first) keeps the row released.
      sql.exec("INSERT OR IGNORE INTO holds (token, seq, at, released) VALUES (?, ?, ?, 0)", token, seq, Date.now());
    });
    this.revokeNonMembers();
  }

  /** Lifts the hold of the removal attempt `token`, which RoomDO did not commit; no other attempt's. */
  async release(token: string): Promise<void> {
    if (!isToken(token) || !this.ready()) return;
    this.ctx.storage.sql.exec("INSERT INTO holds (token, seq, at, released) VALUES (?, 0, ?, 1) ON CONFLICT (token) DO UPDATE SET released = 1", token, Date.now());
  }

  /** The doc's text blocks as plain text, one per line, without formatting (issue #88). Takes no principal. */
  async readText(): Promise<{ ok: true; text: string; digest: string } | { ok: false; reason: "no_such_doc" | "too_large" }> {
    if (!this.ready()) return { ok: false, reason: "no_such_doc" };
    const text = this.plainText();
    if (new TextEncoder().encode(text).byteLength > MAX_READ_BYTES) return { ok: false, reason: "too_large" };
    return { ok: true, text, digest: createHash("sha256").update(text).digest("hex") };
  }

  private plainText(): string {
    return texts(this.ydoc().getXmlFragment(FRAGMENT)).map(plain).join("\n");
  }

  /** Builds a proposal for `edit` against the doc as it is now and keeps its update, unbound (issue #87). With `base`,
   *  only if the doc's text still has that digest (readText's). Changes nothing in the doc. Takes no principal: RoomDO checks who may propose when a decision.request binds it. */
  async stageProposal(edit: Edit, base?: string): Promise<{ ok: true; digest: string } | { ok: false; reason: string }> {
    if (!validEdit(edit)) return { ok: false, reason: "bad_edit" };
    if (!this.ready()) return { ok: false, reason: "no_such_doc" };
    // `base`, readText's digest (issue #88): the doc must still read exactly as it did then.
    if (base !== undefined && createHash("sha256").update(this.plainText()).digest("hex") !== base) return { ok: false, reason: "doc_changed" };
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.pruneProposals(now);
    if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM proposals WHERE decision IS NULL AND state = 'staged'").one().n >= MAX_STAGED) return { ok: false, reason: "too_many_proposals" };
    const built = buildEdit(this.ydoc(), edit);
    if (!built.ok) return built;
    if (built.update.byteLength > CHUNK_BYTES) return { ok: false, reason: "bad_edit" };
    const digest = createHash("sha256").update(built.update).digest("hex");
    sql.exec("INSERT OR IGNORE INTO proposals (digest, data, meta, at, decision, state) VALUES (?, ?, ?, ?, NULL, 'staged')",
      digest, built.update, JSON.stringify(built.meta), now);
    return { ok: true, digest };
  }

  /** Binds proposal `digest` to decision.request `decision` before RoomDO commits it (issue #87): once bound, only that
   *  decision's approval can apply it. Idempotent for the same decision. A proposal bound to another decision is taken,
   *  and the answer names that decision; `orphan`, one RoomDO has no record of (its request never committed), may be
   *  replaced. */
  async bindProposal(digest: string, decision: string, orphan?: string): Promise<{ ok: true } | { ok: false; reason: string; by?: string }> {
    if (!isDigest(digest) || !isDecision(decision) || !this.ready()) return { ok: false, reason: "no_such_proposal" };
    const row = this.proposalRow(digest);
    if (!row || row.state === "applied") return { ok: false, reason: "no_such_proposal" };
    if (row.state === "stale") return { ok: false, reason: "proposal_stale" };
    if (row.decision !== null && row.decision !== decision && row.decision !== orphan) return { ok: false, reason: "proposal_taken", by: row.decision };
    // checkStale marks unbound proposals too, but one that went stale since must not be bound fresh after a restore.
    if (spanOf(this.ydoc(), JSON.parse(row.meta) as ProposalMeta) === null) {
      this.ctx.storage.sql.exec("UPDATE proposals SET state = 'stale' WHERE digest = ?", digest);
      return { ok: false, reason: "proposal_stale" };
    }
    this.ctx.storage.sql.exec("UPDATE proposals SET decision = ?, at = ? WHERE digest = ?", decision, Date.now(), digest);
    return { ok: true };
  }

  /** Whether proposal `digest` was applied for `decision` (issue #87): RoomDO asks after an approval whose commit it
   *  can't confirm. Takes no principal. */
  async proposalOutcome(digest: string, decision: string): Promise<"applied" | "stale" | "unapplied"> {
    if (!isDigest(digest) || !isDecision(decision) || !this.ready()) return "unapplied";
    const row = this.proposalRow(digest);
    if (row?.decision !== decision) return "unapplied";
    return row.state === "applied" || row.state === "stale" ? row.state : "unapplied";
  }

  /** The bound proposals that went stale, for RoomDO to reject their decisions (issue #87). Takes no principal. */
  async staleProposals(): Promise<{ digest: string; decision: string }[]> {
    if (!this.ready()) return [];
    return this.ctx.storage.sql.exec<{ digest: string; decision: string }>(
      "SELECT digest, decision FROM proposals WHERE state = 'stale' AND decision IS NOT NULL").toArray();
  }

  /** Applies proposal `digest` for the sponsor's approval of `decision` (issue #87), in RoomDO's queue before it commits
   *  decision.resolved: once, only for the decision it is bound to, only while it is fresh and nobody but `resolver`
   *  holds its span. `agent` is recorded as the update's editor. A repeat for the decision it already applied for
   *  answers ok and applies nothing, so a room commit that failed after it can be retried. */
  async applyProposal(digest: string, by: { decision: string; agent: string; resolver: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!isDigest(digest) || !isDecision(by.decision) || !Actor.safeParse(by.agent).success || !this.ready()) return { ok: false, reason: "no_such_proposal" };
    const row = this.proposalRow(digest);
    if (!row) return { ok: false, reason: "no_such_proposal" };
    if (row.decision !== by.decision) return { ok: false, reason: "proposal_mismatch" };
    if (row.state === "applied") return { ok: true };
    if (row.state === "stale") return { ok: false, reason: "proposal_stale" };
    const update = new Uint8Array(row.data);
    if (createHash("sha256").update(update).digest("hex") !== digest) return { ok: false, reason: "proposal_mismatch" };
    const sql = this.ctx.storage.sql;
    try {
      const doc = this.ydoc();
      const span = spanOf(doc, JSON.parse(row.meta) as ProposalMeta);
      if (span === null) {
        sql.exec("UPDATE proposals SET state = 'stale' WHERE digest = ?", digest);
        this.reportStale();
        return { ok: false, reason: "proposal_stale" };
      }
      for (const e of this.liveStates()) {
        if (e.principal === by.resolver) continue;
        const sel = selectionOf(doc, JSON.parse(e.state) as unknown);
        if (sel && overlaps(sel, span)) return { ok: false, reason: "range_held" };
      }
      if (this.storedBytes() + update.byteLength > MAX_DOC_BYTES) {
        if (this.logRows() > 0) this.compact();
        if (this.storedBytes() + update.byteLength > MAX_DOC_BYTES) return { ok: false, reason: "doc_too_large" };
      }
      Y.applyUpdate(doc, update, "proposal");
      // The applied mark commits with the update or not at all: RoomDO trusts it when it settles an approval.
      this.commit(update, by.agent, null, () => sql.exec("UPDATE proposals SET state = 'applied' WHERE digest = ?", digest));
      return { ok: true };
    } catch (e) {
      // Whatever applyUpdate or the write did before throwing, memory must not run ahead of storage.
      this.doc = null;
      throw e;
    }
  }

  /** GET .../proposals/<digest> from a member: the proposal's bytes (base64) and meta, for the browser to render. */
  private proposalResponse(digest: string): Response {
    const row = this.proposalRow(digest);
    if (!row || row.decision === null) return new Response("no such proposal", { status: 404 });
    const meta = JSON.parse(row.meta) as ProposalMeta;
    return Response.json({ digest, update: base64(new Uint8Array(row.data)), state: row.state, ...meta },
      { headers: { "cache-control": "private, no-store" } });
  }

  private proposalRow(digest: string) {
    return this.ctx.storage.sql.exec<{ data: ArrayBuffer; meta: string; decision: string | null; state: string }>(
      "SELECT data, meta, decision, state FROM proposals WHERE digest = ?", digest).toArray()[0];
  }

  /** The stored awareness of every client with an open socket, with its principal. */
  private liveStates(): { principal: string; state: string }[] {
    const live = new Set(this.sockets().map((s) => this.att(s).client));
    return this.ctx.storage.sql.exec<{ client: number; principal: string; state: string }>("SELECT client, principal, state FROM awareness")
      .toArray().filter((e) => live.has(e.client));
  }

  /** Applies a sync step 2 or update: refused past the cap, stored and relayed raw only if it changed the doc. */
  private receive(ws: WebSocket, att: Attachment, update: Uint8Array): void {
    if (this.storedBytes() + update.byteLength > MAX_DOC_BYTES) {
      if (this.logRows() > 0) this.compact();
      if (this.storedBytes() + update.byteLength > MAX_DOC_BYTES) return close(ws, 1009, "doc too large");
    }
    const doc = this.ydoc();
    // Yjs replaces its pending objects on every apply with missing dependencies, even an identical resend, so the
    // test compares their bytes.
    const store = doc.store as unknown as { pendingStructs: { update: Uint8Array } | null; pendingDs: Uint8Array | null };
    const beforeStructs = store.pendingStructs?.update ?? null, beforeDs = store.pendingDs;
    let changed = false;
    const mark = () => { changed = true; };
    doc.on("update", mark);
    try {
      Y.applyUpdate(doc, update, ws);
    } finally {
      doc.off("update", mark);
    }
    if (!changed && sameBytes(store.pendingStructs?.update ?? null, beforeStructs) && sameBytes(store.pendingDs, beforeDs)) return;
    this.commit(update, att.principal, ws);
  }

  /** Stores an update the doc just applied, from `editor`, and relays it to every socket but `except`; then compacts if
   *  a threshold is passed, or arms the alarm for the snapshot deadline. `also` writes in the same transaction as the
   *  update; only an update small enough for the log may carry it. */
  private commit(update: Uint8Array, editor: string, except: unknown, also?: () => void): void {
    const sql = this.ctx.storage.sql;
    // A full-state step 2 can pass the 2 MB row limit, so a big update goes straight into the chunked snapshot.
    if (update.byteLength > CHUNK_BYTES) {
      if (also) throw new Error("an update that carries a write must fit the log");
      sql.exec("INSERT OR IGNORE INTO editors (principal) VALUES (?)", editor);
      this.compact();
    } else {
      this.ctx.storage.transactionSync(() => {
        also?.();
        sql.exec("INSERT OR IGNORE INTO editors (principal) VALUES (?)", editor);
        sql.exec("INSERT INTO updates (data) VALUES (?)", update);
      });
    }
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    sync.writeUpdate(enc, update);
    this.broadcast(encoding.toUint8Array(enc), except);
    const log = sql.exec<{ n: number; b: number }>("SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS b FROM updates").one();
    if (log.n > 0 && (log.n >= COMPACT_ROWS || log.b >= COMPACT_BYTES || Date.now() >= this.snapshotDue())) this.compact();
    // Below the thresholds: the alarm compacts at the snapshot deadline even if no other frame comes.
    else if (log.n > 0) this.arm();
    this.checkStale();
  }

  /** Marks stale every proposal, bound or not, the doc's latest update left stale (issue #87), so none can turn fresh
   *  again; reports them if any is bound. */
  private checkStale(): void {
    const sql = this.ctx.storage.sql;
    this.pruneProposals(Date.now());
    const rows = sql.exec<{ digest: string; meta: string; decision: string | null }>("SELECT digest, meta, decision FROM proposals WHERE state = 'staged'").toArray();
    if (rows.length === 0) return;
    const doc = this.ydoc();
    const stale = rows.filter((r) => isStale(doc, JSON.parse(r.meta) as ProposalMeta));
    if (stale.length === 0) return;
    for (const r of stale) sql.exec("UPDATE proposals SET state = 'stale' WHERE digest = ?", r.digest);
    if (stale.some((r) => r.decision !== null)) this.reportStale();
  }

  /** Drops unbound proposals past PROPOSAL_KEEP_MS and bound ones past BOUND_KEEP_MS. */
  private pruneProposals(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM proposals WHERE (decision IS NULL AND at < ?) OR at < ?", now - PROPOSAL_KEEP_MS, now - BOUND_KEEP_MS);
  }

  /** Makes the stale-proposal report due now, and bumps stale_seq so a report already in flight doesn't clear it. */
  private reportStale(): void {
    this.setMeta("stale_seq", String(Number(this.meta("stale_seq") ?? 0) + 1));
    this.setMeta("stale_at", String(Date.now()));
    this.arm();
  }

  /** When a non-empty log is next folded into the snapshot, if no threshold folds it sooner. */
  private snapshotDue(): number {
    return Number(this.meta("snap_at")) + SNAPSHOT_EVERY_MS;
  }

  /** When the due report may go: set by each compaction, after REPORT_DELAY_MS and REPORT_EVERY_MS since the last. */
  private reportAt(): number {
    return Number(this.meta("report_at") ?? Number(this.meta("reported_at") ?? 0) + REPORT_EVERY_MS);
  }

  /** Sets the one alarm to the earliest pending deadline (a due report, a non-empty log's snapshot), or clears it. */
  private arm(): void {
    const due: number[] = [];
    if (this.meta("report_due") !== null) due.push(this.reportAt());
    if (this.logRows() > 0) due.push(this.snapshotDue());
    const staleAt = this.meta("stale_at");
    if (staleAt !== null) due.push(Number(staleAt));
    if (due.length === 0) void this.ctx.storage.deleteAlarm();
    else void this.ctx.storage.setAlarm(Math.min(...due));
  }

  /** The doc, loaded from the snapshot chunks plus the update log on the first frame after a wake. */
  private ydoc(): Y.Doc {
    if (this.doc !== null) return this.doc;
    const doc = new Y.Doc();
    const sql = this.ctx.storage.sql;
    const chunks = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot ORDER BY i").toArray().map((r) => new Uint8Array(r.data));
    if (chunks.length > 0) Y.applyUpdate(doc, concat(chunks));
    for (const r of sql.exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")) Y.applyUpdate(doc, new Uint8Array(r.data));
    this.doc = doc;
    return doc;
  }

  /** Replaces the snapshot with the doc's full state, chunked under the row limit, empties the log, and records the new
   *  generation's digest and when to report it, all in one transaction; then arms the alarm. */
  private compact(): void {
    // Yjs 13.6's encodeStateAsUpdate merges in what the store holds pending for a missing dependency (pendingStructs,
    // pendingDs), so emptying the log loses none of it; loading the snapshot makes it pending again. Pinned by a test.
    const state = Y.encodeStateAsUpdate(this.ydoc());
    const digest = createHash("sha256").update(state).digest("hex");
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM snapshot");
      for (let i = 0; i * CHUNK_BYTES < state.byteLength; i++) {
        sql.exec("INSERT INTO snapshot (i, data) VALUES (?, ?)", i, state.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
      }
      sql.exec("DELETE FROM updates");
      const editors = new Set<string>(JSON.parse(this.meta("report_editors") ?? "[]") as string[]);
      for (const r of sql.exec<{ principal: string }>("SELECT principal FROM editors")) editors.add(r.principal);
      sql.exec("DELETE FROM editors");
      this.setMeta("report_editors", JSON.stringify([...editors].sort().slice(0, MAX_SNAPSHOT_EDITORS * 4)));
      this.setMeta("snap_gen", String(Number(this.meta("snap_gen")) + 1));
      this.setMeta("snap_digest", digest);
      this.setMeta("snap_bytes", String(state.byteLength));
      this.setMeta("snap_at", String(now));
      this.setMeta("report_due", "1");
      const last = Number(this.meta("reported_at") ?? 0);
      this.setMeta("report_at", String(Math.max(now + REPORT_DELAY_MS, last + REPORT_EVERY_MS)));
    });
    this.arm();
  }

  /** Takes only the socket's own client's entry from a frame, so no socket can speak for (or erase) another peer. */
  private awareness(ws: WebSocket, att: Attachment, update: Uint8Array): void {
    const entries = readAwareness(update);
    if (entries === null) return close(ws, 1003, "too many awareness entries");
    const own = entries.find((e) => e.client === att.client);
    if (!own) return;
    if (own.state.length > MAX_AWARENESS_STATE_BYTES) return close(ws, 1009, "awareness state too large");
    const state = sanitizeState(own.state, att.principal);
    if (state === undefined) return close(ws, 1003, "bad awareness state");
    if (state === "null") return this.remove(own.client, ws);
    // Over the rate the state is dropped: neither stored nor relayed. The next one in the window goes out.
    if (!this.chargeAwareness(ws, att)) return;
    const entry = { ...own, state, clock: this.tick() };
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO awareness (client, principal, clock, state) VALUES (?, ?, ?, ?)", entry.client, att.principal, entry.clock, entry.state);
    this.broadcast(awarenessFrame([entry]), ws);
  }

  /** On close, clears only the closing socket's client, and not while another socket of the same client is open. */
  private leave(ws: WebSocket): void {
    if (!this.ready()) return;
    const { client } = this.att(ws);
    const rest = this.sockets().filter((s) => s !== ws);
    if (!rest.some((s) => this.att(s).client === client)) this.remove(client, ws);
    if (rest.length === 0) this.emptied();
  }

  private emptied(): void {
    if (this.logRows() > 0) this.compact();
  }

  /** One open socket per client: on a reconnect the older one is closed, so its late frames can't overwrite the new
   *  state. Its close leaves the state alone, since the new socket still holds the client. */
  private supersede(ws: WebSocket, client: number): void {
    for (const s of this.sockets()) if (s !== ws && this.att(s).client === client) close(s, 1000, "superseded");
  }

  /** A frame from a principal no longer a member: close every socket of theirs, not just this one. */
  private revokeAndClose(ws: WebSocket): void {
    this.revokeNonMembers();
    close(ws, 1008, "not a member");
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

  /** Deletes a client's row and returns its removal, stamped from the doc-wide clock (spike finding 4). */
  private clear(client: number): Entry | null {
    if (this.ctx.storage.sql.exec("DELETE FROM awareness WHERE client = ? RETURNING client", client).toArray().length === 0) return null;
    return { client, clock: this.tick(), state: "null" };
  }

  private remove(client: number, except: unknown): void {
    const e = this.clear(client);
    if (e) this.broadcast(awarenessFrame([e]), except);
  }

  /** The doc-wide awareness clock. Server-owned: a client's own clock is ignored, so none can drive it to 2^53. */
  private tick(): number {
    const next = Number(this.meta("clock") ?? 0) + 1;
    this.setMeta("clock", String(next));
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
  // No per-peer backpressure: workerd's server-side WebSocket has no bufferedAmount to read, so the fan-out is bounded
  // at the source instead (MAX_AWARENESS_STATE_BYTES and DOC_AWARENESS_RATE for awareness; the frame and byte windows
  // and the doc cap for updates).
  private broadcast(frame: Uint8Array, except: unknown): void {
    for (const s of this.revokeNonMembers()) if (s !== except) send(s, frame);
  }

  private setMembers(access: DocAccess): void {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM members");
      for (const p of access.members) sql.exec("INSERT OR IGNORE INTO members (principal) VALUES (?)", p);
      if (access.seq > Number(this.meta("held_seq") ?? 0)) this.setMeta("held_seq", String(access.seq));
      sql.exec("DELETE FROM holds WHERE released = 0 AND seq <= ?", access.seq);
      sql.exec("DELETE FROM holds WHERE released = 1 AND at < ?", Date.now() - TOMBSTONE_MS);
    });
  }

  private ready(): boolean {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length === 0) return false;
    return sql.exec("SELECT 1 FROM meta WHERE k = 'format'").toArray().length === 1;
  }

  private held(): number {
    const hold = this.ctx.storage.sql.exec<{ s: number | null }>("SELECT max(seq) AS s FROM holds WHERE released = 0").one().s ?? 0;
    return Math.max(Number(this.meta("held_seq") ?? 0), hold);
  }

  private meta(k: string): string | null {
    return this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  private setMeta(k: string, v: string): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v);
  }

  private storedBytes(): number {
    return this.ctx.storage.sql.exec<{ b: number }>(
      "SELECT (SELECT coalesce(sum(length(data)), 0) FROM snapshot) + (SELECT coalesce(sum(length(data)), 0) FROM updates) AS b").one().b;
  }

  private logRows(): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM updates").one().n;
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

  /** Charges a frame and its bytes to the principal's windows, if they fit. Frames are too frequent for a SQLite write
   *  each, so the windows live in each socket's attachment, in RATE_SLOT_MS buckets (at most 13 a socket), and the
   *  per-principal sums in memory are rebuilt from every socket the principal holds after a hibernation: a burst, a
   *  pause long enough to hibernate and another burst still meet the same window. What isn't kept: the buckets of a
   *  socket that closed before the wake. An eviction closes every socket anyway; either way a fresh budget needs a new
   *  socket, and the connect window (in SQLite) allows DOC_CONNECT_RATE of those a minute. */
  private chargeFrame(ws: WebSocket, att: Attachment, bytes: number): boolean {
    const now = Date.now();
    const sum = this.window(att.principal, now);
    if (sum[1] + 1 > DOC_FRAME_RATE || sum[2] + bytes > DOC_BYTE_BUDGET) return false;
    this.addRate(ws, att, now, [0, 1, bytes, 0]);
    return true;
  }

  /** Charges one relayed awareness state to the principal's DOC_AWARENESS_RATE window, if it fits. */
  private chargeAwareness(ws: WebSocket, att: Attachment): boolean {
    const now = Date.now();
    if (this.window(att.principal, now)[3] + 1 > DOC_AWARENESS_RATE) return false;
    this.addRate(ws, att, now, [0, 0, 0, 1]);
    return true;
  }

  /** The principal's [_, frames, bytes, awareness] over the window, rebuilding its buckets from its sockets if needed. */
  private window(principal: string, now: number): Bucket {
    let buckets = this.windows.get(principal);
    if (buckets === undefined) {
      const bySlot = new Map<number, Bucket>();
      for (const s of this.sockets()) {
        const a = this.att(s);
        if (a.principal !== principal) continue;
        for (const b of a.rate ?? []) {
          const into = bySlot.get(b[0]) ?? [b[0], 0, 0, 0];
          for (let i = 1; i < 4; i++) into[i]! += b[i]!;
          bySlot.set(b[0], into);
        }
      }
      buckets = [...bySlot.values()].sort((x, y) => x[0] - y[0]);
      this.windows.set(principal, buckets);
    }
    const live = buckets.filter((b) => b[0] > now - DOC_RATE_WINDOW_MS);
    this.windows.set(principal, live);
    const total: Bucket = [0, 0, 0, 0];
    for (const b of live) for (let i = 1; i < 4; i++) total[i]! += b[i]!;
    return total;
  }

  /** Adds `delta` to the current slot, in the principal's sums and in this socket's attachment. */
  private addRate(ws: WebSocket, att: Attachment, now: number, delta: Bucket): void {
    const slot = now - (now % RATE_SLOT_MS);
    const bump = (list: Bucket[]) => {
      let b = list.at(-1);
      if (!b || b[0] !== slot) list.push(b = [slot, 0, 0, 0]);
      for (let i = 1; i < 4; i++) b[i]! += delta[i]!;
    };
    bump(this.windows.get(att.principal)!);
    att.rate = (att.rate ?? []).filter((b) => b[0] > now - DOC_RATE_WINDOW_MS);
    bump(att.rate);
    ws.serializeAttachment(att);
  }

  /** Charges `n` to the principal's `kind` window, if it fits. In SQLite, so a hibernation or eviction between bursts
   *  can't hand out a fresh budget; a refused attempt adds no row, and every charge prunes all expired rows. Used for
   *  connects and membership pulls, which are rare; frames use chargeFrame. */
  private charge(principal: string, kind: string, limit: number, n = 1): boolean {
    const sql = this.ctx.storage.sql, now = Date.now();
    sql.exec("DELETE FROM rate WHERE t <= ?", now - DOC_RATE_WINDOW_MS);
    const used = sql.exec<{ s: number }>("SELECT coalesce(sum(n), 0) AS s FROM rate WHERE principal = ? AND kind = ?", principal, kind).one().s;
    if (used + n > limit) return false;
    sql.exec("INSERT INTO rate (principal, kind, t, n) VALUES (?, ?, ?, ?)", principal, kind, now, n);
    return true;
  }
}

const isDigest = (d: unknown): d is string => typeof d === "string" && /^[0-9a-f]{64}$/.test(d);
const isDecision = (d: unknown): d is string => typeof d === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(d);

function isToken(t: unknown): t is string {
  return typeof t === "string" && /^[0-9a-f-]{36}$/.test(t);
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A peer's awareness state as relayed: "null", or the JSON object with its `user` rewritten to
 *  {principal, name, color}, where principal is the socket's own (so no one can present as a colleague), name is at
 *  most MAX_AWARENESS_NAME characters and color is #rrggbb or dropped (y-prosemirror writes it into a style attribute).
 *  Undefined for a state that isn't a JSON object or null: peers parse every state they get, so it would break them. */
export function sanitizeState(state: string, principal: string): string | undefined {
  let v: unknown;
  try { v = JSON.parse(state); } catch { return undefined; }
  if (v === null) return "null";
  if (typeof v !== "object" || Array.isArray(v)) return undefined;
  const raw = (v as { user?: unknown }).user;
  const u = (typeof raw === "object" && raw !== null ? raw : {}) as { name?: unknown; color?: unknown };
  const user: Record<string, string> = { principal };
  if (typeof u.name === "string") user.name = u.name.slice(0, MAX_AWARENESS_NAME);
  if (typeof u.color === "string" && /^#[0-9a-fA-F]{6}$/.test(u.color)) user.color = u.color;
  return JSON.stringify({ ...(v as object), user });
}

/** The frame's entries, or null when it declares more than a client ever sends (checked before decoding any). */
function readAwareness(update: Uint8Array): Entry[] | null {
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

function base64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.byteLength; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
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

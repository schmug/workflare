// Live docs (issue #86): DocDO's gate and sync, RoomDO's doc.create / doc.snapshotted, member removal reaching open doc
// sockets, eviction convergence, and the Yjs 14 interop that pins Spike 5's result.
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awareness from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import * as Y14 from "@y/y";
import * as awareness14 from "@y/protocols/awareness";
import * as sync14 from "@y/protocols/sync";
import { sha256Hex, type EventRow } from "@workflare/events";
import type { DocDO, RoomDO } from "../src/index.ts";
import { DOC_AWARENESS_RATE, DOC_CONNECT_RATE, DOC_FRAME_RATE, MAX_AWARENESS_NAME, MAX_AWARENESS_STATE_BYTES, MAX_DOC_BYTES, REPORT_EVERY_MS, SNAPSHOT_EVERY_MS } from "../src/doc.ts";
import { MAX_DOCS_PER_ROOM, MAX_FOLDERS_PER_ROOM } from "../src/limits.ts";
import { connect, type Peer } from "./yjs-peer.ts";

const ANN = "user:0a0a0a0a-0000-4000-8000-00000000000a";
const BOB = "user:0b0b0b0b-0000-4000-8000-00000000000b";
const CAROL = "user:0c0c0c0c-0000-4000-8000-00000000000c";

const roomStub = (room: string) => env.ROOM.getByName(room) as DurableObjectStub<RoomDO>;
const docStub = (room: string, doc: string) => env.DOC.getByName(`${room}:${doc}`) as DurableObjectStub<DocDO>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

type Frame = { t: string; command_id?: string; outcome?: string; reason?: string; code?: string; ev?: EventRow; attach?: { text?: string; title?: string; name?: string } };

/** A room socket for `principal`: frames received, a command sender and a close tracker. */
async function roomSocket(room: string, principal: string) {
  const res = await roomStub(room).fetch(`https://wf-app/rooms/${room}/ws?after=0`, { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": principal } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const inbox: Frame[] = [];
  ws.addEventListener("message", (e) => { if (e.data !== "pong") inbox.push(JSON.parse(e.data as string) as Frame); });
  let n = 0;
  const cmd = async (kind: string, body: Record<string, unknown>): Promise<Frame> => {
    const command_id = `c${++n}-${crypto.randomUUID().slice(0, 8)}`;
    ws.send(JSON.stringify({ t: "cmd", command_id, cmd: { kind, subject: `room:${room}`, body } }));
    await until(() => inbox.some((f) => f.command_id === command_id && (f.t === "ack" || f.t === "err")), `${kind} answer`);
    return inbox.find((f) => f.command_id === command_id && (f.t === "ack" || f.t === "err"))!;
  };
  return { ws, inbox, cmd, events: () => inbox.filter((f) => f.t === "ev").map((f) => f.ev!) };
}

/** A fresh room with `creator` and `members`, and the creator's open room socket. */
async function room(creator: string, ...members: string[]) {
  const id = crypto.randomUUID();
  expect(await roomStub(id).create(id, creator)).toBe(true);
  const owner = await roomSocket(id, creator);
  for (const m of members) expect((await owner.cmd("member.add", { member: m })).outcome).toBe("applied");
  return { id, owner };
}

async function createDoc(owner: Awaited<ReturnType<typeof roomSocket>>, title = "Plan"): Promise<string> {
  const ack = await owner.cmd("doc.create", { title });
  expect(ack.outcome).toBe("applied");
  await until(() => owner.events().some((e) => e.kind === "doc.created" && e.command_id === ack.command_id), "doc.created");
  return (JSON.parse(owner.events().find((e) => e.kind === "doc.created" && e.command_id === ack.command_id)!.body) as { doc: string }).doc;
}

/** A doc request. A refusal's body is read, since an unread one keeps the request open and an eviction waits on it. */
const docFetch = async (room: string, doc: string, principal: string | null, client: number | null, extra: Record<string, string> = {}) => {
  const res = await docStub(room, doc).fetch(`https://wf-app/rooms/${room}/docs/${doc}/ws${client === null ? "" : `?client=${client}`}`, {
    headers: { Upgrade: "websocket", "x-wf-room": room, ...(principal === null ? {} : { "x-wf-principal": principal }), ...extra },
  });
  if (!res.webSocket) await res.text();
  return res;
};

type Open = Peer & { ws: WebSocket; closed: Promise<number> };
/** A Yjs 13 peer on the doc, as the browser would be: binary frames as ArrayBuffer. */
async function open(room: string, doc: string, principal: string, client: number, mods?: Parameters<typeof connect>[1]): Promise<Open> {
  const res = await docFetch(room, doc, principal, client);
  if (!res.webSocket) throw new Error(`open ${doc} as ${principal}: ${res.status}`);
  const ws = res.webSocket;
  ws.binaryType = "arraybuffer";
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  ws.accept();
  const peer = connect(ws, mods ?? { Y, sync, awareness, client, name: principal });
  return Object.assign(peer, { ws, closed });
}

const sv = (bytes: Uint8Array | number[]) => [...Y.decodeStateVector(new Uint8Array(bytes))].sort((a, b) => a[0] - b[0]);
const text = (p: Peer) => (p.doc as Y.Doc).getText("t").toString();

/** The server's doc, rebuilt from SQLite the way the DocDO does after a wake. */
const serverDoc = (room: string, doc: string) => runInDurableObject(docStub(room, doc), (_i, state) => {
  const d = new Y.Doc();
  const sql = state.storage.sql;
  const chunks = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot ORDER BY i").toArray().map((r) => new Uint8Array(r.data));
  if (chunks.length > 0) Y.applyUpdate(d, Uint8Array.from(chunks.flatMap((c) => [...c])));
  const updates = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq").toArray().map((r) => new Uint8Array(r.data));
  for (const u of updates) Y.applyUpdate(d, u);
  return { sv: [...Y.encodeStateVector(d)], text: d.getText("t").toString(), chunks: chunks.length, updates };
});

/** The DocDO's meta row `k`, or null. */
const docMeta = (room: string, doc: string, k: string) => runInDurableObject(docStub(room, doc), (_i, state) =>
  state.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null);
/** Moves time past a deadline the way the clock would: shifts meta `k` (snap_at, report_at) `ms` into the past. */
const backdate = (room: string, doc: string, k: string, ms: number) => runInDurableObject(docStub(room, doc), (_i, state) => {
  state.storage.sql.exec("UPDATE meta SET v = CAST(CAST(v AS INTEGER) - ? AS TEXT) WHERE k = ?", ms, k);
});
const alarmAt = (room: string, doc: string) => runInDurableObject(docStub(room, doc), (_i, state) => state.storage.getAlarm());

const roomEvents = (room: string) => runInDurableObject(roomStub(room), (_i, state) =>
  state.storage.sql.exec<{ kind: string; actor: string; subject: string; body: string }>("SELECT kind, actor, subject, body FROM events ORDER BY seq").toArray());

describe("doc.create (issue #86)", () => {
  it("appends doc.created with the doc id and the title's digest, and the title rides beside it, live and on catch-up", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner, "  Launch plan ");
    const live = owner.inbox.find((f) => f.t === "ev" && f.ev!.kind === "doc.created")!;
    expect(live.ev).toMatchObject({ actor: ANN, subject: `doc:${doc}`, tier: "know" });
    expect(JSON.parse(live.ev!.body)).toEqual({ doc, title_digest: await sha256Hex("Launch plan") });
    expect(live.attach).toEqual({ title: "Launch plan" });
    const later = await roomSocket(id, ANN);
    await until(() => later.events().some((e) => e.kind === "doc.created"), "catch-up");
    expect(later.inbox.find((f) => f.t === "ev" && f.ev!.kind === "doc.created")!.attach).toEqual({ title: "Launch plan" });
  });

  it("refuses a bad title and a room's doc past MAX_DOCS_PER_ROOM, creating no DocDO row", async () => {
    const { id, owner } = await room(ANN);
    for (const title of ["", "a\nb", "x".repeat(101)]) expect((await owner.cmd("doc.create", { title })).reason).toBe("bad_title");
    expect((await owner.cmd("doc.create", { title: "ok", extra: 1 })).reason).toBe("bad_title");
    await runInDurableObject(roomStub(id), (_i, state) => {
      for (let i = 0; i < MAX_DOCS_PER_ROOM; i++) state.storage.sql.exec("INSERT INTO docs (id, title, created_by, created_at) VALUES (?, 't', ?, 0)", crypto.randomUUID(), ANN);
    });
    expect((await owner.cmd("doc.create", { title: "one more" })).reason).toBe("doc_limit");
  });
});

/** Creates folder `name` and answers its id, from the folder.created the command appended. */
async function createFolder(owner: Awaited<ReturnType<typeof roomSocket>>, name = "Plans"): Promise<string> {
  const ack = await owner.cmd("folder.create", { name });
  expect(ack.outcome).toBe("applied");
  await until(() => owner.events().some((e) => e.kind === "folder.created" && e.command_id === ack.command_id), "folder.created");
  return (JSON.parse(owner.events().find((e) => e.kind === "folder.created" && e.command_id === ack.command_id)!.body) as { folder: string }).folder;
}

const roomTables = (room: string) => runInDurableObject(roomStub(room), (_i, state) => ({
  folders: state.storage.sql.exec<{ id: string; name: string; parent: string | null }>("SELECT id, name, parent FROM folders ORDER BY created_at, id").toArray(),
  placed: state.storage.sql.exec<{ doc: string; folder: string }>("SELECT doc, folder FROM doc_folders ORDER BY doc").toArray(),
}));

describe("folders (issue #86)", () => {
  it("folder.create appends folder.created {folder, name_digest}; the name rides beside it, live and on catch-up", async () => {
    const { id, owner } = await room(ANN);
    const folder = await createFolder(owner, "  Q4 plans ");
    expect(folder).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const live = owner.inbox.find((f) => f.t === "ev" && f.ev!.kind === "folder.created")!;
    expect(live.ev).toMatchObject({ actor: ANN, subject: `folder:${folder}`, tier: "know" });
    expect(JSON.parse(live.ev!.body)).toEqual({ folder, name_digest: await sha256Hex("Q4 plans") });
    expect(live.attach).toEqual({ name: "Q4 plans" });
    expect((await roomTables(id)).folders).toEqual([{ id: folder, name: "Q4 plans", parent: null }]);
  });

  it("folder.rename appends folder.renamed, and catch-up attaches each event's own name, not the current one", async () => {
    const { id, owner } = await room(ANN, BOB);
    const folder = await createFolder(owner, "Draft");
    const bob = await roomSocket(id, BOB);
    const ack = await bob.cmd("folder.rename", { folder, name: "Final" });
    expect(ack.outcome).toBe("applied");
    const renamed = owner.inbox.find((f) => f.t === "ev" && f.ev!.kind === "folder.renamed")!;
    expect(renamed.ev).toMatchObject({ actor: BOB, subject: `folder:${folder}`, tier: "routine" });
    expect(JSON.parse(renamed.ev!.body)).toEqual({ folder, name_digest: await sha256Hex("Final") });
    expect(renamed.attach).toEqual({ name: "Final" });
    const later = await roomSocket(id, ANN);
    await until(() => later.events().some((e) => e.kind === "folder.renamed"), "catch-up");
    expect(later.inbox.filter((f) => f.t === "ev" && f.ev!.kind.startsWith("folder.")).map((f) => [f.ev!.kind, f.attach])).toEqual([
      ["folder.created", { name: "Draft" }], ["folder.renamed", { name: "Final" }]]);
    expect((await roomTables(id)).folders[0]!.name).toBe("Final");
    expect((await bob.cmd("folder.rename", { folder, name: " Final" })).reason).toBe("unchanged");
  });

  it("doc.create may name a folder, and doc.move moves a doc between folders and the top level", async () => {
    const { id, owner } = await room(ANN, BOB);
    const a = await createFolder(owner, "A"), b = await createFolder(owner, "B");
    const ack = await owner.cmd("doc.create", { title: "In A", folder: a });
    expect(ack.outcome).toBe("applied");
    const created = owner.events().find((e) => e.kind === "doc.created" && e.command_id === ack.command_id)!;
    const doc = (JSON.parse(created.body) as { doc: string }).doc;
    expect(JSON.parse(created.body)).toEqual({ doc, title_digest: await sha256Hex("In A"), folder: a });
    const top = await createDoc(owner, "Top");
    expect(JSON.parse(owner.events().find((e) => e.kind === "doc.created" && e.subject === `doc:${top}`)!.body)).not.toHaveProperty("folder");
    expect((await owner.cmd("doc.create", { title: "Also top", folder: null })).outcome).toBe("applied");
    expect((await roomTables(id)).placed).toEqual([{ doc, folder: a }]);

    const bob = await roomSocket(id, BOB);
    const moved = await bob.cmd("doc.move", { doc, folder: b });
    expect(moved.outcome).toBe("applied");
    const ev = owner.events().find((e) => e.kind === "doc.moved" && e.command_id === moved.command_id)!;
    expect(ev).toMatchObject({ actor: BOB, subject: `doc:${doc}`, tier: "routine" });
    expect(JSON.parse(ev.body)).toEqual({ doc, folder: b });
    expect((await roomTables(id)).placed).toEqual([{ doc, folder: b }]);
    expect((await bob.cmd("doc.move", { doc, folder: b })).reason).toBe("unchanged");
    expect((await bob.cmd("doc.move", { doc, folder: null })).outcome).toBe("applied");
    expect((await roomTables(id)).placed).toEqual([]);
    expect((await bob.cmd("doc.move", { doc: top, folder: null })).reason).toBe("unchanged");
    expect((await bob.cmd("doc.move", { doc: top, folder: a })).outcome).toBe("applied");
    expect((await roomTables(id)).placed).toEqual([{ doc: top, folder: a }]);
  });

  it("refuses unknown and malformed folder and doc ids, bad names, and a folder past MAX_FOLDERS_PER_ROOM, writing nothing", async () => {
    const { id, owner } = await room(ANN);
    const folder = await createFolder(owner);
    const doc = await createDoc(owner);
    const stranger = crypto.randomUUID();
    const reasons = async (kind: string, bodies: Record<string, unknown>[]) => Promise.all(bodies.map(async (b) => (await owner.cmd(kind, b)).reason));
    expect(await reasons("doc.create", [{ title: "x", folder: stranger }, { title: "x", folder: "Plans" }, { title: "", folder }])).toEqual(["unknown_folder", "unknown_folder", "bad_title"]);
    expect(await reasons("doc.move", [{ doc, folder: stranger }, { doc, folder: "Plans" }, { doc: stranger, folder }, { doc: "notes", folder }, { doc }, { doc, folder, extra: 1 }]))
      .toEqual(["unknown_folder", "unknown_folder", "unknown_doc", "unknown_doc", "unknown_folder", "bad_body"]);
    expect(await reasons("folder.rename", [{ folder: stranger, name: "x" }, { folder: "Plans", name: "x" }, { folder, name: "a\nb" }, { folder, name: "x".repeat(101) }, { folder }]))
      .toEqual(["unknown_folder", "unknown_folder", "bad_name", "bad_name", "bad_name"]);
    expect(await reasons("folder.create", [{ name: "" }, { name: "a\u202Eb" }, { name: "ok", parent: folder }, {}])).toEqual(["bad_name", "bad_name", "bad_name", "bad_name"]);
    // A folder another room minted is unknown here too.
    const other = await room(ANN);
    const theirs = await createFolder(other.owner, "Theirs");
    expect((await owner.cmd("doc.move", { doc, folder: theirs })).reason).toBe("unknown_folder");
    await runInDurableObject(roomStub(id), (_i, state) => {
      for (let i = 1; i < MAX_FOLDERS_PER_ROOM; i++) state.storage.sql.exec("INSERT INTO folders (id, name, parent, created_by, created_at) VALUES (?, 'f', NULL, ?, 0)", crypto.randomUUID(), ANN);
    });
    expect((await owner.cmd("folder.create", { name: "one more" })).reason).toBe("folder_limit");
    const t = await roomTables(id);
    expect(t.folders).toHaveLength(MAX_FOLDERS_PER_ROOM);
    expect(t.placed).toEqual([]);
    const kinds = (await roomEvents(id)).map((e) => e.kind);
    expect(kinds.filter((k) => k === "folder.created" || k === "folder.renamed" || k === "doc.moved")).toEqual(["folder.created"]);
    expect(kinds.filter((k) => k === "doc.created")).toHaveLength(1);
  });

  it("is for members only: a non-member can't connect, and a removed member's folder commands write nothing", async () => {
    const { id, owner } = await room(ANN, BOB);
    const folder = await createFolder(owner);
    const res = await roomStub(id).fetch(`https://wf-app/rooms/${id}/ws?after=0`, { headers: { Upgrade: "websocket", "x-wf-room": id, "x-wf-principal": CAROL } });
    expect(res.status).toBe(403);
    await res.text();
    const bob = await roomSocket(id, BOB);
    expect((await owner.cmd("member.remove", { member: BOB })).outcome).toBe("applied");
    for (const [kind, body] of [["folder.create", { name: "Mine" }], ["folder.rename", { folder, name: "Mine" }]] as const) {
      try { bob.ws.send(JSON.stringify({ t: "cmd", command_id: `late-${kind}`, cmd: { kind, subject: `room:${id}`, body } })); } catch { /* already closed */ }
    }
    await sleep(100);
    expect(bob.inbox.some((f) => f.t === "ack" && f.command_id?.startsWith("late-"))).toBe(false);
    expect((await roomTables(id)).folders).toEqual([{ id: folder, name: "Plans", parent: null }]);
    expect((await roomEvents(id)).filter((e) => e.kind.startsWith("folder.")).map((e) => e.actor)).toEqual([ANN]);
  });
});

describe("DocDO gate (issue #86)", () => {
  it("refuses a missing or agent principal, a room mismatch, an uncreated doc and a non-member; a member's plain GET is 426", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    expect((await docFetch(id, doc, null, 1)).status).toBe(401);
    expect((await docFetch(id, doc, "agent:lark", 1)).status).toBe(401);
    expect((await docFetch(id, doc, ANN, 1, { "x-wf-room": crypto.randomUUID() })).status).toBe(409);
    expect((await docFetch(id, crypto.randomUUID(), ANN, 1)).status).toBe(404);
    expect((await docFetch(id, doc, CAROL, 1)).status).toBe(403);
    const probe = await docStub(id, doc).fetch(`https://wf-app/rooms/${id}/docs/${doc}/ws`, { headers: { "x-wf-room": id, "x-wf-principal": BOB } });
    expect(probe.status).toBe(426);
    await probe.text();
    expect((await docFetch(id, doc, ANN, null)).status).toBe(400);
  });

  it("refuses a DocDO the room never recorded, even once initialized (an init whose doc.created never committed)", async () => {
    const { id } = await room(ANN);
    const orphan = crypto.randomUUID();
    await docStub(id, orphan).init(id, orphan);
    expect((await docFetch(id, orphan, ANN, 1)).status).toBe(404);
  });

  it("keeps a clientID to its principal and rate-limits connects across eviction", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 11);
    await a.synced;
    expect((await docFetch(id, doc, BOB, 11)).status).toBe(409);
    a.close();
    for (let i = 1; i < DOC_CONNECT_RATE; i++) (await open(id, doc, ANN, 11)).close();
    await evictDurableObject(docStub(id, doc));
    expect((await docFetch(id, doc, ANN, 11)).status).toBe(429);
  });
});

describe("DocDO sync (issue #86)", () => {
  it("converges three peers across an eviction, and a cold instance reloads the same state from its snapshot", async () => {
    const { id, owner } = await room(ANN, BOB, CAROL);
    const doc = await createDoc(owner);
    const [a, b, c] = [await open(id, doc, ANN, 1), await open(id, doc, BOB, 2), await open(id, doc, CAROL, 3)];
    await Promise.all([a.synced, b.synced, c.synced]);
    (a.doc as Y.Doc).getText("t").insert(0, "alpha ");
    (b.doc as Y.Doc).getText("t").insert(0, "beta ");
    await until(() => [a, b, c].every((p) => text(p).length === 11), "first edits everywhere");
    await evictDurableObject(docStub(id, doc));
    (c.doc as Y.Doc).getText("t").insert(0, "gamma ");
    await until(() => [a, b, c].every((p) => text(p).length === 17), "edits after the eviction");
    const server = await serverDoc(id, doc);
    for (const p of [a, b, c]) expect(sv(Y.encodeStateVector(p.doc as Y.Doc))).toEqual(sv(server.sv));
    expect(new Set([a, b, c].map(text).concat(server.text)).size).toBe(1);
    // Server ends set binaryType, so even an in-Worker peer sees ArrayBuffer, never Blob (Spike 5 finding 8).
    expect([...a.frameTypes]).toEqual(["ArrayBuffer"]);
    for (const p of [a, b, c]) p.close();
    await until(async () => (await serverDoc(id, doc)).updates.length === 0, "compaction on the last close");
    await evictDurableObject(docStub(id, doc), { webSockets: "close" });
    const cold = await serverDoc(id, doc);
    expect(cold.chunks).toBe(1);
    expect(sv(cold.sv)).toEqual(sv(server.sv));
    expect(cold.text).toBe(server.text);
  });

  it("stores and relays the client's update bytes and nothing for a no-op resend", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 21), b = await open(id, doc, BOB, 22);
    await Promise.all([a.synced, b.synced]);
    const before = (await serverDoc(id, doc)).updates.length;
    (a.doc as Y.Doc).getText("t").insert(0, "hi");
    await until(() => text(b) === "hi", "the edit at b");
    const stored = (await serverDoc(id, doc)).updates;
    expect(stored.length).toBe(before + 1);
    expect([...stored.at(-1)!]).toEqual([...a.sent.at(-1)!]);
    // Resending the same update changes nothing, so it is neither stored nor relayed.
    const got = b.received();
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeUpdate(enc, a.sent.at(-1)!);
    a.ws.send(encoding.toUint8Array(enc));
    (a.doc as Y.Doc).getText("t").insert(2, "!");
    await until(() => text(b) === "hi!", "the next edit at b");
    expect(b.received() - got).toBe(1);
    expect((await serverDoc(id, doc)).updates.length).toBe(before + 2);
    a.close(); b.close();
  });

  it("stores an update with missing dependencies once, not again on an identical resend", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 23);
    await a.synced;
    const src = new Y.Doc();
    src.getText("t").insert(0, "a");
    const sv1 = Y.encodeStateVector(src);
    src.getText("t").insert(1, "b");
    const orphan = Y.encodeStateAsUpdate(src, sv1);
    const before = (await serverDoc(id, doc)).updates.length;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeUpdate(enc, orphan);
    const frame = encoding.toUint8Array(enc);
    a.ws.send(frame); a.ws.send(frame); a.ws.send(frame);
    // A sentinel after the resends: once it is stored, the resends have been handled.
    (a.doc as Y.Doc).getText("s").insert(0, "done");
    await until(async () => (await serverDoc(id, doc)).updates.length >= before + 2, "the sentinel");
    expect((await serverDoc(id, doc)).updates.length).toBe(before + 2);
    a.close();
  });

  it("keeps an update still waiting on a dependency through compaction and eviction, and applies it when that arrives", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const src = new Y.Doc();
    src.getText("t").insert(0, "a");
    const first = Y.encodeStateAsUpdate(src);
    const sv1 = Y.encodeStateVector(src);
    src.getText("t").insert(1, "b");
    src.getText("t").delete(0, 1);
    src.getText("t").insert(0, "a");
    const orphan = Y.encodeStateAsUpdate(src, sv1);
    const frameOf = (u: Uint8Array) => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); sync.writeUpdate(e, u); return encoding.toUint8Array(e); };
    const a = await open(id, doc, ANN, 26);
    await a.synced;
    a.ws.send(frameOf(orphan));
    await until(async () => (await serverDoc(id, doc)).updates.length === 1, "the orphan stored");
    // The last socket's close compacts, emptying the log; then the instance goes away.
    a.close();
    await until(async () => (await serverDoc(id, doc)).updates.length === 0, "compaction");
    // The snapshot alone carries it, still pending.
    const fromSnapshot = new Y.Doc();
    Y.applyUpdate(fromSnapshot, await runInDurableObject(docStub(id, doc), (_i, state) =>
      Uint8Array.from(state.storage.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot ORDER BY i").toArray().flatMap((r) => [...new Uint8Array(r.data)]))));
    expect((fromSnapshot.store as unknown as { pendingStructs: unknown }).pendingStructs).not.toBeNull();
    await evictDurableObject(docStub(id, doc));
    const b = await open(id, doc, ANN, 27);
    await b.synced;
    b.ws.send(frameOf(first));
    await until(async () => (await serverDoc(id, doc)).text === "ab", "both in the server's doc", 4_000);
    b.close();
  });

  it("relays a peer's awareness with its user stamped by the DocDO: own principal, capped name, #rrggbb color only", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 24), b = await open(id, doc, BOB, 25);
    await Promise.all([a.synced, b.synced]);
    a.awareness.setLocalState({ user: { principal: BOB, name: "x".repeat(200), color: "red;background-image:url(https://example.com/x)" }, cursor: null });
    await until(() => (b.awareness.getStates().get(24) as { user?: { name?: string } } | undefined)?.user?.name?.length === MAX_AWARENESS_NAME, "a's state at b");
    expect(b.awareness.getStates().get(24)).toEqual({ user: { principal: ANN, name: "x".repeat(MAX_AWARENESS_NAME) }, cursor: null });
    a.awareness.setLocalState({ user: { name: "Ann", color: "#12ab34" } });
    await until(() => (b.awareness.getStates().get(24) as { user?: { name?: string } }).user?.name === "Ann", "a's next state at b");
    expect(b.awareness.getStates().get(24)).toEqual({ user: { principal: ANN, name: "Ann", color: "#12ab34" } });
    a.close(); b.close();
  });

  it("closes a socket that sends an update Yjs can't parse with 1003, keeping nothing of it, and later edits still flow", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 31), b = await open(id, doc, BOB, 32);
    await Promise.all([a.synced, b.synced]);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeUpdate(enc, Uint8Array.from([1, 1, 200, 1, 0, 9, 9, 9, 9, 9, 9]));
    a.ws.send(encoding.toUint8Array(enc));
    expect(await a.closed).toBe(1003);
    expect((await serverDoc(id, doc)).updates.length).toBe(0);
    (b.doc as Y.Doc).getText("t").insert(0, "fine");
    await until(async () => (await serverDoc(id, doc)).text === "fine", "b's edit stored");
    b.close();
  });

  it("refuses text frames and trailing bytes with 1003, a second step 1 with 1008, and too many frames with 1013", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const t = await open(id, doc, ANN, 41);
    t.ws.send("hello");
    expect(await t.closed).toBe(1003);
    const p = await open(id, doc, ANN, 42);
    await p.synced;
    const step1 = encoding.createEncoder();
    encoding.writeVarUint(step1, 0);
    sync.writeSyncStep1(step1, new Y.Doc());
    const padded = new Uint8Array(encoding.length(step1) + 10);
    padded.set(encoding.toUint8Array(step1));
    p.ws.send(padded);
    expect(await p.closed).toBe(1003);
    const s = await open(id, doc, ANN, 43);
    await s.synced;
    s.ws.send(encoding.toUint8Array(step1));
    expect(await s.closed).toBe(1008);
    const r = await open(id, doc, ANN, 44);
    await r.synced;
    for (let i = 0; i <= DOC_FRAME_RATE && r.ws.readyState === WebSocket.OPEN; i++) r.awareness.setLocalState({ name: ANN, i });
    expect(await r.closed).toBe(1013);
  });

  it("keeps a principal's frame window across a hibernation: a second burst inside the window gets 1013", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 45);
    await a.synced;
    const noop = encoding.createEncoder();
    encoding.writeVarUint(noop, 0);
    sync.writeUpdate(noop, Y.encodeStateAsUpdate(new Y.Doc()));
    const frame = encoding.toUint8Array(noop);
    const burst = DOC_FRAME_RATE - 200;
    for (let i = 0; i < burst; i++) a.ws.send(frame);
    // A real edit after the burst: once the DocDO holds it, every frame before it was charged.
    (a.doc as Y.Doc).getText("t").insert(0, "x");
    await until(async () => (await serverDoc(id, doc)).text === "x", "the edit after the burst");
    // The socket stays open while the instance goes away and comes back, as a hibernation does.
    await evictDurableObject(docStub(id, doc));
    for (let i = 0; i < 300 && a.ws.readyState === WebSocket.OPEN; i++) a.ws.send(frame);
    expect(await a.closed).toBe(1013);
  });

  it("refuses an awareness state over MAX_AWARENESS_STATE_BYTES with 1009 and relays nothing of it", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 46), b = await open(id, doc, BOB, 47);
    await Promise.all([a.synced, b.synced]);
    await until(() => b.awareness.getStates().has(46), "a's first state at b");
    a.awareness.setLocalState({ user: { name: "x".repeat(MAX_AWARENESS_STATE_BYTES) } });
    expect(await a.closed).toBe(1009);
    // The close cleared a's state at b; the oversized one was never relayed.
    await until(() => !b.awareness.getStates().has(46), "a's state cleared at b");
    expect(JSON.stringify([...b.awareness.getStates().values()])).not.toContain("x".repeat(100));
    b.close();
  });

  it("relays at most DOC_AWARENESS_RATE awareness states a principal sends in a window, dropping the rest", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 48), b = await open(id, doc, BOB, 49);
    await Promise.all([a.synced, b.synced]);
    const awarenessFrames = () => b.frames.filter((f) => f[0] === 1).length;
    const before = awarenessFrames();
    for (let i = 0; i < DOC_AWARENESS_RATE + 40; i++) a.awareness.setLocalState({ user: { name: "Ann" }, i });
    // A sentinel edit after the flood: once b has it, every awareness frame before it was handled.
    (a.doc as Y.Doc).getText("t").insert(0, "done");
    await until(() => text(b) === "done", "the sentinel at b");
    // a's connect sent one state before the flood, charged to the same window.
    expect(awarenessFrames() - before).toBe(DOC_AWARENESS_RATE - 1);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    a.close(); b.close();
  });

  it("refuses an update that would take the doc past MAX_DOC_BYTES with 1009, storing nothing", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const big = new Y.Doc();
    big.getText("t").insert(0, "x".repeat(MAX_DOC_BYTES + 1000));
    const a = await open(id, doc, ANN, 51);
    await a.synced;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeUpdate(enc, Y.encodeStateAsUpdate(big));
    a.ws.send(encoding.toUint8Array(enc));
    expect(await a.closed).toBe(1009);
    expect((await serverDoc(id, doc)).text).toBe("");
  });
});

describe("member removal and docs (issue #86)", () => {
  it("closes a removed member's doc socket with 1008 before member.left commits, and refuses them after", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 61), b = await open(id, doc, BOB, 62);
    await Promise.all([a.synced, b.synced]);
    let closedFirst = false;
    void b.closed.then(() => { closedFirst = !owner.inbox.some((f) => f.t === "ev" && f.ev!.kind === "member.left"); });
    expect((await owner.cmd("member.remove", { member: BOB })).outcome).toBe("applied");
    expect(await b.closed).toBe(1008);
    expect(closedFirst).toBe(true);
    (a.doc as Y.Doc).getText("t").insert(0, "after");
    await until(() => text(a) === "after", "a's own edit");
    await sleep(50);
    expect(text(b)).toBe("");
    expect((await docFetch(id, doc, BOB, 63)).status).toBe(403);
    a.close();
  });

  it("aborts the removal when a doc can't revoke, and releases the holds it placed", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    const released: string[] = [], placed: string[] = [];
    await runInDurableObject(roomStub(id), (instance: RoomDO) => {
      instance.docStub = () => ({
        revokeMembers: async (_p: string[], _seq: number, token: string) => { placed.push(token); throw new Error("doc down"); },
        release: async (token: string) => { released.push(token); },
      }) as never;
    });
    const answer = await owner.cmd("member.remove", { member: BOB });
    expect(answer).toMatchObject({ t: "err", code: "internal" });
    await until(() => released.length === 1, "release");
    expect(released).toEqual(placed);
    expect(await runInDurableObject(roomStub(id), (_i, state) => state.storage.sql.exec("SELECT count(*) AS n FROM members WHERE principal = ?", BOB).one().n)).toBe(1);
    // The docs go first, so the Worker's gate index still lets Bob in.
    expect(await env.WORKSPACE.getByName("default").isMember(id, BOB)).toBe(true);
    void doc;
  });

  it("ignores a membership pull older than a revoke's hold until it is released", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    // As RoomDO does: the hold is the seq the removal's member.left would get, one past the head.
    const hold = (await roomEvents(id)).length + 1;
    const token = crypto.randomUUID();
    await docStub(id, doc).revokeMembers([BOB], hold, token);
    expect((await docFetch(id, doc, BOB, 71)).status).toBe(503);
    await docStub(id, doc).release(token);
    const b = await open(id, doc, BOB, 71);
    await b.synced;
    b.close();
  });

  it("lets a late release lift only its own attempt's hold, not a retry's at the same seq, and a release before its revoke voids it", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner);
    // Bob is still a member of the room, so every pull here answers with him at a seq below the hold: a stale pull.
    const hold = (await roomEvents(id)).length + 1;
    const aborted = crypto.randomUUID(), retry = crypto.randomUUID();
    await docStub(id, doc).revokeMembers([BOB], hold, aborted);
    await docStub(id, doc).revokeMembers([BOB], hold, retry);
    await docStub(id, doc).release(aborted); // the aborted attempt's release arrives after the retry's revoke
    expect((await docFetch(id, doc, BOB, 72)).status).toBe(503);
    await docStub(id, doc).release(retry);
    const b = await open(id, doc, BOB, 72);
    await b.synced;
    b.close();
    // A release that overtakes its own timed-out revoke leaves a tombstone; the revoke then still closes Bob out, but
    // places no hold, so the next pull is believed.
    const late = crypto.randomUUID();
    await docStub(id, doc).release(late);
    const c = await open(id, doc, BOB, 73);
    await c.synced;
    await docStub(id, doc).revokeMembers([BOB], hold, late);
    expect(await c.closed).toBe(1008);
    const d = await open(id, doc, BOB, 74);
    await d.synced;
    d.close();
  });
});

describe("doc snapshots in the room log (issue #86)", () => {
  it("logs doc.snapshotted with the snapshot's gen, digest, size and editors, no doc text anywhere, and /verify passes", async () => {
    const { id, owner } = await room(ANN, BOB);
    const doc = await createDoc(owner, "Quarterly notes");
    const a = await open(id, doc, ANN, 81), b = await open(id, doc, BOB, 82);
    await Promise.all([a.synced, b.synced]);
    (a.doc as Y.Doc).getText("t").insert(0, "confidential words");
    await until(() => text(b) === "confidential words", "a's edit at b");
    a.close(); b.close();
    await until(async () => (await serverDoc(id, doc)).updates.length === 0, "compaction");
    await backdate(id, doc, "report_at", REPORT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    const evs = await roomEvents(id);
    const snap = evs.find((e) => e.kind === "doc.snapshotted")!;
    expect(snap).toMatchObject({ actor: "system:doc", subject: `doc:${doc}` });
    const chunks = await runInDurableObject(docStub(id, doc), (_i, state) =>
      state.storage.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot ORDER BY i").toArray().map((r) => new Uint8Array(r.data)));
    const bytes = Uint8Array.from(chunks.flatMap((c) => [...c]));
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
    expect(JSON.parse(snap.body)).toEqual({ doc, gen: 1, digest, bytes: bytes.byteLength, editors: [ANN] });
    for (const e of evs) for (const words of ["confidential", "Quarterly"]) expect(e.body).not.toContain(words);
    // A poke with no newer snapshot appends nothing.
    expect(await roomStub(id).docSnapshotted(doc)).toBe(1);
    expect((await roomEvents(id)).filter((e) => e.kind === "doc.snapshotted")).toHaveLength(1);
    const report = await roomStub(id).verify();
    expect(report.ok, JSON.stringify(report.break)).toBe(true);
  });

  it("keeps a failed report due and retries it on the alarm, and reports at most once per REPORT_EVERY_MS", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 91);
    await a.synced;
    (a.doc as Y.Doc).getText("t").insert(0, "one");
    await until(async () => (await serverDoc(id, doc)).text === "one", "the edit stored");
    a.close();
    await until(async () => (await serverDoc(id, doc)).chunks === 1, "first compaction");
    await runInDurableObject(roomStub(id), (instance: RoomDO) => { instance.docStub = () => ({ snapshotInfo: async () => { throw new Error("down"); } }) as never; });
    await backdate(id, doc, "report_at", REPORT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    const due = await runInDurableObject(docStub(id, doc), async (_i, state) => ({
      due: state.storage.sql.exec("SELECT v FROM meta WHERE k = 'report_due'").toArray().length, alarm: await state.storage.getAlarm() }));
    expect(due.due).toBe(1);
    expect(due.alarm).not.toBeNull();
    await runInDurableObject(roomStub(id), (instance: RoomDO) => { instance.docStub = (r, d) => docStub(r, d); });
    await backdate(id, doc, "report_at", REPORT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    expect((await roomEvents(id)).filter((e) => e.kind === "doc.snapshotted")).toHaveLength(1);
    // The next compaction's report waits out REPORT_EVERY_MS from this one.
    const b = await open(id, doc, ANN, 92);
    await b.synced;
    (b.doc as Y.Doc).getText("t").insert(0, "two ");
    await until(async () => (await serverDoc(id, doc)).updates.length === 1, "the second edit stored");
    b.close();
    await until(async () => (await serverDoc(id, doc)).updates.length === 0, "second compaction");
    const alarm = await runInDurableObject(docStub(id, doc), (_i, state) => state.storage.getAlarm());
    expect(alarm! - Date.now()).toBeGreaterThan(REPORT_EVERY_MS - 10_000);
  });

  it("compacts a sparse edit on schedule while its socket stays open and idle, and doc.snapshotted follows", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 95);
    await a.synced;
    (a.doc as Y.Doc).getText("t").insert(0, "sparse");
    await until(async () => (await serverDoc(id, doc)).updates.length === 1, "the edit stored");
    // Below every threshold: nothing compacted, but the alarm waits for the snapshot deadline.
    expect((await serverDoc(id, doc)).chunks).toBe(0);
    expect(await alarmAt(id, doc)).toBe(Number(await docMeta(id, doc, "snap_at")) + SNAPSHOT_EVERY_MS);
    // An early run does nothing and keeps the deadline.
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    expect((await serverDoc(id, doc)).updates).toHaveLength(1);
    expect(await alarmAt(id, doc)).not.toBeNull();
    // Ten minutes on, the socket still open and silent: the alarm compacts, then the report goes once it is due.
    await backdate(id, doc, "snap_at", SNAPSHOT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    const after = await serverDoc(id, doc);
    expect([after.chunks, after.updates.length, after.text]).toEqual([1, 0, "sparse"]);
    expect(await alarmAt(id, doc)).toBe(Number(await docMeta(id, doc, "report_at")));
    await backdate(id, doc, "report_at", REPORT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    const snaps = (await roomEvents(id)).filter((e) => e.kind === "doc.snapshotted");
    expect(snaps.map((e) => JSON.parse(e.body) as { gen: number; editors: string[] })).toMatchObject([{ gen: 1, editors: [ANN] }]);
    // Nothing pending: no alarm left.
    expect(await alarmAt(id, doc)).toBeNull();
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    a.close();
  });

  it("never reports sooner than REPORT_EVERY_MS after the last report, even when the alarm runs early", async () => {
    const { id, owner } = await room(ANN);
    const doc = await createDoc(owner);
    const a = await open(id, doc, ANN, 96);
    await a.synced;
    const edit = async (s: string, n: number) => {
      (a.doc as Y.Doc).getText("t").insert(0, s);
      await until(async () => (await serverDoc(id, doc)).updates.length === 1, `edit ${n} stored`);
      await backdate(id, doc, "snap_at", SNAPSHOT_EVERY_MS);
      expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
      expect((await serverDoc(id, doc)).updates).toHaveLength(0);
    };
    const reports = async () => (await roomEvents(id)).filter((e) => e.kind === "doc.snapshotted").length;
    await edit("one ", 1);
    await backdate(id, doc, "report_at", REPORT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    expect(await reports()).toBe(1);
    const reportedAt = Number(await docMeta(id, doc, "reported_at"));
    // A second snapshot right after: its report waits out REPORT_EVERY_MS from the first, however often the alarm runs.
    await edit("two ", 2);
    expect(Number(await docMeta(id, doc, "report_at"))).toBeGreaterThanOrEqual(reportedAt + REPORT_EVERY_MS);
    for (let i = 0; i < 3; i++) expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    expect(await reports()).toBe(1);
    expect(await docMeta(id, doc, "report_due")).toBe("1");
    expect(await alarmAt(id, doc)).toBe(Number(await docMeta(id, doc, "report_at")));
    // A third snapshot coalesces into that one report.
    await edit("three ", 3);
    await backdate(id, doc, "report_at", REPORT_EVERY_MS);
    expect(await runDurableObjectAlarm(docStub(id, doc))).toBe(true);
    const snaps = (await roomEvents(id)).filter((e) => e.kind === "doc.snapshotted");
    expect(snaps.map((e) => (JSON.parse(e.body) as { gen: number }).gen)).toEqual([1, 3]);
    a.close();
  });
});

describe("Yjs 14 through the Yjs 13 DocDO (issue #86, pins Spike 5)", () => {
  it("stores and relays a Yjs 14 rc client's update bytes unchanged; state vectors match; a late Yjs 14 joiner rebuilds", async () => {
    const { id, owner } = await room(ANN, BOB, CAROL);
    const doc = await createDoc(owner);
    const mods = (name: string, client: number) => ({ Y: Y14, sync: sync14 as never, awareness: awareness14 as never, client, name });
    const a = await open(id, doc, ANN, 101, mods(ANN, 101)), b = await open(id, doc, BOB, 102, mods(BOB, 102));
    await Promise.all([a.synced, b.synced]);
    const json = (p: Peer) => JSON.stringify((p.doc as Y14.Doc).get("t").toJSON());
    (a.doc as Y14.Doc).get("t").insert(0, "hello from fourteen");
    await until(() => json(b) === json(a), "a's Yjs 14 edit at b");
    const update = a.sent.at(-1)!;
    // b received exactly a's bytes in a sync update frame, and the DocDO stored exactly those bytes.
    const relayed = b.frames.map((f) => { const d = decoding.createDecoder(f); return [decoding.readVarUint(d), decoding.readVarUint(d), d] as const; })
      .filter(([t, k]) => t === 0 && k === 2).map(([, , d]) => [...decoding.readVarUint8Array(d)]);
    expect(relayed).toContainEqual([...update]);
    expect((await serverDoc(id, doc)).updates.map((u) => [...u])).toContainEqual([...update]);
    const server = await serverDoc(id, doc);
    expect(sv([...Y14.encodeStateVector(a.doc as Y14.Doc)])).toEqual(sv(server.sv));
    expect(sv([...Y14.encodeStateVector(b.doc as Y14.Doc)])).toEqual(sv(server.sv));
    a.close(); b.close();
    await until(async () => (await serverDoc(id, doc)).updates.length === 0, "compaction");
    await evictDurableObject(docStub(id, doc), { webSockets: "close" });
    const late = await open(id, doc, CAROL, 103, mods(CAROL, 103));
    await late.synced;
    expect(json(late)).toBe(json(a));
    late.close();
  });
});

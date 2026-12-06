import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { describe, expect, it } from "vitest";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { open, states, stub, sv, until } from "./helpers";

/** One awareness entry as a raw frame, so a test can send what no well-behaved client would. */
function awarenessFrame(client: number, clock: number, state: string): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, 1);
  encoding.writeVarUint(inner, client);
  encoding.writeVarUint(inner, clock);
  encoding.writeVarString(inner, state);
  const f = encoding.createEncoder();
  encoding.writeVarUint(f, 1);
  encoding.writeVarUint8Array(f, encoding.toUint8Array(inner));
  return encoding.toUint8Array(f);
}

/** Awareness entries across a newcomer's raw frames. */
function countEntries(frames: Uint8Array[]): number {
  let n = 0;
  for (const f of frames) {
    const d = decoding.createDecoder(f);
    if (decoding.readVarUint(d) !== 1) continue;
    n += decoding.readVarUint(decoding.createDecoder(decoding.readVarUint8Array(d)));
  }
  return n;
}

async function members(doc: string, ...ps: string[]) {
  for (const p of ps) await stub(doc).addMember(p);
}

describe("criterion 1: convergence across hibernation and reload", () => {
  it("3 browser-like peers and 1 in-Worker agent converge after evictDurableObject, and the reloaded snapshot matches", async () => {
    const room = "r1", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b", "user:c", "agent:wren");
    const [a, b, c] = await Promise.all([open(doc, room, "user:a", 1), open(doc, room, "user:b", 2), open(doc, room, "user:c", 3)]);
    await Promise.all([a.synced, b.synced, c.synced]);
    const agent = env.AGENT.getByName("wren");
    await agent.join(doc, room, "agent:wren", 4);

    a.doc.getText("t").insert(0, "alpha ");
    b.doc.getText("t").insert(0, "beta ");
    await agent.type(0, "wren ");
    const peers = [a, b, c];
    const settled = async (len: number) => {
      const st = await agent.state();
      return peers.every((p) => p.doc.getText("t").length === len) && st.text.length === len;
    };
    await until(() => settled(16), "first edits to reach every peer");

    // Hibernate: the instance (and its in-memory Y.Doc) goes; the sockets stay.
    const before = await stub(doc).measure();
    await evictDurableObject(stub(doc));
    c.doc.getText("t").insert(0, "gamma ");
    await agent.type(0, "after ");
    await until(() => settled(28), "post-eviction edits to reach every peer");

    const server = await stub(doc).measure();
    expect(server.boots).toBe(before.boots + 1);
    const agentState = await agent.state();
    const want = sv(server.stateVector);
    for (const p of peers) expect(sv(Y.encodeStateVector(p.doc))).toEqual(want);
    expect(sv(agentState.stateVector)).toEqual(want);
    expect(new Set(peers.map((p) => p.doc.getText("t").toString()).concat(agentState.text, server.text)).size).toBe(1);
    expect(want.map(([client]) => client)).toEqual([1, 2, 3, 4]);

    // What each end of a socket receives under compat date 2026-09-20.
    expect([...a.frameTypes]).toEqual(["Blob"]);
    expect(agentState.frameTypes).toEqual(["ArrayBuffer"]);

    // Everyone leaves: the last close folds the update log into the snapshot. Then a cold instance reloads it.
    for (const p of peers) p.close();
    await agent.leave();
    await until(async () => (await stub(doc).measure()).updates === 0, "compaction on last close");
    await evictDurableObject(stub(doc), { webSockets: "close" });
    const cold = await stub(doc).measure();
    expect(cold.chunks).toBe(1);
    expect(sv(cold.stateVector)).toEqual(want);
    expect(cold.text).toBe(server.text);
  });
});

describe("AgentPeer", () => {
  it("closes its previous socket when it joins again", async () => {
    const room = "r1b", doc = `${room}:notes`;
    await members(doc, "agent:wren");
    const agent = env.AGENT.getByName("wren-rejoin");
    await agent.join(doc, room, "agent:wren", 9);
    await agent.join(doc, room, "agent:wren", 9);
    await agent.leave();
    await until(async () => (await stub(doc).awarenessRows()).length === 0, "the agent's state to clear once its only socket closes");
  });
});

describe("criterion 2: a newcomer after hibernation sees existing awareness (partykit#420)", () => {
  it("gets every live peer's state before its own step 2 arrives", async () => {
    const room = "r2", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b", "user:c");
    const a = await open(doc, room, "user:a", 11);
    const b = await open(doc, room, "user:b", 12);
    await until(async () => (await stub(doc).awarenessRows()).length === 2, "a and b awareness on the server");
    await evictDurableObject(stub(doc));

    const c = await open(doc, room, "user:c", 13);
    let atSync: number[] = [];
    await c.synced.then(() => { atSync = states(c); });
    expect(atSync).toEqual([11, 12, 13]);
    expect(c.awareness.getStates().get(11)).toEqual({ name: "user:a" });
    await until(() => states(a).includes(13) && states(b).includes(13), "c's state to reach a and b");
    for (const p of [a, b, c]) p.close();
  });

  it("sends a large room's awareness to a newcomer in bounded frames", async () => {
    const room = "r2b", doc = `${room}:notes`;
    // 20 peers over 4 principals, since one principal may hold at most 8 sockets.
    await members(doc, "user:a0", "user:a1", "user:a2", "user:a3", "user:c");
    const pad = "x".repeat(60_000);
    const peers = [];
    for (let i = 0; i < 20; i++) {
      const p = await open(doc, room, `user:a${i % 4}`, 1100 + i);
      p.awareness.setLocalState({ name: "user:a", pad });
      peers.push(p);
    }
    await until(async () => (await stub(doc).awarenessRows()).filter((r) => r.state.length > 60_000).length === 20, "20 large states on the server");

    const res = await stub(doc).fetch("http://doc/?client=1199", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:c" } });
    const ws = res.webSocket!;
    const frames: Uint8Array[] = [];
    ws.addEventListener("message", (e) => {
      void (async () => frames.push(new Uint8Array(e.data instanceof Blob ? await e.data.arrayBuffer() : (e.data as ArrayBuffer))))();
    });
    ws.accept();
    await until(() => countEntries(frames) === 20, "all 20 states at the newcomer");
    const aw = frames.filter((f) => f[0] === 1);
    expect(aw.length).toBeGreaterThan(1);
    for (const f of aw) expect(f.byteLength).toBeLessThanOrEqual(1_048_576 + 1024);
    ws.close(1000);
    for (const p of peers) p.close();
  });
});

describe("criterion 3: closing one peer leaves the others' awareness (partykit#421)", () => {
  it("removes only the closed peer, everywhere", async () => {
    const room = "r3", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b", "user:c", "user:d");
    const a = await open(doc, room, "user:a", 21);
    const b = await open(doc, room, "user:b", 22);
    const c = await open(doc, room, "user:c", 23);
    await until(() => [a, b, c].every((p) => states(p).length === 3), "all three states everywhere");
    await evictDurableObject(stub(doc));

    c.close();
    await until(() => !states(a).includes(23) && !states(b).includes(23), "c's removal to reach a and b");
    expect(states(a)).toEqual([21, 22]);
    expect(states(b)).toEqual([21, 22]);
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([21, 22]);
    const d = await open(doc, room, "user:d", 24);
    await d.synced;
    expect(states(d)).toEqual([21, 22, 24]);
    for (const p of [a, b, d]) p.close();
  });

  it("ignores a frame in which one socket speaks for another client", async () => {
    const room = "r3b", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 31);
    const b = await open(doc, room, "user:b", 32);
    await until(() => states(a).length === 2 && states(b).length === 2, "both states everywhere");
    // a sends a removal of b's state with a clock far ahead.
    a.ws.send(awarenessFrame(32, 999, "null"));
    b.awareness.setLocalState({ name: "user:b", typing: true });
    await until(() => a.awareness.getStates().get(32)?.typing === true, "b's next real update at a");
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([31, 32]);
    a.close(); b.close();
  });

  it("refuses another principal's clientID, and a connect without one", async () => {
    const room = "r3d", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 51);
    const b = await open(doc, room, "user:b", 52);
    await until(() => states(b).includes(51), "a at b");
    const taken = await stub(doc).fetch("http://doc/?client=51", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:b" } });
    expect(taken.status).toBe(409);

    // Without ?client= the server couldn't leave the joining client out of its snapshot.
    const none = await stub(doc).fetch("http://doc/", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:b" } });
    expect(none.status).toBe(400);
    expect(states(b)).toContain(51);
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([51, 52]);
    a.close(); b.close();
  });

  it("closes a socket whose awareness state isn't JSON, and peers keep processing frames", async () => {
    const room = "r3e", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 61);
    const b = await open(doc, room, "user:b", 62);
    await until(() => states(b).includes(61), "a at b");
    const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
    a.ws.send(awarenessFrame(61, 999, "{not json"));
    expect(await closed).toBe(1003);
    // Never stored or relayed; the close then clears a's state as for any leaving peer.
    await until(() => !states(b).includes(61), "a's removal at b");
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([62]);
    const c = await open(doc, room, "user:a", 63);
    c.doc.getText("t").insert(0, "still flowing");
    await until(() => b.doc.getText("t").toString() === "still flowing", "a later update at b");
    b.close(); c.close();
  });

  it("shows a client again after it leaves and rejoins with the same clientID", async () => {
    const room = "r3f", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 71);
    const b = await open(doc, room, "user:b", 72);
    await until(() => states(a).includes(72), "b at a");
    b.close();
    await until(() => !states(a).includes(72), "b's removal at a");
    const again = await open(doc, room, "user:b", 72);
    await again.synced;
    await until(() => states(a).includes(72), "b back at a");
    a.close(); again.close();
  });

  it("stops sending to a removed member's idle socket and closes it", async () => {
    const room = "r3g", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 81);
    const b = await open(doc, room, "user:b", 82);
    await Promise.all([a.synced, b.synced]);
    const closed = new Promise<number>((r) => b.ws.addEventListener("close", (e) => r(e.code)));
    await stub(doc).removeMember("user:b");
    a.doc.getText("t").insert(0, "secret");
    expect(await closed).toBe(1008);
    expect(b.doc.getText("t").toString()).toBe("");
    a.close();
  });

  it("closes a socket whose awareness frame declares more entries than a client sends", async () => {
    const room = "r3h", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 91);
    const b = await open(doc, room, "user:b", 92);
    await until(() => states(b).includes(91), "a at b");
    const inner = encoding.createEncoder();
    // Well-formed, so only the count gives it away; a hostile one would declare millions.
    encoding.writeVarUint(inner, 1_000);
    for (let i = 0; i < 1_000; i++) { encoding.writeVarUint(inner, i); encoding.writeVarUint(inner, 1); encoding.writeVarString(inner, "null"); }
    const f = encoding.createEncoder();
    encoding.writeVarUint(f, 1);
    encoding.writeVarUint8Array(f, encoding.toUint8Array(inner));
    const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
    a.ws.send(encoding.toUint8Array(f));
    expect(await closed).toBe(1003);
    b.close();
  });

  it("closes a socket whose awareness frame carries bytes after the update", async () => {
    const room = "r3j", doc = `${room}:notes`;
    await members(doc, "user:a");
    const a = await open(doc, room, "user:a", 111);
    await a.synced;
    const frame = awarenessFrame(111, 5, "null");
    const padded = new Uint8Array(frame.byteLength + 100_000);
    padded.set(frame);
    const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
    a.ws.send(padded);
    expect(await closed).toBe(1003);
  });

  it("leaves a removed member's state out of a newcomer's snapshot", async () => {
    const room = "r3k", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b", "user:c");
    const a = await open(doc, room, "user:a", 121);
    const b = await open(doc, room, "user:b", 122);
    await until(() => states(a).includes(122), "b at a");
    const closed = new Promise<number>((r) => b.ws.addEventListener("close", (e) => r(e.code)));
    await stub(doc).removeMember("user:b");
    const c = await open(doc, room, "user:c", 123);
    await c.synced;
    expect(states(c)).toEqual([121, 123]);
    expect(await closed).toBe(1008);
    await until(() => !states(a).includes(122), "b's state gone at a");
    a.close();
    c.close();
  });

  it("closes the older socket when the same client reconnects", async () => {
    const room = "r3l", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const old = await open(doc, room, "user:a", 131);
    const b = await open(doc, room, "user:b", 132);
    await until(() => states(b).includes(131), "a at b");
    const closed = new Promise<number>((r) => old.ws.addEventListener("close", (e) => r(e.code)));
    const fresh = await open(doc, room, "user:a", 131);
    fresh.awareness.setLocalState({ name: "user:a", v: "fresh" });
    expect(await closed).toBe(1000);
    await until(() => (b.awareness.getStates().get(131) as { v?: string } | undefined)?.v === "fresh", "fresh state at b");
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([131, 132]);
    fresh.close();
    b.close();
  });

  it("doesn't send a reconnecting client its own older state", async () => {
    const room = "r3m", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const old = await open(doc, room, "user:a", 141);
    const b = await open(doc, room, "user:b", 142);
    old.awareness.setLocalState({ name: "user:a", v: "old" });
    await until(() => (b.awareness.getStates().get(141) as { v?: string } | undefined)?.v === "old", "old state at b");
    const fresh = await open(doc, room, "user:a", 141);
    await fresh.synced;
    await until(async () => (await stub(doc).awarenessRows()).find((r) => r.client === 141)?.state.includes("old") === false, "fresh state on the server");
    expect(fresh.awareness.getLocalState()).toEqual({ name: "user:a" });
    fresh.close();
    b.close();
  });

  it("refuses a ninth socket for one principal", async () => {
    const room = "r3n", doc = `${room}:notes`;
    await members(doc, "user:a");
    const peers = [];
    for (let i = 0; i < 8; i++) peers.push(await open(doc, room, "user:a", 150 + i));
    const ninth = await stub(doc).fetch("http://doc/?client=158", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:a" } });
    expect(ninth.status).toBe(429);
    // A reconnect of a client it already holds still goes through.
    const again = await open(doc, room, "user:a", 150);
    again.close();
    for (const p of peers) p.close();
  });

  it("refuses a 65th socket for one doc", async () => {
    const room = "r3p", doc = `${room}:notes`;
    const ps = Array.from({ length: 9 }, (_, i) => `user:p${i}`);
    await members(doc, ...ps);
    const peers = [];
    for (let i = 0; i < 64; i++) peers.push(await open(doc, room, ps[i % 8]!, 200 + i));
    const full = await stub(doc).fetch("http://doc/?client=300", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:p8" } });
    expect(full.status).toBe(429);
    for (const p of peers) p.close();
  });

  it("clears every socket of a removed member in one pass", async () => {
    const room = "r3o", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 160);
    const bs = [];
    for (let i = 1; i <= 5; i++) bs.push(await open(doc, room, "user:b", 160 + i));
    await until(() => states(a).length === 6, "b's five states at a");
    const closed = bs.map((b) => new Promise<number>((r) => b.ws.addEventListener("close", (e) => r(e.code))));
    await stub(doc).removeMember("user:b");
    const before = a.received();
    a.doc.getText("t").insert(0, "x");
    expect(await Promise.all(closed)).toEqual([1008, 1008, 1008, 1008, 1008]);
    await until(() => states(a).length === 1, "b's states gone at a");
    // All five removals in one frame, not one broadcast (and one rescan) per socket.
    expect(a.received() - before).toBe(1);
    a.close();
  });

  it("answers only one sync step 1 per socket", async () => {
    const room = "r3q", doc = `${room}:notes`;
    await members(doc, "user:a");
    const a = await open(doc, room, "user:a", 170);
    await a.synced;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeSyncStep1(enc, new Y.Doc());
    const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
    a.ws.send(encoding.toUint8Array(enc));
    expect(await closed).toBe(1008);
  });

  it("closes a socket whose sync frame carries bytes after the message, before applying it", async () => {
    const room = "r3r", doc = `${room}:notes`;
    await members(doc, "user:a");
    const a = await open(doc, room, "user:a", 180);
    await a.synced;
    const other = new Y.Doc();
    other.getText("t").insert(0, "padded");
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeUpdate(enc, Y.encodeStateAsUpdate(other));
    const frame = encoding.toUint8Array(enc);
    const padded = new Uint8Array(frame.byteLength + 100_000);
    padded.set(frame);
    const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
    a.ws.send(padded);
    expect(await closed).toBe(1003);
    expect((await stub(doc).measure()).text).toBe("");
  });

  it("rate-limits upgrades per principal, reconnects included", async () => {
    const room = "r3s", doc = `${room}:notes`;
    await members(doc, "user:a");
    for (let i = 0; i < 10; i++) (await open(doc, room, "user:a", 190)).close();
    const eleventh = await stub(doc).fetch("http://doc/?client=190", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:a" } });
    expect(eleventh.status).toBe(429);
  });

  it("keeps the rate windows across eviction, so a wake doesn't hand out a fresh budget", async () => {
    const room = "r3w", doc = `${room}:notes`;
    await members(doc, "user:a");
    for (let i = 0; i < 10; i++) (await open(doc, room, "user:a", 495)).close();
    await evictDurableObject(stub(doc));
    const eleventh = await stub(doc).fetch("http://doc/?client=495", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:a" } });
    expect(eleventh.status).toBe(429);
  });

  it("keeps no row for a departed client, yet a long-lived peer still sees it rejoin", async () => {
    const room = "r3t", doc = `${room}:notes`;
    const ps = Array.from({ length: 8 }, (_, i) => `user:t${i}`);
    await members(doc, "user:a", ...ps);
    const a = await open(doc, room, "user:a", 400);
    for (let i = 0; i < 70; i++) {
      const p = await open(doc, room, ps[i % 8]!, 401 + i);
      await until(() => states(a).includes(401 + i), "churned client at a");
      p.close();
      await until(() => !states(a).includes(401 + i), "churned client gone at a");
    }
    // Only a's row: churned clientIDs leave nothing behind, however long the doc stays occupied.
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([400]);
    // a still remembers 401's removal clock; a fresh Awareness for 401 (clock 1) is stamped past it.
    const back = await open(doc, room, ps[0]!, 401);
    await until(() => states(a).includes(401), "401 back at a");
    back.close();
    a.close();
    await until(async () => (await stub(doc).awarenessRows()).length === 0, "every row gone once the room is empty");
  });

  it("ignores a client's own awareness clock, so it can't exhaust the doc's clock", async () => {
    const room = "r3v", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const a = await open(doc, room, "user:a", 490);
    const b = await open(doc, room, "user:b", 491);
    await until(() => states(b).includes(490), "a at b");
    a.ws.send(awarenessFrame(490, Number.MAX_SAFE_INTEGER, JSON.stringify({ name: "user:a", v: 1 })));
    await until(() => (b.awareness.getStates().get(490) as { v?: number } | undefined)?.v === 1, "v1 at b");
    expect((await stub(doc).awarenessRows()).every((r) => r.clock < 1_000)).toBe(true);
    a.awareness.setLocalState({ name: "user:a", v: 2 });
    await until(() => (b.awareness.getStates().get(490) as { v?: number } | undefined)?.v === 2, "v2 at b");
    a.close();
    b.close();
  });

  it("closes a socket that sends more than its byte budget", async () => {
    const room = "r3u", doc = `${room}:notes`;
    await members(doc, "user:a");
    const a = await open(doc, room, "user:a", 480);
    await a.synced;
    const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
    // 70 distinct 1 MB updates, each one valid, add up to more than 64 MiB in a minute.
    for (let i = 0; i < 70 && a.ws.readyState === WebSocket.OPEN; i++) {
      const d = new Y.Doc();
      d.getText("t").insert(0, String(i % 10).repeat(1_000_000));
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      sync.writeUpdate(enc, Y.encodeStateAsUpdate(d));
      a.ws.send(encoding.toUint8Array(enc));
    }
    expect(await closed).toBe(1013);
  });

  it("doesn't record refused attempts, so retries can't grow the rate table", async () => {
    const room = "r3x", doc = `${room}:notes`;
    await members(doc, "user:a");
    for (let i = 0; i < 10; i++) (await open(doc, room, "user:a", 496)).close();
    for (let i = 0; i < 50; i++) {
      const r = await stub(doc).fetch("http://doc/?client=496", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:a" } });
      expect(r.status).toBe(429);
    }
    const rows = await runInDurableObject(stub(doc), (_, state) => state.storage.sql.exec("SELECT count(*) AS n FROM rate WHERE kind = 'connect'").one().n);
    expect(rows).toBe(10);
  });

  it("prunes every principal's expired rate rows, not just the caller's", async () => {
    const room = "r3q", doc = `${room}:notes`;
    await members(doc, "user:a");
    // A principal who left long ago, with rows past the window, while the DO stayed up.
    await runInDurableObject(stub(doc), (_, state) => state.storage.sql.exec("INSERT INTO rate (principal, kind, t, n) VALUES ('user:gone', 'frame', 0, 1)"));
    (await open(doc, room, "user:a", 501)).close();
    const rows = await runInDurableObject(stub(doc), (_, state) => state.storage.sql.exec("SELECT count(*) AS n FROM rate WHERE principal = 'user:gone'").one().n);
    expect(rows).toBe(0);
  });

  it("charges text frames to the byte budget too", async () => {
    const room = "r3y", doc = `${room}:notes`;
    await members(doc, "user:a");
    // 11 Mi characters is up to 33 MiB of UTF-8, so the second such frame passes the 64 MiB budget.
    const big = "x".repeat(11 * 1_048_576), codes: number[] = [];
    for (const client of [498, 499]) {
      const a = await open(doc, room, "user:a", client);
      const closed = new Promise<number>((r) => a.ws.addEventListener("close", (e) => r(e.code)));
      a.ws.send(big);
      codes.push(await closed);
    }
    expect(codes).toEqual([1003, 1013]);
  });

  it("frees a removed member's clientID for a member in the same connect", async () => {
    const room = "r3z", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const b = await open(doc, room, "user:b", 500);
    await b.synced;
    await stub(doc).removeMember("user:b");
    const a = await stub(doc).fetch("http://doc/?client=500", { headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": "user:a" } });
    expect(a.status).toBe(101);
    a.webSocket?.accept();
    a.webSocket?.close();
    b.close();
  });

  it("keeps a client's state when an older socket of the same client closes after a reconnect", async () => {
    const room = "r3c", doc = `${room}:notes`;
    await members(doc, "user:a", "user:b");
    const old = await open(doc, room, "user:a", 41);
    const b = await open(doc, room, "user:b", 42);
    await until(() => states(b).includes(41), "a at b");
    const fresh = await open(doc, room, "user:a", 41);
    await fresh.synced;
    old.close();
    await until(async () => (await stub(doc).measure()).messages > 0, "server to process");
    await new Promise((r) => setTimeout(r, 200));
    expect(states(b)).toContain(41);
    expect((await stub(doc).awarenessRows()).map((r) => r.client)).toEqual([41, 42]);
    fresh.close(); b.close();
  });
});

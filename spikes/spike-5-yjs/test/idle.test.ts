import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as awareness from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { open, sleep, states, stub, sv, until } from "./helpers";

const IDLE_MS = 60_000;

describe("criterion 4: idle sockets and snapshot size", () => {
  it(`3 idle sockets cause 0 DocDO wakes over ${IDLE_MS / 1000} s`, async () => {
    const room = "r4", doc = `${room}:notes`;
    for (const p of ["user:a", "user:b", "user:c"]) await stub(doc).addMember(p);
    const peers = [await open(doc, room, "user:a", 51), await open(doc, room, "user:b", 52), await open(doc, room, "user:c", 53)];
    peers[0]!.doc.getText("t").insert(0, "hello");
    await until(() => peers.every((p) => states(p).length === 3 && p.doc.getText("t").length === 5), "setup to settle");
    await sleep(500);
    const before = await stub(doc).measure();
    const got = peers.map((p) => p.received());
    // The server keeps no timers and no alarm, so only a peer's frame could wake it.
    expect(await runInDurableObject(stub(doc), (_, state) => state.storage.getAlarm())).toBeNull();
    await evictDurableObject(stub(doc));

    const t0 = Date.now();
    await sleep(IDLE_MS);
    const after = await stub(doc).measure();
    console.log(`idle ${Date.now() - t0} ms: webSocketMessage calls ${after.messages - before.messages}, constructor runs ${after.boots - before.boots} (1 is this measure() call)`);
    expect(after.messages - before.messages).toBe(0);
    expect(after.boots - before.boots).toBe(1);
    expect(peers.map((p) => p.received())).toEqual(got);
    // Awareness survived a minute with no renewals.
    for (const p of peers) expect(states(p)).toEqual([51, 52, 53]);
    for (const p of peers) p.close();
  });

  for (const shape of ["one paste", "10,000 edits at random positions"] as const) {
    it(`records the snapshot of a 1 MB-text doc (${shape})`, async () => {
      const room = shape === "one paste" ? "r4p" : "r4e", doc = `${room}:big`;
      await stub(doc).addMember("user:a");
      await stub(doc).addMember("user:b");
      // Built offline, so the whole document reaches the server as one sync step 2 frame on connect (1.0 or 1.2 MB):
      // the case of a peer seeding or recovering a doc, which splitting edits can't help.
      const offline = new Y.Doc();
      offline.clientID = 61;
      const t = offline.getText("t");
      let seed = 42;
      const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
      const line = "The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. 0123456789!".padEnd(99, ".") + "\n";
      offline.transact(() => {
        if (shape === "one paste") t.insert(0, line.repeat(10_000));
        else for (let i = 0; i < 10_000; i++) t.insert(Math.floor(rand() * (t.length + 1)), line);
      });
      expect(t.length).toBe(1_000_000);
      const a = await open(doc, room, "user:a", 61, { Y, sync, awareness, doc: offline, name: "user:a" });
      await until(async () => (await stub(doc).measure()).text.length === 1_000_000, "the full-state step 2 to land", 30_000);
      // And the other way: a fresh peer gets the whole doc from the server in one step 2.
      const b = await open(doc, room, "user:b", 62);
      await b.synced;
      expect(b.doc.getText("t").toString()).toBe(t.toString());
      b.close();
      a.close();
      await until(async () => (await stub(doc).measure()).updates === 0, "compaction on last close", 30_000);
      const warm = await stub(doc).measure();
      await evictDurableObject(stub(doc), { webSockets: "close" });
      const t0 = Date.now();
      const cold = await stub(doc).measure();
      const loadMs = Date.now() - t0;
      console.log(`1 MB text, ${shape}: snapshot ${cold.snapshotBytes} bytes in ${cold.chunks} chunk(s); cold load + measure ${loadMs} ms; client update ${Y.encodeStateAsUpdate(offline).byteLength} bytes`);
      expect(cold.snapshotBytes).toBe(warm.snapshotBytes);
      expect(cold.chunks).toBe(Math.ceil(cold.snapshotBytes / 1_000_000));
      expect(sv(cold.stateVector)).toEqual(sv(Y.encodeStateVector(a.doc)));
      expect(cold.text).toBe(t.toString());
    });
  }

  it("persists a full-state step 2 larger than a SQLite row", async () => {
    const room = "r4x", doc = `${room}:big`;
    await stub(doc).addMember("user:a");
    const offline = new Y.Doc();
    offline.clientID = 71;
    offline.getText("t").insert(0, "0123456789".repeat(300_000));
    expect(Y.encodeStateAsUpdate(offline).byteLength).toBeGreaterThan(2_000_000);
    const a = await open(doc, room, "user:a", 71, { Y, sync, awareness, doc: offline, name: "user:a" });
    await until(async () => (await stub(doc).measure()).text.length === 3_000_000, "the 3 MB step 2 to land", 30_000);
    // Evicted while a is still connected, so only what was written as the frame arrived can bring it back.
    await evictDurableObject(stub(doc));
    const cold = await stub(doc).measure();
    expect(cold.text.length).toBe(3_000_000);
    expect(cold.chunks).toBe(Math.ceil(cold.snapshotBytes / 1_000_000));
    a.close();
  });
});

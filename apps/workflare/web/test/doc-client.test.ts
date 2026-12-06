import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { AWARENESS_MIN_INTERVAL_MS, connectDoc, editable, type DocStatus } from "../src/doc-client.ts";
import { RECHECK_DELAY_MS } from "../src/room-client.ts";
import { docList, toneOf } from "../src/docs.ts";
import type { UiEvent } from "../src/types.ts";

/** A controllable stand-in for the browser WebSocket, carrying binary frames. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  send(b: Uint8Array) { this.sent.push(b); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  deliver(b: Uint8Array) { this.onmessage?.({ data: b.slice().buffer }); }
  drop(code: number) { this.readyState = 3; this.onclose?.({ code }); }
  /** [message type, sync kind or -1] of each frame sent. */
  kinds() { return this.sent.map((f) => { const d = decoding.createDecoder(f); const t = decoding.readVarUint(d); return [t, t === 0 ? decoding.readVarUint(d) : -1]; }); }
}
const last = () => FakeSocket.all.at(-1)!;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { FakeSocket.all = []; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

function start(extra: { member?: () => Promise<boolean>; maxDocBytes?: number } = {}) {
  const doc = new Y.Doc();
  doc.clientID = 4242;
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState({ user: { name: "ann" } });
  const statuses: DocStatus[] = [];
  const client = connectDoc({
    ...extra, doc, awareness,
    url: (c) => `wss://wf.example/rooms/r/docs/d/ws?client=${c}`,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    onStatus: (s) => statuses.push(s),
    random: () => 0.5,
  });
  return { doc, awareness, client, statuses };
}

const step2Frame = () => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeSyncStep2(e, new Y.Doc()); return encoding.toUint8Array(e); };
const updateFrame = (update: Uint8Array) => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeUpdate(e, update); return encoding.toUint8Array(e); };

describe("doc client (issue #86)", () => {
  it("names its clientID, takes ArrayBuffer frames, and sends step 1 and its awareness on each open", () => {
    start();
    expect(last().url).toMatch(/\?client=4242$/);
    expect(last().binaryType).toBe("arraybuffer");
    last().open();
    expect(last().kinds()).toEqual([[0, 0], [1, -1]]);
  });

  it("sends local edits, applies remote ones without echoing them", async () => {
    const { doc } = start();
    last().open();
    doc.getText("t").insert(0, "mine");
    expect(last().kinds().at(-1)).toEqual([0, 2]);
    const other = new Y.Doc();
    other.getText("t").insert(0, "theirs ");
    const before = last().sent.length;
    last().deliver(updateFrame(Y.encodeStateAsUpdate(other)));
    await flush();
    expect(doc.getText("t").toString()).toContain("theirs");
    expect(last().sent.length).toBe(before);
  });

  it("sends awareness on a change only, and drops other peers' states when the socket drops", async () => {
    const { awareness } = start();
    last().open();
    const n = last().sent.length;
    awareness.setLocalStateField("cursor", { anchor: 1 });
    vi.advanceTimersByTime(AWARENESS_MIN_INTERVAL_MS);
    expect(last().sent.length).toBe(n + 1);
    const peer = new awarenessProtocol.Awareness(new Y.Doc());
    peer.setLocalState({ user: { name: "bob" } });
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(peer, [peer.clientID]));
    last().deliver(encoding.toUint8Array(e));
    await flush();
    expect(awareness.getStates().size).toBe(2);
    last().drop(1006);
    expect(awareness.getStates().size).toBe(1);
  });

  it("sends at most one awareness frame per AWARENESS_MIN_INTERVAL_MS, and the latest state when it ends", () => {
    const { awareness } = start();
    last().open();
    vi.advanceTimersByTime(AWARENESS_MIN_INTERVAL_MS);
    const n = last().sent.length;
    for (let i = 1; i <= 20; i++) awareness.setLocalStateField("cursor", { anchor: i });
    expect(last().sent.length).toBe(n + 1);
    vi.advanceTimersByTime(AWARENESS_MIN_INTERVAL_MS);
    expect(last().sent.length).toBe(n + 2);
    const peer = new awarenessProtocol.Awareness(new Y.Doc());
    const d = decoding.createDecoder(last().sent.at(-1)!);
    expect(decoding.readVarUint(d)).toBe(1);
    awarenessProtocol.applyAwarenessUpdate(peer, decoding.readVarUint8Array(d), "test");
    expect((peer.getStates().get(4242) as { cursor: { anchor: number } }).cursor.anchor).toBe(20);
    vi.advanceTimersByTime(10 * AWARENESS_MIN_INTERVAL_MS);
    expect(last().sent.length).toBe(n + 2);
  });

  it("stops on 1008, and retry() reopens once; stops as rejected on 1009 and 1003, which retry() can't undo", () => {
    const { client, statuses } = start();
    last().open(); last().drop(1008);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(statuses.at(-1)).toBe("not_member");
    client.retry();
    expect(FakeSocket.all).toHaveLength(2);
    last().open(); last().drop(1009);
    vi.advanceTimersByTime(60_000);
    expect(statuses.at(-1)).toBe("rejected");
    client.retry();
    expect(FakeSocket.all).toHaveLength(2);
    start();
    last().open(); last().drop(1003);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it("keeps the editor read-only after confirmed membership loss until a retry reconnects, and for good once rejected", async () => {
    const member = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const { client, statuses } = start({ member });
    const can = () => editable(statuses.at(-1)!);
    expect(can()).toBe(true);
    last().open();
    expect([statuses.at(-1), can()]).toEqual(["live", true]);
    last().drop(1008);
    await flush();
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
    expect([statuses.at(-1), can()]).toEqual(["not_member", false]);
    client.retry();
    expect([statuses.at(-1), can()]).toEqual(["connecting", true]);
    last().open();
    expect([statuses.at(-1), can()]).toEqual(["live", true]);
    last().drop(1009);
    expect([statuses.at(-1), can()]).toEqual(["rejected", false]);
    client.retry();
    expect([statuses.at(-1), can()]).toEqual(["rejected", false]);
    expect((["connecting", "live", "backoff"] as DocStatus[]).every(editable)).toBe(true);
    expect((["not_member", "rejected", "closed"] as DocStatus[]).some(editable)).toBe(false);
  });

  it("never sends a local edit that would take the doc past the cap: it stops as rejected and closes the socket", () => {
    const { doc, client, statuses } = start({ maxDocBytes: 2_000 });
    last().open();
    expect(client.fits(500)).toBe(true);
    expect(client.fits(5_000)).toBe(false);
    doc.getText("t").insert(0, "small");
    expect(last().kinds().at(-1)).toEqual([0, 2]);
    const sent = last().sent.length;
    doc.getText("t").insert(0, "x".repeat(3_000));
    expect(last().sent.length).toBe(sent);
    expect(statuses.at(-1)).toBe("rejected");
    expect(last().readyState).toBe(3);
    doc.getText("t").insert(0, "more");
    expect(last().sent.length).toBe(sent);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("backs off 1 s after 1013 and 250 ms otherwise, and resyncs with the same doc on reconnect", async () => {
    const { doc } = start();
    last().open(); last().drop(1006);
    vi.advanceTimersByTime(250);
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    last().deliver(step2Frame());
    await flush();
    last().drop(1013);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(3);
    doc.getText("t").insert(0, "offline edit");
    last().open();
    expect(last().url).toMatch(/\?client=4242$/);
    expect(last().kinds().slice(0, 2)).toEqual([[0, 0], [1, -1]]);
  });

  it("keeps backing off across opens until a sync completes", async () => {
    start();
    last().open(); last().drop(1013);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(2);
    // Opened but never synced: the next wait doubles rather than starting over.
    last().open(); last().drop(1013);
    vi.advanceTimersByTime(1_999);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it("asks the probe on 1008 and reconnects when it still says member", async () => {
    const member = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const { statuses } = start({ member });
    last().open(); last().drop(1008);
    await vi.advanceTimersByTimeAsync(300);
    expect(member).toHaveBeenCalledTimes(1);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses).not.toContain("not_member");
  });

  it("stops after a refused handshake only when the probe says no twice", async () => {
    const member = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const { statuses } = start({ member });
    last().drop(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
    expect(member).toHaveBeenCalledTimes(2);
    expect(statuses.at(-1)).toBe("not_member");
    const unsure = vi.fn<() => Promise<boolean>>().mockRejectedValue(new Error("503"));
    start({ member: unsure });
    last().drop(1006);
    await vi.advanceTimersByTimeAsync(300);
    expect(FakeSocket.all.at(-1)!.url).toMatch(/client=4242/);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it("sends nothing after close(), not even the awareness goodbye destroy() would make", () => {
    const { client, awareness, doc } = start();
    last().open();
    const n = last().sent.length;
    client.close();
    last().readyState = 1;
    awareness.destroy();
    doc.getText("t").insert(0, "late");
    expect(last().sent.length).toBe(n);
  });
});

describe("doc list (issue #86)", () => {
  const ev = (seq: number, kind: string, body: unknown, extra: Partial<UiEvent> = {}): UiEvent =>
    ({ seq, ts: seq * 1000, kind, actor: "user:a", run: null, subject: "doc:x", body: JSON.stringify(body), cost_micros: null, ...extra });
  it("lists docs with the title that rode beside doc.created, and their last snapshot time", () => {
    const log = [ev(1, "doc.created", { doc: "d1", title_digest: "0" }, { title: "Plan" }), ev(2, "message.posted", { message: "m" }),
      ev(3, "doc.created", { doc: "d2", title_digest: "0" }), ev(4, "doc.snapshotted", { doc: "d1", gen: 1 })];
    expect(docList(log)).toEqual([{ id: "d1", title: "Plan", createdAt: 1000, savedAt: 4000, folder: null }, { id: "d2", title: "Untitled", createdAt: 3000, savedAt: null, folder: null }]);
  });
  it("gives a principal the same tone everywhere", () => {
    expect(toneOf("user:a")).toBe(toneOf("user:a"));
    expect(toneOf("user:a")).toMatch(/^#[0-9A-F]{6}$/);
  });
});

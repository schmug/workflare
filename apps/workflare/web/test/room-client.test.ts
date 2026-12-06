import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATCHUP_RETRY_MS, connectRoom, probeMember, RECHECK_DELAY_MS, type RoomEvent } from "../src/room-client.ts";

/** A controllable stand-in for the browser WebSocket. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  ev(seq: number) { this.onmessage?.({ data: JSON.stringify({ t: "ev", ev: { seq, kind: "message.posted" }, head: { epoch: 0, seq, hash: "h" } }) }); }
  frame(f: unknown) { this.onmessage?.({ data: JSON.stringify(f) }); }
  catchups() { return this.sent.map((x) => JSON.parse(x) as { t: string; after?: number }).filter((f) => f.t === "catchup"); }
  drop(code: number) { this.readyState = 3; this.onclose?.({ code }); }
}
const last = () => FakeSocket.all.at(-1)!;

beforeEach(() => { FakeSocket.all = []; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

function start(extra: { member?: () => Promise<boolean> } = {}) {
  const seen: number[] = [];
  const statuses: string[] = [];
  const room = connectRoom({
    ...extra,
    url: (after) => `wss://wf.example/rooms/friday/ws?after=${after}`,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    onEvent: (e: RoomEvent) => seen.push(e.ev.seq),
    onStatus: (s) => statuses.push(s),
    random: () => 0.5,
  });
  return { room, seen, statuses };
}

describe("room client", () => {
  it("resumes from the last seq it saw after a drop, and ignores replayed events", () => {
    const { seen } = start();
    expect(last().url).toMatch(/after=0$/);
    last().open(); last().ev(1); last().ev(2);
    last().drop(1006);
    vi.advanceTimersByTime(30_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(last().url).toMatch(/after=2$/);
    last().open(); last().ev(2); last().ev(3);
    expect(seen).toEqual([1, 2, 3]);
  });

  it("backs off longer after 1013 than after other drops, doubling to a 30 s cap", () => {
    start();
    last().open(); last().drop(1006);
    vi.advanceTimersByTime(249);
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const before = FakeSocket.all.length;
      last().drop(1013);
      let waited = 0;
      while (FakeSocket.all.length === before) { vi.advanceTimersByTime(100); waited += 100; }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it("resets the backoff once a connection opens", () => {
    start();
    last().drop(1013); vi.advanceTimersByTime(1000);
    last().drop(1013); vi.advanceTimersByTime(2000);
    last().open();
    last().drop(1013);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.all).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(4);
  });

  it("queues commands until the socket is open, and stops reconnecting after close()", () => {
    const { room, statuses } = start();
    room.send({ t: "cmd", command_id: "c1", cmd: { kind: "message.post", subject: "room:friday", body: { text: "hi" } } });
    expect(last().sent).toEqual([]);
    last().open();
    expect(last().sent.map((s) => JSON.parse(s).command_id)).toEqual(["c1"]);
    room.close();
    last().drop(1000);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(statuses).toEqual(["connecting", "live", "closed"]);
  });

  it("stops for good in a not-member state when the room closes the socket with 1008", () => {
    const { statuses } = start();
    last().open();
    last().drop(1008);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(statuses).toEqual(["connecting", "live", "not_member"]);
  });

  it("asks whether the viewer is a member when a handshake is refused, and stops only once a delayed recheck agrees", async () => {
    const answers = [true, false, false];
    const { statuses } = start({ member: async () => answers.shift()! });
    last().drop(1006); // refused before open; still a member, so back off as usual
    await vi.advanceTimersByTimeAsync(250);
    expect(FakeSocket.all).toHaveLength(2);
    last().drop(1006);
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS + 60_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses).toEqual(["connecting", "backoff", "connecting", "not_member"]);
    expect(answers).toEqual([]);
  });

  it("recovers from a not_member refusal caused by index lag, once the delayed recheck sees the room again", async () => {
    const answers = [false, true];
    const { statuses } = start({ member: async () => answers.shift()! });
    last().drop(1006); // refused before open; the index hasn't caught up to a just-completed join yet
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
    await vi.advanceTimersByTimeAsync(250); // the recheck agreed, so it backs off and reconnects like any other drop
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses).not.toContain("not_member");
    expect(answers).toEqual([]);
  });

  it("reopens once on retry() after the index lagged past the recheck, and goes live if the handshake is now admitted (issue #24)", async () => {
    const answers = [false, false];
    const { room, statuses } = start({ member: async () => answers.shift()! });
    last().drop(1006); // refused; the index still lags a just-completed join after RECHECK_DELAY_MS
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS + 60_000);
    expect(FakeSocket.all).toHaveLength(1);
    room.retry();
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    expect(statuses).toEqual(["connecting", "not_member", "connecting", "live"]);
    room.retry(); // a no-op unless the client is in not_member
    room.close();
    room.retry();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("stops again after one more handshake when a real non-member retries (issue #24)", async () => {
    const { room, statuses } = start({ member: async () => false });
    last().drop(1006);
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS + 60_000);
    room.retry();
    last().drop(1006);
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS + 60_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses).toEqual(["connecting", "not_member", "connecting", "not_member"]);
  });
});

describe("catch-up paging (issue #30)", () => {
  it("asks for the next page on {t:\"more\"} and holds live events until the pages reach `until`, so no seq is skipped", () => {
    const { seen } = start();
    last().open();
    [1, 2, 3].forEach((q) => last().ev(q));
    last().frame({ t: "more", after: 3, until: 6 });
    expect(last().catchups()).toEqual([{ t: "catchup", after: 3 }]);
    last().ev(7); // live, past `until`: held until 4..6 arrive
    expect(seen).toEqual([1, 2, 3]);
    [4, 5].forEach((q) => last().ev(q));
    last().frame({ t: "more", after: 5, until: 6 });
    expect(last().catchups()).toEqual([{ t: "catchup", after: 3 }, { t: "catchup", after: 5 }]);
    last().ev(6);
    last().ev(8);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("repeats a catch-up request the room refused with catchup_rate_limited after CATCHUP_RETRY_MS", () => {
    start();
    last().open();
    last().ev(1);
    last().frame({ t: "more", after: 1, until: 9 });
    last().frame({ t: "err", code: "catchup_rate_limited" });
    vi.advanceTimersByTime(CATCHUP_RETRY_MS - 1);
    expect(last().catchups()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(last().catchups()).toEqual([{ t: "catchup", after: 1 }, { t: "catchup", after: 1 }]);
  });

  it("resumes from the last paged seq, not a held live one, when the socket drops mid catch-up", () => {
    start();
    last().open();
    [1, 2].forEach((q) => last().ev(q));
    last().frame({ t: "more", after: 2, until: 5 });
    last().ev(6);
    last().drop(1006);
    vi.advanceTimersByTime(30_000);
    expect(last().url).toMatch(/after=2$/);
  });
});

describe("probeMember (issue #24)", () => {
  /** A fetch that answers every request with `status` and records what it was asked. */
  const answering = (status: number) => {
    const asked: Request[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(new Request(new URL(String(input), "https://wf.example"), init));
      return new Response(null, { status });
    }) as typeof fetch;
    return { f, asked };
  };

  it("asks the socket route itself without Upgrade, so a member of a room past the list cap still reconnects", async () => {
    const { f, asked } = answering(426); // the Worker admitted the viewer and RoomDO wants a WebSocket
    const { statuses } = start({ member: () => probeMember("/rooms/friday/ws", f) });
    last().drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses).not.toContain("not_member");
    expect(asked.map((r) => [r.method, new URL(r.url).pathname, r.headers.get("Upgrade")])).toEqual([["GET", "/rooms/friday/ws", null]]);
  });

  it("answers true only on 426, throws on an answer that can't say (401, 429, 5xx), and is false otherwise", async () => {
    const probe = (s: number) => probeMember("/rooms/friday/ws", answering(s).f).then((v) => v, () => "threw");
    expect(await probe(426)).toBe(true);
    // 403 is the gate's refusal. 400, 404 and the SPA's 200 mean the ?room= value isn't a room route at all, which
    // must stop the client too, not keep it reconnecting.
    expect(await Promise.all([403, 400, 404, 200].map(probe))).toEqual([false, false, false, false]);
    expect(await Promise.all([401, 429, 500, 503].map(probe))).toEqual(["threw", "threw", "threw", "threw"]);
  });
});

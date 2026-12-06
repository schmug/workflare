import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { echoLatency, percentile } from "../src/latency.ts";
import { connectRoom, type RoomEvent } from "../src/room-client.ts";

/** A controllable stand-in for the browser WebSocket, as in room-client.test.ts. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  send() {}
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  frame(f: unknown) { this.onmessage?.({ data: JSON.stringify(f) }); }
  echo(seq: number, command_id: string, kind = "message.posted") { this.frame({ t: "ev", ev: { seq, kind, command_id }, head: { epoch: 0, seq, hash: "h" } }); }
  drop(code: number) { this.readyState = 3; this.onclose?.({ code }); }
}
const last = () => FakeSocket.all.at(-1)!;

beforeEach(() => { FakeSocket.all = []; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

/** connectRoom wired to an echoLatency the way live.ts wires them, on a clock the test sets. */
function start() {
  let t = 0;
  const lat = echoLatency(() => t);
  const room = connectRoom({
    url: (after) => `wss://wf.example/rooms/friday/ws?after=${after}`,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    onStatus: lat.status,
    onFrame: lat.frame,
    onEvent: (e: RoomEvent) => lat.event(e),
    random: () => 0.5,
  });
  const send = (command_id: string) => { lat.sent(command_id); room.send({ t: "cmd", command_id }); };
  return { lat, send, at: (ms: number) => { t = ms; } };
}

describe("percentile", () => {
  it("takes the nearest rank, and is null with no samples", () => {
    expect(percentile([30, 10, 20], 0.5)).toBe(20);
    expect(percentile([30, 10, 20], 0.95)).toBe(30);
    expect(percentile([], 0.5)).toBeNull();
  });
});

describe("echo latency (issue #59)", () => {
  it("times three sends to their echoes and reports p50 and p95", () => {
    const { lat, send, at } = start();
    last().open();
    at(1000); send("a"); at(1040); last().echo(1, "a");
    at(2000); send("b"); at(2090); last().echo(2, "b");
    at(3000); send("c"); at(3015); last().echo(3, "c");
    expect(lat.stats()).toEqual({ p50: 40, p95: 90, n: 3 });
    expect(lat.pending).toBe(0);
  });

  it("keeps only the last 50 samples", () => {
    const { lat, send, at } = start();
    last().open();
    for (let i = 1; i <= 60; i++) { at(i * 1000); send(`c${i}`); at(i * 1000 + i); last().echo(i, `c${i}`); }
    expect(lat.stats()).toEqual({ p50: 35, p95: 58, n: 50 });
  });

  it("drops the stamp of a rejected command, by err or by a rejected ack, and samples nothing", () => {
    const { lat, send, at } = start();
    last().open();
    at(0); send("x"); send("y");
    at(50);
    last().frame({ t: "err", code: "rate_limited", command_id: "x" });
    // The room broadcasts command.rejected, which carries the command_id too, before it acks.
    last().echo(7, "y", "command.rejected");
    last().frame({ t: "ack", command_id: "y", outcome: "rejected", reason: "not_member", seqs: [7] });
    expect(lat.stats()).toEqual({ p50: null, p95: null, n: 0 });
    expect(lat.pending).toBe(0);
  });

  it("samples nothing from an echo that arrives in catch-up after a reconnect", () => {
    const { lat, send, at } = start();
    last().open();
    at(0); send("z");
    last().drop(1006);
    vi.advanceTimersByTime(30_000);
    last().open();
    at(40_000); last().echo(1, "z");
    last().frame({ t: "ack", command_id: "z", outcome: "applied", seqs: [1] });
    expect(lat.stats()).toEqual({ p50: null, p95: null, n: 0 });
    expect(lat.pending).toBe(0);
  });

  it("does not stamp a send made while the socket is not live", () => {
    const { lat, send } = start();
    send("q");
    expect(lat.pending).toBe(0);
  });
});

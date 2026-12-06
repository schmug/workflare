// Echo latency for the viewer's own messages (issue #59): the time from sending a message.post to receiving its
// message.posted on the same socket. RoomDO broadcasts one event to every socket in one step, so the echo stands in
// for delivery to other members; two browsers' clocks can't be compared. Samples stay in memory and go nowhere.
// - A stamp is taken only while the socket is live, and every status change drops all stamps. A page of catch-up
//   holds only events sealed before the socket opened, so an echo matched to a stamp is always a live broadcast.
//   Replayed events (seq at or below the resume point) never reach onEvent at all.
// - err, and any ack, drop the stamp. The room broadcasts before it acks, so an applied command's echo is already in.
//   A rejected command's command.rejected event also carries its command_id; only message.posted counts.

/** Nearest-rank percentile of `xs` at `q` in (0, 1]; null when there are none. */
export function percentile(xs: readonly number[], q: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.ceil(q * sorted.length) - 1]!;
}

export interface LatencyStats { p50: number | null; p95: number | null; n: number }

export function echoLatency(now: () => number = () => performance.now(), keep = 50, onSample?: () => void) {
  const stamps = new Map<string, number>();
  const samples: number[] = [];
  let live = false;
  return {
    /** Call when a message.post is handed to the socket. */
    sent(command_id: string) { if (live) stamps.set(command_id, now()); },
    status(s: string) { live = s === "live"; stamps.clear(); },
    frame(frame: unknown) {
      const f = frame as { t?: string; command_id?: string };
      if ((f.t === "ack" || f.t === "err") && f.command_id !== undefined) stamps.delete(f.command_id);
    },
    event(e: { ev: { kind: string; command_id?: unknown } }) {
      const id = e.ev.command_id;
      if (e.ev.kind !== "message.posted" || typeof id !== "string") return;
      const t0 = stamps.get(id);
      if (t0 === undefined) return;
      stamps.delete(id);
      samples.push(now() - t0);
      if (samples.length > keep) samples.shift();
      onSample?.();
    },
    stats(): LatencyStats {
      return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), n: samples.length };
    },
    get pending() { return stamps.size; },
  };
}

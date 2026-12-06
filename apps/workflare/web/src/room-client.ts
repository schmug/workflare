// Browser client for a room WebSocket (M1 invariant: clients handle 1013 with backoff and resume from seq).
// - Every connect asks for ?after=<last seq seen>, and events at or below it are dropped, so a reconnect
//   replays exactly what was missed.
// - Backoff doubles per consecutive failure up to 30 s, starting at 250 ms, or 1 s after close code 1013
//   (the room asked us to back off). ±20% jitter. A successful open resets it.
// - Commands sent while disconnected are queued and flushed on open, in order.
// - Catch-up is paged (issue #30). On {t:"more",until} the client asks for the next page from the last seq it
//   has, and holds live events past `until` until the pages reach it, so the resume point never skips a page.
//   A request the room refuses with catchup_rate_limited is repeated after CATCHUP_RETRY_MS.
// - "not_member" is terminal: the room closed the socket with 1008, or a handshake was refused before open and
//   member() answered false twice, RECHECK_DELAY_MS apart. The Worker answers a non-member's handshake with 403,
//   which a browser sees only as a close before open, so the client asks instead of retrying forever. A member()
//   that throws counts as a member. The second, delayed check covers the gate index lagging a just-completed join
//   or removal: if it now agrees the viewer belongs, the client backs off and reconnects instead of stopping
//   (issue #21). Lag past the recheck (up to the room's alarm retry window) ends in not_member; retry() reopens once
//   from there, and a refusal runs the same checks again, so a real non-member stops after one more handshake (#24).

export interface RoomEvent {
  ev: { seq: number; kind: string; [k: string]: unknown };
  head?: { epoch: number; seq: number; hash: string };
  attach?: { text?: string; title?: string; name?: string; payload?: Record<string, unknown> };
}

export type RoomStatus = "connecting" | "live" | "backoff" | "closed" | "not_member";

export interface RoomClientOptions {
  url: (after: number) => string;
  onEvent: (e: RoomEvent) => void;
  onStatus?: (s: RoomStatus) => void;
  onFrame?: (frame: unknown) => void;
  /** Whether the viewer is still a member; asked after a handshake is refused before open. */
  member?: () => Promise<boolean>;
  WebSocket?: typeof WebSocket;
  random?: () => number;
}

const CAP_MS = 30_000;
/** How long to wait before rechecking membership once, after a handshake is refused and member() first says no. */
export const RECHECK_DELAY_MS = 2_000;
/** How long to wait before repeating a refused catch-up request: the room's RATE_WINDOW_MS, so the window has slid. */
export const CATCHUP_RETRY_MS = 10_000;

/** member() for the socket at `path`: a plain GET on the socket route. The Worker answers a non-member 403, the same
 *  as their handshake, and RoomDO answers a member 426, so this asks the gate itself rather than the room list, which
 *  stops at MAX_LISTED_ROOMS (issue #24). Only 426 is true. 401, 429 and 5xx can't say, so they throw, which
 *  connectRoom counts as a member. Anything else is false: 403, or a 400/404/200 for a path that isn't a room route. */
export async function probeMember(path: string, f: typeof fetch = fetch): Promise<boolean> {
  const res = await f(path, { cache: "no-store" });
  if (res.status === 426) return true;
  if (res.status === 401 || res.status === 429 || res.status >= 500) throw new Error(`membership probe: HTTP ${res.status}`);
  return false;
}

export function connectRoom(opts: RoomClientOptions) {
  const WS = opts.WebSocket ?? globalThis.WebSocket;
  const random = opts.random ?? Math.random;
  let lastSeq = 0;
  let failures = 0;
  let closed = false;
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const queue: string[] = [];
  let status: RoomStatus | null = null;
  const setStatus = (s: RoomStatus) => { if (s !== status) { status = s; opts.onStatus?.(s); } };

  const stop = () => { closed = true; setStatus("not_member"); };
  const open = () => {
    setStatus("connecting");
    const sock = new WS(opts.url(lastSeq));
    ws = sock;
    let opened = false;
    // Set while paging: the `until` of the last {t:"more"}, and live events past it, held until the pages reach it.
    let pagingUntil: number | null = null;
    const held: RoomEvent[] = [];
    const requestPage = () => {
      if (ws === sock && !closed && sock.readyState === 1) sock.send(JSON.stringify({ t: "catchup", after: lastSeq }));
    };
    const deliver = (e: RoomEvent) => {
      if (e.ev.seq <= lastSeq) return;
      lastSeq = e.ev.seq;
      opts.onEvent(e);
    };
    sock.onopen = () => {
      opened = true;
      failures = 0;
      setStatus("live");
      while (queue.length && sock.readyState === 1) sock.send(queue.shift()!);
    };
    sock.onmessage = (m: MessageEvent | { data: string }) => {
      let frame: unknown;
      try { frame = JSON.parse(String(m.data)); } catch { return; }
      opts.onFrame?.(frame);
      const f = frame as { t?: string; code?: string; until?: number } & RoomEvent;
      if (f.t === "more" && typeof f.until === "number") {
        pagingUntil = f.until;
        return requestPage();
      }
      if (f.t === "err" && f.code === "catchup_rate_limited" && pagingUntil !== null) {
        setTimeout(requestPage, CATCHUP_RETRY_MS);
        return;
      }
      if (f.t !== "ev" || typeof f.ev?.seq !== "number") return;
      if (pagingUntil !== null && f.ev.seq > pagingUntil) {
        held.push(f);
        return;
      }
      deliver(f);
      if (pagingUntil !== null && lastSeq >= pagingUntil) {
        pagingUntil = null;
        for (const e of held.splice(0)) deliver(e);
      }
    };
    sock.onclose = async (e: CloseEvent | { code: number }) => {
      if (ws !== sock || closed) return;
      if (e.code === 1008) return stop();
      if (!opened && opts.member) {
        const check = () => opts.member!().catch(() => true);
        let member = await check();
        if (ws !== sock || closed) return;
        if (!member) {
          await new Promise<void>((resolve) => { timer = setTimeout(resolve, RECHECK_DELAY_MS); });
          if (ws !== sock || closed) return;
          member = await check();
          if (ws !== sock || closed) return;
          if (!member) return stop();
        }
      }
      const base = e.code === 1013 ? 1_000 : 250;
      const delay = Math.min(CAP_MS, base * 2 ** failures);
      failures++;
      setStatus("backoff");
      timer = setTimeout(open, Math.round(delay * (1 + (random() * 2 - 1) * 0.2)));
    };
  };
  open();

  return {
    send(frame: unknown) {
      const s = JSON.stringify(frame);
      if (ws && ws.readyState === 1) ws.send(s); else queue.push(s);
    },
    /** From not_member only: reopens once, with a fresh backoff. Anywhere else it does nothing. */
    retry() {
      if (status !== "not_member") return;
      closed = false;
      failures = 0;
      open();
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      try { ws?.close(1000, "client closed"); } catch { /* already closed */ }
      setStatus("closed");
    },
    get lastSeq() { return lastSeq; },
  };
}

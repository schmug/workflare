// An in-Worker agent's socket to a room (issue #35), shared by FixtureDO and AgentDO. The caller opens it by RoomDO stub
// with x-wf-agent (a claim) and signs the room's challenge with the agent's key; this file never names a principal.
import type { EventRow } from "@workflare/events";
import { signInPayload } from "@workflare/principals";

export const FRAME_TIMEOUT_MS = 10_000;

export type Frame =
  | { t: "challenge"; nonce: string } | { t: "signed_in"; until?: number } | { t: "more"; after: number; until: number }
  | { t: "ev"; ev: EventRow; attach?: { text?: string } }
  | { t: "ack"; command_id: string; outcome: "applied" | "rejected"; reason?: string; seqs: number[] }
  | { t: "err"; code: string; command_id?: string };

export const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** One agent's signed-in socket to the room. `runs` maps the seq of each event seen since the last send to its run. */
export class AgentSocket {
  closed = false;
  readonly runs = new Map<number, string | null>();
  private readonly listeners = new Set<(f: Frame | null) => void>();

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string" || e.data === "pong") return;
      const f = JSON.parse(e.data) as Frame;
      if (f.t === "ev") this.runs.set(f.ev.seq, f.ev.run);
      for (const l of [...this.listeners]) l(f);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const l of [...this.listeners]) l(null);
    });
  }

  /** Calls `l` with every frame from now until the socket closes. Returns a function that stops it. */
  watch(l: (f: Frame) => void): () => void {
    const w = (f: Frame | null) => { if (f !== null) l(f); };
    this.listeners.add(w);
    return () => { this.listeners.delete(w); };
  }

  /** The first frame `match` maps to a value; fails on close or after FRAME_TIMEOUT_MS. Call before sending the frame it answers. */
  next<T>(match: (f: Frame) => { v: T } | undefined): Promise<T> {
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.listeners.delete(l); };
      const timer = setTimeout(() => { done(); reject(new Error("agent socket timed out")); }, FRAME_TIMEOUT_MS);
      const l = (f: Frame | null) => {
        if (f === null) { done(); reject(new Error("agent socket closed")); return; }
        const m = match(f);
        if (m) { done(); resolve(m.v); }
      };
      if (this.closed) { done(); reject(new Error("agent socket closed")); return; }
      this.listeners.add(l);
    });
  }

  /** Answers the room's challenge as `principal` with `key`. Resolves to the room's head seq at sign-in (0 if the room
   *  didn't say); the catch-up page the room sends next covers the events up to it. */
  async signIn(room: string, principal: string, key_id: string, key: CryptoKey): Promise<number> {
    const nonce = await this.next((f) => f.t === "challenge" ? { v: f.nonce } : undefined);
    const signin = { room_id: room, principal, key_id, nonce, ts: Date.now() };
    const sig = b64url(await crypto.subtle.sign("Ed25519", key, signInPayload(signin)));
    const signedIn = this.next((f) => f.t === "signed_in" ? { v: f.until ?? 0 } : undefined);
    this.ws.send(JSON.stringify({ t: "signin", signin, sig }));
    return signedIn;
  }

  close(reason: string): void {
    try { this.ws.close(1000, reason); } catch { /* already closed */ }
    this.closed = true;
  }
}

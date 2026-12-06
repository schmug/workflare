// Browser client for a live doc's socket (issue #86): y-protocols sync and awareness over the DocDO, with the room
// client's reconnect rules (room-client.ts).
// - Frames are binary: binaryType is "arraybuffer" before anything arrives, and frames are handled in arrival order
//   through one promise chain, so a Blob (should one ever come) can't reorder them (Spike 5 finding 8).
// - The same Y.Doc and Yjs clientID survive reconnects; ?client=<clientID> names it, as the DocDO requires. Each open
//   sends sync step 1 and our awareness; the server's step 1 is answered with everything it lacks, so edits made while
//   disconnected go up then, and the server's step 2 brings down everything we missed.
// - Awareness goes out only when our state changes ("change"), at most once per AWARENESS_MIN_INTERVAL_MS (the latest
//   state is sent when the interval ends), never on y-protocols' 15 s renewal, and the remote
//   timeout is off: the server clears a peer's state when its socket closes (Spike 5 finding 2). No goodbye is sent on
//   close (finding 3). On a drop, other peers' states are dropped locally; the server resends them on reconnect.
// - Backoff doubles per consecutive failure up to 30 s, starting at 250 ms, or 1 s after 1013; ±20% jitter. Only a
//   completed sync (the server's step 2 applied) resets it, so a socket the server closes right after open still
//   backs off.
// - 1009 (too large) and 1003 (a frame the server refused) are terminal as "rejected": the local doc holds an edit
//   the server will never keep, and a reconnect would only resend it. The caller makes the editor read-only and offers
//   to start over from a fresh Y.Doc. The client refuses a local edit the same way before sending it when the doc
//   would pass maxDocBytes (an estimate: the state's size at the last sync plus every update since, measured exactly
//   when the estimate passes the cap) or the frame the server's frame cap; fits() lets the editor block such an edit
//   before it is applied at all.
// - A close before open, or a 1008, asks member() (a plain GET on the doc path: 426 means member), twice
//   RECHECK_DELAY_MS apart, as the room client does, and stops as not_member only if both say no; one that throws
//   counts as a member, so a 503 while membership settles retries, and so does a removal that aborted after its doc
//   revoke.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { MAX_DOC_BYTES } from "@workflare/events";
import * as Y from "yjs";
import { RECHECK_DELAY_MS } from "./room-client.ts";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const CAP_MS = 30_000;
/** The origin of changes that came from the server, so they are never sent back. */
export const REMOTE = "remote";

export type DocStatus = "connecting" | "live" | "backoff" | "closed" | "not_member" | "rejected";
/** Whether the editor may take edits in `s`. Not once edits would be lost: after a refused edit ("rejected", for
 *  good), after confirmed membership loss ("not_member", until a retry reconnects), or once closed. */
export const editable = (s: DocStatus): boolean => s !== "rejected" && s !== "not_member" && s !== "closed";
/** The DocDO's frame cap (its MAX_FRAME_BYTES). */
const MAX_FRAME_BYTES = MAX_DOC_BYTES + 65_536;
/** The shortest gap between our awareness frames: 240 a minute, under the DocDO's DOC_AWARENESS_RATE of 360. */
export const AWARENESS_MIN_INTERVAL_MS = 250;

export interface DocClientOptions {
  /** The socket URL for this Yjs clientID. */
  url: (client: number) => string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  onStatus?: (s: DocStatus) => void;
  /** Called each time the server's step 2 has been applied: the doc holds everything the server had. */
  onSynced?: () => void;
  member?: () => Promise<boolean>;
  WebSocket?: typeof WebSocket;
  random?: () => number;
  /** The server's doc cap; tests lower it. */
  maxDocBytes?: number;
}

export function connectDoc(opts: DocClientOptions) {
  const WS = opts.WebSocket ?? globalThis.WebSocket;
  const random = opts.random ?? Math.random;
  const { doc, awareness } = opts;
  const cap = opts.maxDocBytes ?? MAX_DOC_BYTES;
  // Upper bound on the doc's encoded size (see the header).
  let size = Y.encodeStateAsUpdate(doc).byteLength;
  const measure = () => { size = Y.encodeStateAsUpdate(doc).byteLength; return size; };
  // Peers' states are cleared by the server on close, never by a timeout (Spike 5 finding 2).
  clearInterval((awareness as unknown as { _checkInterval: ReturnType<typeof setInterval> })._checkInterval);
  let ws: WebSocket | null = null;
  let closed = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let status: DocStatus | null = null;
  const setStatus = (s: DocStatus) => { if (s !== status) { status = s; opts.onStatus?.(s); } };
  const frame = (type: number, write: (e: encoding.Encoder) => void) => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, type);
    write(e);
    return encoding.toUint8Array(e);
  };
  const send = (b: Uint8Array) => { if (ws && ws.readyState === 1) ws.send(b as Uint8Array<ArrayBuffer>); };
  let lastAwareness = -Infinity;
  let awarenessTimer: ReturnType<typeof setTimeout> | null = null;
  const sendAwareness = () => {
    lastAwareness = Date.now();
    send(frame(MSG_AWARENESS, (e) => encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]))));
  };
  /** At most one awareness frame per AWARENESS_MIN_INTERVAL_MS (the DocDO drops states past its rate); the latest
   *  state goes out when the interval ends, so the last cursor position is never lost. */
  const sendAwarenessThrottled = () => {
    const wait = lastAwareness + AWARENESS_MIN_INTERVAL_MS - Date.now();
    if (wait <= 0) return sendAwareness();
    awarenessTimer ??= setTimeout(() => { awarenessTimer = null; if (!closed) sendAwareness(); }, wait);
  };
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    size += update.byteLength;
    if (origin === REMOTE || closed) return;
    const f = frame(MSG_SYNC, (e) => syncProtocol.writeUpdate(e, update));
    if (f.byteLength > MAX_FRAME_BYTES || (size > cap && measure() > cap)) return reject();
    send(f);
  };
  const onChange = (_: unknown, origin: unknown) => { if (origin !== REMOTE) sendAwarenessThrottled(); };
  doc.on("update", onUpdate);
  awareness.on("change", onChange);
  const dropPeers = () => {
    const others = [...awareness.getStates().keys()].filter((c) => c !== doc.clientID);
    if (others.length > 0) awarenessProtocol.removeAwarenessStates(awareness, others, REMOTE);
  };
  const stop = (s: DocStatus) => { closed = true; if (timer) clearTimeout(timer); dropPeers(); setStatus(s); };
  /** The doc holds an edit the server won't keep: stop for good, and close the socket so nothing more goes up. */
  const reject = () => {
    stop("rejected");
    try { ws?.close(1000, "edit rejected"); } catch { /* already closed */ }
  };

  const open = () => {
    setStatus("connecting");
    const sock = new WS(opts.url(doc.clientID));
    sock.binaryType = "arraybuffer";
    ws = sock;
    let opened = false;
    let chain = Promise.resolve();
    const handle = (buf: Uint8Array) => {
      const dec = decoding.createDecoder(buf);
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MSG_SYNC);
        const kind = syncProtocol.readSyncMessage(dec, reply, doc, REMOTE);
        if (encoding.length(reply) > 1 && ws === sock) send(encoding.toUint8Array(reply));
        if (kind === syncProtocol.messageYjsSyncStep2) { failures = 0; measure(); opts.onSynced?.(); }
      } else if (type === MSG_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), REMOTE);
      }
    };
    sock.onopen = () => {
      opened = true;
      setStatus("live");
      send(frame(MSG_SYNC, (e) => syncProtocol.writeSyncStep1(e, doc)));
      sendAwareness();
    };
    sock.onmessage = (m: MessageEvent) => {
      const data = m.data as ArrayBuffer | Blob | string;
      chain = chain.then(async () => {
        if (ws !== sock || typeof data === "string") return;
        handle(new Uint8Array(data instanceof ArrayBuffer ? data : await data.arrayBuffer()));
      }).catch(() => { /* one bad frame must not stop the frames after it */ });
    };
    sock.onclose = async (e: CloseEvent | { code: number }) => {
      if (ws !== sock || closed) return;
      dropPeers();
      if (e.code === 1009 || e.code === 1003) return stop("rejected");
      if (e.code === 1008 && !opts.member) return stop("not_member");
      if ((!opened || e.code === 1008) && opts.member) {
        const check = () => opts.member!().catch(() => true);
        let member = await check();
        if (ws !== sock || closed) return;
        if (!member) {
          await new Promise<void>((resolve) => { timer = setTimeout(resolve, RECHECK_DELAY_MS); });
          if (ws !== sock || closed) return;
          member = await check();
          if (ws !== sock || closed) return;
          if (!member) return stop("not_member");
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
    /** Whether `bytes` more would keep the doc under the server's cap. */
    fits(bytes: number): boolean {
      return size + bytes <= cap || measure() + bytes <= cap;
    },
    /** From not_member only: reopens once, with a fresh backoff. A rejected doc is rebuilt by the caller instead. */
    retry() {
      if (status !== "not_member") return;
      closed = false;
      failures = 0;
      open();
    },
    /** Stops for good. Unsubscribes before the caller destroys the awareness, so no goodbye frame goes out. */
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (awarenessTimer) clearTimeout(awarenessTimer);
      doc.off("update", onUpdate);
      awareness.off("change", onChange);
      try { ws?.close(1000, "client closed"); } catch { /* already closed */ }
      setStatus("closed");
    },
  };
}

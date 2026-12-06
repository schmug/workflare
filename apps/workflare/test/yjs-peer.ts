// Test Yjs peer for DocDO (issue #86), ported from Spike 5 (spikes/spike-5-yjs/src/client.ts): generic over the Yjs and
// y-protocols builds, so the same code drives Yjs 13 and the Yjs 14 rc. Sends awareness only on "change", turns off the
// remote-state timeout, and sends no goodbye on close (Spike 5 findings 2 and 3). The browser client is web/src/doc-client.ts.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

type SyncModule = {
  writeSyncStep1(enc: encoding.Encoder, doc: any): void;
  writeUpdate(enc: encoding.Encoder, update: Uint8Array): void;
  readSyncMessage(dec: decoding.Decoder, enc: encoding.Encoder, doc: any, origin: unknown): number;
  messageYjsSyncStep2: number;
};
type AwarenessModule = {
  Awareness: new (doc: any) => any;
  encodeAwarenessUpdate(a: any, clients: number[]): Uint8Array;
  applyAwarenessUpdate(a: any, update: Uint8Array, origin: unknown): void;
};

export type Peer = {
  doc: any;
  awareness: any;
  /** Resolves when the server's step 2 (its answer to our state vector) has been applied. */
  synced: Promise<void>;
  /** "ArrayBuffer" or "Blob": what this end's message events carried. */
  frameTypes: Set<string>;
  received: () => number;
  /** Every binary frame received, in order, and every local update this peer sent. */
  frames: Uint8Array[];
  sent: Uint8Array[];
  close(): void;
};

export function connect(
  ws: WebSocket,
  opts: { Y: { Doc: new () => any }; sync: SyncModule; awareness: AwarenessModule; doc?: any; client?: number; name: string },
): Peer {
  const { sync, awareness: A } = opts;
  const doc = opts.doc ?? new opts.Y.Doc();
  if (opts.client !== undefined) doc.clientID = opts.client;
  const awareness = new A.Awareness(doc);
  clearInterval(awareness._checkInterval);
  awareness.setLocalState({ name: opts.name });

  const frameTypes = new Set<string>();
  let received = 0;
  const frames: Uint8Array[] = [], sent: Uint8Array[] = [];
  let resolve!: () => void;
  const synced = new Promise<void>((r) => { resolve = r; });
  const send = (b: Uint8Array) => { if (ws.readyState === WebSocket.OPEN) ws.send(b); };
  const frame = (type: number, write: (e: encoding.Encoder) => void) => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, type);
    write(e);
    return encoding.toUint8Array(e);
  };

  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== "remote") { sent.push(update); send(frame(MSG_SYNC, (e) => sync.writeUpdate(e, update))); }
  };
  doc.on("update", onUpdate);
  const onChange = (_: unknown, origin: unknown) => {
    if (origin !== "remote") send(frame(MSG_AWARENESS, (e) => encoding.writeVarUint8Array(e, A.encodeAwarenessUpdate(awareness, [doc.clientID]))));
  };
  awareness.on("change", onChange);

  const handle = (buf: Uint8Array) => {
    received++;
    frames.push(buf);
    const dec = decoding.createDecoder(buf);
    const type = decoding.readVarUint(dec);
    if (type === MSG_SYNC) {
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, MSG_SYNC);
      const kind = sync.readSyncMessage(dec, reply, doc, "remote");
      if (encoding.length(reply) > 1) send(encoding.toUint8Array(reply));
      if (kind === sync.messageYjsSyncStep2) resolve();
    } else if (type === MSG_AWARENESS) {
      A.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), "remote");
    }
  };
  // A Blob must be read asynchronously; the chain keeps frames in order regardless.
  let chain = Promise.resolve();
  ws.addEventListener("message", (ev: MessageEvent) => {
    const d = ev.data as ArrayBuffer | Blob | string;
    frameTypes.add(typeof d === "string" ? "string" : d instanceof ArrayBuffer ? "ArrayBuffer" : "Blob");
    chain = chain.then(async () => {
      if (typeof d === "string") return;
      handle(new Uint8Array(d instanceof ArrayBuffer ? d : await d.arrayBuffer()));
    }).catch(() => { /* one bad frame must not stop the frames after it */ });
  });

  send(frame(MSG_SYNC, (e) => sync.writeSyncStep1(e, doc)));
  send(frame(MSG_AWARENESS, (e) => encoding.writeVarUint8Array(e, A.encodeAwarenessUpdate(awareness, [doc.clientID]))));

  return {
    doc, awareness, synced, frameTypes, received: () => received, frames, sent,
    close() {
      // No goodbye frame: the server clears our state on close, and only if no newer socket of ours is open.
      doc.off("update", onUpdate);
      awareness.off("change", onChange);
      awareness.destroy();
      try { ws.close(1000, "bye"); } catch { /* closed */ }
    },
  };
}


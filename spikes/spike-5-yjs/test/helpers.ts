import { env } from "cloudflare:test";
import * as awareness from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { connect, type Peer } from "../src/client";

export const stub = (doc: string) => env.DOC.getByName(doc);

/** A browser-like peer: the test Worker's end of the socket, accepted without touching binaryType. */
export async function open(doc: string, room: string, principal: string, client: number, mods?: Parameters<typeof connect>[1]): Promise<Peer & { ws: WebSocket }> {
  const res = await stub(doc).fetch(`http://doc/?client=${client}`, {
    headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": principal },
  });
  if (!res.webSocket) throw new Error(`open ${doc} as ${principal}: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  ws.accept();
  const peer = connect(ws, mods ?? { Y, sync, awareness, client, name: principal });
  return Object.assign(peer, { ws });
}

export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** State vector as a sorted [client, clock] list, comparable across Yjs builds. */
export const sv = (bytes: Uint8Array | number[]) => [...Y.decodeStateVector(new Uint8Array(bytes))].sort((a, b) => a[0] - b[0]);

export const states = (p: Peer) => [...(p.awareness.getStates() as Map<number, unknown>).keys()].sort((a, b) => a - b);

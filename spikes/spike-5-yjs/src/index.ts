import { DurableObject } from "cloudflare:workers";
import * as awareness from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { connect, type Peer } from "./client";

export { DocDO } from "./doc";

declare global {
  interface Env {
    DOC: DurableObjectNamespace<import("./doc").DocDO>;
    AGENT: DurableObjectNamespace<AgentPeer>;
  }
}

/** Stand-in for wf-app's AgentDO: an in-Worker Yjs client on an outbound (non-hibernating) socket to a DocDO. */
export class AgentPeer extends DurableObject<Env> {
  private peer: Peer | null = null;

  async join(doc: string, room: string, principal: string, client: number): Promise<void> {
    await this.leave();
    const res = await this.env.DOC.getByName(doc).fetch(`http://doc/?client=${client}`, {
      headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": principal },
    });
    if (!res.webSocket) throw new Error(`join failed: ${res.status}`);
    const ws = res.webSocket;
    // Compat date 2026-09-20: without this, binary frames on this (non-hibernation) end arrive as Blob.
    ws.binaryType = "arraybuffer";
    ws.accept();
    this.peer = connect(ws, { Y, sync, awareness, client, name: principal });
    await this.peer.synced;
  }

  async type(at: number, text: string): Promise<void> {
    this.peer!.doc.getText("t").insert(at, text);
  }

  async state(): Promise<{ stateVector: number[]; text: string; frameTypes: string[] }> {
    const p = this.peer!;
    return { stateVector: [...Y.encodeStateVector(p.doc)], text: p.doc.getText("t").toString(), frameTypes: [...p.frameTypes] };
  }

  async leave(): Promise<void> {
    this.peer?.close();
    this.peer = null;
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("spike-5-yjs: tests only", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

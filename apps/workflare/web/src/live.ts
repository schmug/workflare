// Live data source: one room over the Access-gated WebSocket, resumed from the last seq on every reconnect.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Roster } from "@workflare/views";
import { stepUp } from "./api.ts";
import { echoLatency, type LatencyStats } from "./latency.ts";
import { messageRefusal } from "./message.ts";
import { connectRoom, probeMember, type RoomEvent, type RoomStatus } from "./room-client.ts";
import type { RoomView, UiEvent } from "./types.ts";

/** ?debug=1 shows the echo latency readout (issue #59). */
const DEBUG = new URLSearchParams(location.search).get("debug") === "1";

const shortName = (principal: string) => principal.replace(/^(user|agent|system):/, "").slice(0, 12);

/** Until member.joined carries display names, the roster is whoever appears in the log. */
function rosterFrom(log: UiEvent[]): Roster {
  const people = new Map<string, string>();
  const agents = new Map<string, string>();
  for (const e of log) {
    if (e.actor.startsWith("user:")) people.set(e.actor, shortName(e.actor));
    // command.rejected rows carry no sponsor, so a refused command must not erase the one its runs carry (issue #50).
    if (e.actor.startsWith("agent:") && (typeof e.sponsor === "string" || !agents.has(e.actor))) agents.set(e.actor, e.sponsor ?? "");
  }
  return {
    people: [...people].map(([id, name]) => ({ id, name })),
    agents: [...agents].map(([id, sponsor]) => ({ id, name: shortName(id), sponsor })),
  };
}

export function useLiveRoom(room: string): RoomView {
  const [log, setLog] = useState<UiEvent[]>([]);
  const [status, setStatus] = useState<RoomStatus>("connecting");
  const client = useRef<ReturnType<typeof connectRoom> | null>(null);
  const pending = useRef(new Map<string, (outcome: string) => void>());
  /** doc.created and folder.created command_id -> the doc or folder id, so createDoc and createFolder can name it. */
  const created = useRef(new Map<string, string>());
  const [latency, setLatency] = useState<LatencyStats | null>(null);
  // Samples re-render the shell only under ?debug=1.
  const echo = useMemo(() => echoLatency(undefined, undefined, DEBUG ? () => setLatency(echo.stats()) : undefined), []);
  useEffect(() => {
    const ws = location.origin.replace(/^http/, "ws");
    const c = connectRoom({
      url: (after) => `${ws}/rooms/${encodeURIComponent(room)}/ws?after=${after}`,
      onStatus: (s) => { echo.status(s); setStatus(s); },
      // A refused handshake is a 403 or a network failure, which the browser can't tell apart; the probe can.
      member: () => probeMember(`/rooms/${encodeURIComponent(room)}/ws`),
      onFrame: (frame) => {
        echo.frame(frame);
        const f = frame as { t?: string; command_id?: string; outcome?: string; reason?: string; code?: string };
        const done = f.command_id === undefined ? undefined : pending.current.get(f.command_id);
        if (!done || (f.t !== "ack" && f.t !== "err")) return;
        pending.current.delete(f.command_id!);
        done(f.t === "ack" && f.outcome === "applied" ? "added" : f.reason ?? f.code ?? "rejected");
      },
      onEvent: (e: RoomEvent) => {
        echo.event(e);
        const ev = e.ev as unknown as UiEvent;
        if ((ev.kind === "doc.created" || ev.kind === "folder.created") && typeof ev.command_id === "string") {
          try {
            const b = JSON.parse(ev.body) as { doc?: string; folder?: string };
            const id = ev.kind === "doc.created" ? b.doc : b.folder;
            if (typeof id === "string") created.current.set(ev.command_id, id);
          } catch { /* not ours to read */ }
        }
        const a = e.attach;
        setLog((prev) => [...prev, { ...ev, ...(a?.text !== undefined ? { text: a.text } : {}), ...(a?.title !== undefined ? { title: a.title } : {}),
          ...(a?.name !== undefined ? { name: a.name } : {}), ...(a?.payload !== undefined ? { payload: a.payload } : {}) }]);
      },
    });
    client.current = c;
    return () => c.close();
  }, [room]);
  const roster = useMemo(() => rosterFrom(log), [log]);
  // command_ids are random: a predictable one could be taken first by another member (#14's H1).
  // Resolves with "added" once the room applies the command, or with the reason it was refused. A message.post the
  // room would refuse as too long is refused here instead, since a frame_too_large err carries no command_id (#28).
  const command = (kind: string, body: Record<string, unknown>, subject = `room:${room}`, id?: string) => new Promise<string>((resolve) => {
    const command_id = id ?? crypto.randomUUID().replace(/-/g, "");
    const frame = { t: "cmd", command_id, cmd: { kind, subject, body } };
    const refusal = kind === "message.post" ? messageRefusal(String(body["text"]), JSON.stringify(frame)) : null;
    if (refusal) return resolve(refusal);
    pending.current.set(command_id, resolve);
    if (kind === "message.post") echo.sent(command_id);
    client.current?.send(frame);
  });
  return {
    org: "Workflare", room, viewer: "", roster, log, now: Date.now(), status,
    send: (text, doc) => command("message.post", doc !== undefined ? { text, doc } : { text }),
    addMember: (member) => command("member.add", { member }),
    stop: (run) => command("run.stop", { reason: "stopped_by_member" }, `run:${run}`),
    // The client never sends a tier or an actor: the room reads both itself (issue #85). Approving anything but tier 0
    // carries the sponsor's passkey assertion, and for tier 2 the typed phrase (issue #84).
    resolve: async (d, outcome, phrase) => {
      if (d.grantRev === null) return "no_grant_rev";
      const body = { decision: d.id, outcome, payload_digest: d.payloadDigest, grant_rev: d.grantRev };
      if (outcome === "denied" || d.tier === 0) return command("decision.resolve", body, `decision:${d.id}`);
      let assertion: unknown;
      try { assertion = await stepUp(room, d.id); } catch (e) { return e instanceof Error ? e.message : "passkey_failed"; }
      return command("decision.resolve", { ...body, step_up: { assertion, ...(phrase !== undefined ? { phrase } : {}) } }, `decision:${d.id}`);
    },
    // The room broadcasts doc.created before it acks, so the new doc is in the log by the time this resolves.
    createDoc: async (title, folder) => {
      const id = crypto.randomUUID().replace(/-/g, "");
      const outcome = await command("doc.create", { title, ...(folder ? { folder } : {}) }, `room:${room}`, id);
      const doc = created.current.get(id);
      return outcome === "added" && doc !== undefined ? { outcome, doc } : { outcome };
    },
    // Folders (issue #86): the name rides beside folder.created and folder.renamed, never in their bodies.
    createFolder: async (name) => {
      const id = crypto.randomUUID().replace(/-/g, "");
      const outcome = await command("folder.create", { name }, `room:${room}`, id);
      const folder = created.current.get(id);
      return outcome === "added" && folder !== undefined ? { outcome, folder } : { outcome };
    },
    renameFolder: (folder, name) => command("folder.rename", { folder, name }, `folder:${folder}`),
    moveDoc: (doc, folder) => command("doc.move", { doc, folder }, `doc:${doc}`),
    retry: () => client.current?.retry(),
    ...(DEBUG ? { latency: latency ?? echo.stats() } : {}),
  };
}

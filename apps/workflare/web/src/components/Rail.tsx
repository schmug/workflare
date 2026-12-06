import { useState } from "react";
import type { AgentState } from "@workflare/views";
import type { ListedRoom, PasskeyState } from "../api.ts";
import { Passkeys, type PasskeyActions } from "./Passkeys.tsx";

const LABEL: Record<AgentState, string> = { needs: "waiting on you", drift: "running without output", running: "running", idle: "idle" };

/** The live shell's room list, create form, add-member form and the viewer's own id. Absent in the demo. */
export interface RailWorkspace {
  viewer: string | null;
  rooms: ListedRoom[];
  current: string | null;
  onCreate: (name: string | null) => Promise<void>;
  onAdd?: (member: string) => Promise<string>;
  /** The viewer's passkeys and recovery code (issues #84, #110): their state (null while loading), what can be done
   *  with them, and a reload after each action. */
  passkeys?: { state: PasskeyState | null; actions: PasskeyActions; reload: () => void };
}

export function Rail(props: {
  org: string;
  room: string;
  workspace?: RailWorkspace;
  people: { id: string; name: string }[];
  agents: { id: string; name: string; state: AgentState }[];
  selected: string | null;
  onSelect: (agentId: string) => void;
  /** Whether a pending decision in this room waits on the viewer, its sponsor (issue #85). */
  waiting: boolean;
}) {
  const waiting = props.waiting;
  return (
    <nav className="rail" aria-label="Workspace">
      <div className="rail-org">{props.org}</div>
      <h2 className="rail-heading">{props.workspace ? "Rooms" : "Projects"}</h2>
      {props.workspace ? <RoomList ws={props.workspace} waiting={waiting} /> : (
        <ul className="rail-list">
          <li className="rail-project is-current">
            <span>{props.room}</span>
            {waiting && <span className="dot dot-needs" aria-label="something is waiting on you" />}
          </li>
        </ul>
      )}
      <h2 className="rail-heading">People</h2>
      <ul className="rail-list">
        {props.people.map((p) => (
          <li key={p.id} className="rail-person"><span className="dot dot-person" aria-hidden="true" />{p.name}</li>
        ))}
        {props.workspace?.onAdd && <li><AddMember onAdd={props.workspace.onAdd} /></li>}
      </ul>
      <h2 className="rail-heading">Agents · {props.agents.length}</h2>
      <ul className="rail-list">
        {props.agents.map((a) => (
          <li key={a.id}>
            <button
              type="button"
              className={`rail-agent state-${a.state}${props.selected === a.id ? " is-selected" : ""}`}
              onClick={() => props.onSelect(a.id)}
              aria-pressed={props.selected === a.id}
            >
              <span className={`dot dot-${a.state}`} aria-hidden="true" />
              <span className="rail-agent-name">{a.name}</span>
              <span className="visually-hidden">, {LABEL[a.state]}</span>
            </button>
          </li>
        ))}
      </ul>
      {props.workspace?.passkeys && <Passkeys {...props.workspace.passkeys} />}
    </nav>
  );
}

function RoomList({ ws, waiting }: { ws: RailWorkspace; waiting: boolean }) {
  const [name, setName] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <ul className="rail-list">
        {ws.rooms.length === 0 && <li className="rail-note">No rooms yet.</li>}
        {ws.rooms.map((r) => (
          <li key={r.room}>
            <a className={`rail-project${r.room === ws.current ? " is-current" : ""}`} href={`?room=${encodeURIComponent(r.room)}`}
              aria-current={r.room === ws.current ? "page" : undefined}>
              <span>{r.name ?? r.room.slice(0, 8)}</span>
              {waiting && r.room === ws.current && <span className="dot dot-needs" aria-label="something is waiting on you" />}
            </a>
          </li>
        ))}
        <li>
          <form className="rail-form" onSubmit={(ev) => {
            ev.preventDefault();
            setBusy(true); setNote(null);
            ws.onCreate(name.trim() || null).catch((e: Error) => { setNote(e.message); setBusy(false); });
          }}>
            <label className="visually-hidden" htmlFor="new-room">New room name</label>
            <input id="new-room" value={name} onChange={(ev) => setName(ev.target.value)} placeholder="New room name" maxLength={100} />
            <button type="submit" className="btn" disabled={busy}>Create room</button>
            {note && <p className="rail-note" role="alert">Couldn't create: {note}</p>}
          </form>
        </li>
      </ul>
      <h2 className="rail-heading">Your id</h2>
      <p className="rail-id"><code>{ws.viewer ?? "…"}</code></p>
    </>
  );
}

function AddMember({ onAdd }: { onAdd: (member: string) => Promise<string> }) {
  const [member, setMember] = useState("");
  const [note, setNote] = useState<string | null>(null);
  return (
    <form className="rail-form" onSubmit={(ev) => {
      ev.preventDefault();
      const id = member.trim();
      if (!id) return;
      setNote("Adding…");
      void onAdd(id).then((outcome) => { setNote(outcome === "added" ? "Added." : `Not added: ${outcome}`); if (outcome === "added") setMember(""); });
    }}>
      <label className="visually-hidden" htmlFor="add-member">Person's id</label>
      <input id="add-member" value={member} onChange={(ev) => setMember(ev.target.value)} placeholder="user:… id to add" />
      <button type="submit" className="btn">Add person</button>
      {note && <p className="rail-note" role="status">{note}</p>}
    </form>
  );
}

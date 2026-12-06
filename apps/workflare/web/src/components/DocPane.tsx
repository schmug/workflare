// The doc renderer in the work pane (issue #86): a ProseMirror editor bound to the doc's Y.Doc by y-prosemirror, with
// remote carets and selections from awareness, synced through the DocDO by doc-client.ts. Every room member edits
// directly; agents propose (issue #87): each pending doc.edit decision on this doc shows as tracked changes, the agent's
// replacement after the struck-through text, and is listed above the doc with Accept and Reject for its sponsor
// (proposals.ts). The header is the design's constant band: name, type, who's in here.
// It shows inside the work pane's Docs tab, under a breadcrumb back to the browser ("All docs", then its folder).
import { useEffect, useMemo, useRef, useState } from "react";
import type { Decision } from "@workflare/views";
import { baseKeymap } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import "prosemirror-view/style/prosemirror.css";
import { redo, undo, yCursorPlugin, ySyncPlugin, yUndoPlugin } from "y-prosemirror";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { connectDoc, editable, type DocStatus } from "../doc-client.ts";
import { Crumbs } from "./DocBrowser.tsx";
import { docSchema, sizeGuard } from "../doc-schema.ts";
import { toneOf } from "../docs.ts";
import { probeMember } from "../room-client.ts";
import { loadProposal, standing, trackedChanges, trackedKey, verify, type Proposal, type Standing, type Tracked } from "../proposals.ts";
import { refusalText, type Resolve } from "./Decision.tsx";

const STATUS: Record<DocStatus, string> = {
  connecting: "Connecting…", live: "live", backoff: "Reconnecting…", closed: "closed",
  not_member: "You're not a member of this room.", rejected: "Not saved.",
};
/** Shown, with the reload action, once the server refused an edit: the local doc holds something it will never keep. */
const REJECTED = "That change was too large to save. Copy anything you need, then reload the doc.";
/** Shown when the editor blocked an edit before applying it; nothing was lost. */
const BLOCKED = "That change is too large for this doc, so it wasn't made.";

type Peer = { client: number; principal: string | null; name: string; color: string };
type PeerUser = { principal?: unknown; name?: unknown; color?: unknown };

const FALLBACK_TONE = "#46566B";
/** Peers' colors reach style attributes, so only #rrggbb gets through (the DocDO rewrites states the same way). */
const safeColor = (c: unknown): string => (typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c : FALLBACK_TONE);

export function DocPane(props: {
  room: string; doc: string; title: string; viewer: string; name: (id: string) => string;
  /** The folder the doc is in, or null at the top level; `onBrowse` opens the browser there (null: "All docs"). */
  folder: { id: string; name: string } | null; onBrowse: (folder: string | null) => void;
  /** Pending doc.edit decisions on this doc (issue #87), and the sponsor's resolve. */
  proposals?: Decision[]; onResolve?: Resolve;
}) {
  const mount = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<DocStatus>("connecting");
  const [peers, setPeers] = useState<Peer[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  // Bumped by "Reload the doc": the effect then starts over with a fresh Y.Doc from the server.
  const [generation, setGeneration] = useState(0);
  const viewRef = useRef<EditorView | null>(null);
  const ydocRef = useRef<Y.Doc | null>(null);
  const awarenessRef = useRef<Awareness | null>(null);
  const [synced, setSynced] = useState(false);
  // Bumped on every doc or awareness change while proposals are shown, so their standing is recomputed.
  const [tick, setTick] = useState(0);
  const proposals = props.proposals ?? [];
  const watching = useRef(false);
  watching.current = proposals.length > 0;
  const [loaded, setLoaded] = useState<Map<string, Proposal | "failed">>(new Map());
  const [verified, setVerified] = useState<Map<string, boolean | null>>(new Map());
  // Proposals seen stale here: stale is final on the server, so an undo that restores the text can't make one live.
  // A reload clears it and takes the server's state again.
  const staleSeen = useRef(new Set<string>());
  const tracked = useRef<Tracked[]>([]);
  const retry = useRef<(() => void) | null>(null);
  // Read when a caret is drawn, so a roster that loads after the doc opens still names peers.
  const nameOf = useRef(props.name);
  nameOf.current = props.name;
  // A peer's label comes from the principal the DocDO stamped on its state, never from the name it claims.
  const label = (u: PeerUser) => (typeof u.principal === "string" ? nameOf.current(u.principal) : typeof u.name === "string" ? u.name : "someone");
  useEffect(() => {
    setPeers([]);
    setNotice(null);
    setStatus("connecting");
    setSynced(false);
    setLoaded(new Map());
    staleSeen.current = new Set();
    setVerified(new Map());
    const ydoc = new Y.Doc();
    const awareness = new Awareness(ydoc);
    ydocRef.current = ydoc;
    awarenessRef.current = awareness;
    const bump = () => { if (watching.current) setTick((t) => t + 1); };
    ydoc.on("update", bump);
    const me = props.viewer || "user:you";
    awareness.setLocalStateField("user", { name: props.name(me), color: toneOf(me), principal: me });
    const path = `/rooms/${encodeURIComponent(props.room)}/docs/${encodeURIComponent(props.doc)}/ws`;
    const ws = location.origin.replace(/^http/, "ws");
    const client = connectDoc({
      doc: ydoc, awareness,
      url: (c) => `${ws}${path}?client=${c}`,
      member: () => probeMember(path),
      onSynced: () => setSynced(true),
      onStatus: (s) => {
        setStatus(s);
        // Read-only while edits would be lost: for good once rejected (the server won't keep what this doc holds), and
        // after membership loss until "Try again" reconnects.
        const can = editable(s);
        viewRef.current?.setProps({ editable: () => can });
      },
    });
    retry.current = client.retry;
    const list = () => setPeers([...awareness.getStates()].filter(([c]) => c !== ydoc.clientID).flatMap(([client, s]) => {
      const user = (s as { user?: PeerUser }).user;
      return user ? [{ client, principal: typeof user.principal === "string" ? user.principal : null, name: label(user), color: safeColor(user.color) }] : [];
    }));
    const cursorBuilder = (user: PeerUser) => {
      const caret = document.createElement("span");
      caret.className = "ProseMirror-yjs-cursor";
      caret.style.borderColor = safeColor(user.color);
      const tag = document.createElement("div");
      tag.style.backgroundColor = safeColor(user.color);
      tag.textContent = label(user);
      caret.append("\u2060", tag, "\u2060");
      return caret;
    };
    const selectionBuilder = (user: PeerUser) => ({ class: "ProseMirror-yjs-selection", style: `background-color: ${safeColor(user.color)}70` });
    awareness.on("change", list);
    awareness.on("change", bump);
    const view = new EditorView(mount.current!, {
      state: EditorState.create({
        schema: docSchema,
        plugins: [
          ySyncPlugin(ydoc.getXmlFragment("prosemirror")),
          yCursorPlugin(awareness, { cursorBuilder, selectionBuilder }),
          yUndoPlugin(),
          keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
          keymap(baseKeymap),
          sizeGuard((bytes) => client.fits(bytes), () => setNotice(BLOCKED)),
          trackedChanges(() => tracked.current),
        ],
      }),
      editable: () => true,
      attributes: { "aria-label": `${props.title}, document`, role: "textbox", "aria-multiline": "true", class: "doc-body" },
    });
    viewRef.current = view;
    return () => {
      awareness.off("change", list);
      awareness.off("change", bump);
      ydoc.off("update", bump);
      ydocRef.current = null;
      awarenessRef.current = null;
      viewRef.current = null;
      view.destroy();
      // Unsubscribe first, so destroying the awareness sends no goodbye (Spike 5 finding 3).
      client.close();
      awareness.destroy();
      ydoc.destroy();
    };
    // props.name and props.title only label things; a change of room, doc or viewer is what reconnects.
  }, [props.room, props.doc, props.viewer, generation]);

  // Each proposal's bytes, once per decision, after the doc has synced; verified once against the doc as loaded.
  const wanted = proposals.map((d) => `${d.id}:${String(d.payload?.["update"])}`).join(",");
  useEffect(() => {
    if (!synced) return;
    for (const d of proposals) {
      if (loaded.has(d.id)) continue;
      const digest = String(d.payload?.["update"]);
      void loadProposal(props.room, props.doc, digest).then(
        (p) => setLoaded((m) => new Map(m).set(d.id, p)),
        () => setLoaded((m) => new Map(m).set(d.id, "failed")));
    }
  }, [wanted, synced]);
  useEffect(() => {
    const ydoc = ydocRef.current;
    if (!synced || !ydoc) return;
    for (const d of proposals) {
      const p = loaded.get(d.id);
      if (p && p !== "failed" && !verified.has(d.id)) setVerified((m) => new Map(m).set(d.id, verify(ydoc, p)));
    }
  }, [loaded, synced, wanted]);

  const standings = useMemo(() => {
    const ydoc = ydocRef.current, awareness = awarenessRef.current;
    const peerStates = awareness ? [...awareness.getStates()].filter(([c]) => c !== ydoc?.clientID).map(([, st]) => {
      const p = (st as { user?: PeerUser }).user?.principal;
      return { principal: typeof p === "string" ? p : null, state: st as unknown };
    }) : [];
    return new Map(proposals.map((d): [string, Standing] => {
      const p = loaded.get(d.id);
      if (p === undefined || ydoc === null) return [d.id, { state: "loading" }];
      if (p === "failed") return [d.id, { state: "failed" }];
      if (staleSeen.current.has(d.id) || p.state !== "staged") return [d.id, { state: "stale" }];
      const v = verified.get(d.id);
      if (v === undefined) return [d.id, { state: "loading" }];
      if (v === null) { staleSeen.current.add(d.id); return [d.id, { state: "stale" }]; }
      if (!v) return [d.id, { state: "unverified" }];
      const st = standing(ydoc, p, peerStates, props.viewer);
      if (st.state === "stale") staleSeen.current.add(d.id);
      return [d.id, st];
    }));
  }, [tick, loaded, verified, wanted, props.viewer, synced]);

  // Redraw the tracked changes when what they show changes.
  const drawn = proposals.flatMap((d) => {
    const st = standings.get(d.id), p = loaded.get(d.id);
    return st?.state === "live" && p && p !== "failed" ? [{ id: d.id, start: st.start, end: st.end, insert: p.meta.insert, by: d.agentName }] : [];
  });
  const drawnKey = JSON.stringify(drawn);
  useEffect(() => {
    tracked.current = drawn;
    const view = viewRef.current;
    if (view) view.dispatch(view.state.tr.setMeta(trackedKey, true));
  }, [drawnKey]);
  return (
    <section className="doc-pane" aria-label={`Doc: ${props.title}`}>
      <header className="pane-head doc-head">
        <Crumbs folder={props.folder} onFolder={props.onBrowse} doc={props.doc} />
        <h2>{props.title}</h2>
        <span className="doc-type">web doc</span>
        <span className="pane-meta" role="status">{STATUS[status]}{status === "not_member" && <> <button type="button" className="link" onClick={() => retry.current?.()}>Try again</button></>}</span>
        <ul className="doc-peers" aria-label="Also in this doc">
          {peers.map((p) => (
            <li key={p.client}><span className="doc-peer-dot" style={{ background: p.color }} aria-hidden="true" />{p.principal !== null ? props.name(p.principal) : p.name}</li>
          ))}
        </ul>
      </header>
      {status === "rejected"
        ? <p className="doc-notice" role="alert">{REJECTED} <button type="button" className="link" onClick={() => setGeneration((g) => g + 1)}>Reload the doc</button></p>
        : notice && <p className="doc-notice" role="alert">{notice} <button type="button" className="link" onClick={() => setNotice(null)}>Dismiss</button></p>}
      {proposals.length > 0 && (
        <ul className="proposals" aria-label="Suggested edits">
          {proposals.map((d) => {
            const p = loaded.get(d.id);
            return <ProposalItem key={d.id} decision={d} proposal={p === undefined || p === "failed" ? null : p} standing={standings.get(d.id) ?? { state: "loading" }}
              viewer={props.viewer} name={props.name} {...(props.onResolve ? { onResolve: props.onResolve } : {})} />;
          })}
        </ul>
      )}
      <div className="doc-scroll"><div ref={mount} /></div>
    </section>
  );
}

/** Why Accept is off for a proposal in `st`, or null when the sponsor may accept it. */
export function acceptBlocked(st: Standing, name: (id: string) => string): string | null {
  switch (st.state) {
    case "loading": return "Loading the suggestion…";
    case "failed": return "This suggestion couldn't be loaded. Reload the doc to try again.";
    case "unverified": return "This suggestion doesn't match what was asked, so it can't be accepted. Reject it.";
    case "stale": return "This part of the doc changed after the suggestion was made, so it's being rejected.";
    case "live": return st.heldBy.length > 0 ? `${st.heldBy.map(name).join(" and ")} ${st.heldBy.length > 1 ? "are" : "is"} editing this part. Accept unlocks when they move.` : null;
  }
}

/** One suggested edit: what it changes, and Accept and Reject for its sponsor (Reject denies the decision). */
function ProposalItem(props: { decision: Decision; proposal: Proposal | null; standing: Standing; viewer: string; name: (id: string) => string; onResolve?: Resolve }) {
  const d = props.decision, m = props.proposal?.meta;
  const [busy, setBusy] = useState<"approved" | "denied" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const blockedWhy = acceptBlocked(props.standing, props.name);
  const sponsor = d.sponsor === props.viewer && props.onResolve !== undefined;
  // Tier 2 needs the typed phrase, which only the decision pane asks for.
  const here = d.tier !== 2;
  const act = (outcome: "approved" | "denied") => {
    if (!props.onResolve || busy) return;
    setBusy(outcome);
    setNote(null);
    void props.onResolve(d, outcome).then((r) => {
      setBusy(null);
      if (r !== "added") setNote(`Not ${outcome === "approved" ? "accepted" : "rejected"}: ${refusalText(r)}`);
    });
  };
  return (
    <li className={`proposal${props.standing.state === "live" ? "" : " is-off"}`} aria-label={`Suggested edit from ${d.agentName}`}>
      <p className="proposal-what">
        <strong>{d.agentName}</strong>{" "}
        {m === undefined ? "suggests an edit." : m.insert.length === 0
          ? <>suggests deleting <del>{m.find}</del>.</>
          : <>suggests replacing <del>{m.find}</del> with <ins>{m.insert}</ins>.</>}
      </p>
      {blockedWhy && props.standing.state !== "loading" && <p className="proposal-why" role="status">{blockedWhy}</p>}
      {sponsor && here ? (
        <div className="proposal-actions">
          <button type="button" className="btn btn-small btn-primary" disabled={blockedWhy !== null || busy !== null} onClick={() => act("approved")}
            {...(blockedWhy ? { title: blockedWhy } : {})}>{busy === "approved" ? "Accepting…" : d.tier === 0 ? "Accept" : "Accept with passkey"}</button>
          <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => act("denied")}>{busy === "denied" ? "Rejecting…" : "Reject"}</button>
          {note && <span className="proposal-note" role="status">{note}</span>}
        </div>
      ) : (
        <p className="proposal-why" role="status">{sponsor ? "Decide this one in the Agents tab, where you type its action." : `Waiting on ${d.sponsorName ?? "its sponsor"} to accept or reject it.`}</p>
      )}
    </li>
  );
}

import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { decisions, lapsedGrants, rail, runDetail, statusLine, stopNotices, timeline } from "@workflare/views";
import { Drawer } from "./components/Drawer.tsx";
import {
  RENEWABLE_AGENT, addPasskey, createRoom, listPasskeys, listRooms, me, newRecoveryCode, recoverPasskeys, removePasskey, renewAgent,
  type ListedRoom, type PasskeyState,
} from "./api.ts";
import { Rail, type RailWorkspace } from "./components/Rail.tsx";
import { docList, folderList, pendingProposals } from "./docs.ts";
import { DocBrowser, type BrowserActions } from "./components/DocBrowser.tsx";
import { RunDetail } from "./components/RunDetail.tsx";
import { WorkPane, type WorkTab } from "./components/WorkPane.tsx";
import { Thread } from "./components/Thread.tsx";
import { useLiveRoom } from "./live.ts";
import type { RoomView } from "./types.ts";

const params = new URLSearchParams(location.search);
// The editor (ProseMirror, y-prosemirror, Yjs) loads with the first doc opened, not with the shell.
const DocPane = lazy(() => import("./components/DocPane.tsx").then((m) => ({ default: m.DocPane })));
const ROOM = params.get("room");
const DEMO = import.meta.env.DEV && params.get("demo") === "friday";

export function App() {
  return DEMO ? <DemoApp /> : <LiveApp />;
}

/** The viewer's id and room list, and a create that opens the new room. */
function useWorkspace(current: string | null): RailWorkspace {
  const [viewer, setViewer] = useState<string | null>(null);
  const [rooms, setRooms] = useState<ListedRoom[]>([]);
  const [passkeys, setPasskeys] = useState<PasskeyState | null>(null);
  const loadPasskeys = () => listPasskeys().then(setPasskeys, () => setPasskeys(null));
  useEffect(() => {
    void me().then(setViewer, () => setViewer("unavailable"));
    void listRooms().then(setRooms, () => setRooms([]));
    void loadPasskeys();
  }, []);
  return {
    viewer, rooms, current,
    passkeys: {
      state: passkeys, reload: () => void loadPasskeys(),
      actions: { add: () => addPasskey(), remove: (id) => removePasskey(id), newCode: () => newRecoveryCode(), recover: (code) => recoverPasskeys(code) },
    },
    onCreate: async (name) => { location.assign(`?room=${encodeURIComponent(await createRoom(name))}`); },
  };
}

function LiveApp() {
  const ws = useWorkspace(ROOM);
  return ROOM === null ? <Lobby ws={ws} /> : <LiveRoom room={ROOM} ws={ws} />;
}

function LiveRoom({ room, ws }: { room: string; ws: RailWorkspace }) {
  const view = useLiveRoom(room);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const title = ws.rooms.find((r) => r.room === room)?.name ?? undefined;
  // The viewer's principal comes from /me; the socket doesn't carry it.
  return <Shell view={{ ...view, now, viewer: ws.viewer ?? "", renewAgent: () => renewAgent(room), ...(title ? { title } : {}) }} ws={{ ...ws, ...(view.addMember && view.status !== "not_member" ? { onAdd: view.addMember } : {}) }} />;
}

function Lobby({ ws }: { ws: RailWorkspace }) {
  return (
    <div className="app">
      <Rail org="Workflare" room="" workspace={ws} people={[]} agents={[]} selected={null} onSelect={() => {}} waiting={false} />
      <section className="thread" aria-label="No room open">
        <header className="pane-head"><h1>No room open</h1></header>
        <p className="empty">Create a room, or open one from your list. To join someone else's room, send them your id.</p>
      </section>
    </div>
  );
}

function DemoApp() {
  const [view, setView] = useState<RoomView | null>(null);
  // ?as=<principal> views the demo as another member, e.g. a decision's sponsor.
  useEffect(() => { void import("./demo.ts").then((m) => { const v = m.demoRoom(); setView({ ...v, viewer: params.get("as") ?? v.viewer }); }); }, []);
  return view ? <Shell view={view} /> : null;
}

const nameOf = (roster: RoomView["roster"], id: string) =>
  roster.people.find((p) => p.id === id)?.name ?? roster.agents.find((a) => a.id === id)?.name ?? id.replace(/^(user|agent):/, "").slice(0, 12);

const ms = (x: number | null) => (x === null ? "–" : Math.round(x));

function Shell({ view, ws }: { view: RoomView; ws?: RailWorkspace }) {
  // The selected agent, and the run "Open it" on a decision card pinned: an agent may have started a newer run since.
  const [selected, setSelected] = useState<string | null>(null);
  const [pinnedRun, setPinnedRun] = useState<string | null>(null);
  // The work pane's tab (issue #86): Docs until an agent, a lane or a decision is picked, which shows it under Agents.
  const [tab, setTab] = useState<WorkTab>("docs");
  const select = (agentId: string) => { setSelected(agentId); setPinnedRun(null); setTab("agents"); };
  const [drawerOpen, setDrawerOpen] = useState(true);
  // The open folder and doc (issue #86), kept in ?folder= and ?doc= so a link opens them. doc goes last in the query.
  const [openFolder, setOpenFolder] = useState<string | null>(params.get("folder"));
  const [openDoc, setOpenDoc] = useState<string | null>(params.get("doc"));
  const locate = (folder: string | null, doc: string | null) => {
    setOpenFolder(folder);
    setOpenDoc(doc);
    const q = new URLSearchParams(location.search);
    q.delete("folder"); q.delete("doc");
    if (folder !== null) q.set("folder", folder);
    if (doc !== null) q.set("doc", doc);
    history.replaceState(null, "", `?${q.toString()}`);
  };
  const docs = useMemo(() => docList(view.log), [view]);
  const folders = useMemo(() => folderList(view.log), [view]);
  const doc = openDoc === null ? null : docs.find((d) => d.id === openDoc) ?? null;
  const docFolder = doc?.folder == null ? null : folders.find((f) => f.id === doc.folder) ?? null;
  const r = useMemo(() => rail(view.log, view.roster, view.now), [view]);
  const status = useMemo(() => statusLine(view.log, view.roster, { viewer: view.viewer, now: view.now, budget: 5 }), [view]);
  const lanes = useMemo(() => timeline(view.log, view.roster, view.now), [view]);
  const people = useMemo(() => view.log.filter((e) => e.kind === "message.posted" && e.actor.startsWith("user:")).map((e) => e.ts), [view]);
  const run = pinnedRun ?? lanes.find((l) => l.id === selected)?.run ?? null;
  const detail = useMemo(() => (run ? runDetail(view.log, view.roster, run, view.now) : null), [view, run]);
  const notices = useMemo(() => stopNotices(view.log, view.roster, view.viewer), [view]);
  const ds = useMemo(() => decisions(view.log, view.roster), [view]);
  const decision = run === null ? null : ds.findLast((d) => d.run === run) ?? null;
  const resolve = view.resolve ? { onResolve: view.resolve } : {};
  // The browser's writes, each resolving with null once applied or the room's reason. Absent in the demo and for a
  // non-member, so the browser shows read-only there.
  const writable = view.status !== "demo" && view.status !== "not_member";
  const applied = (outcome: string) => (outcome === "added" ? null : outcome);
  const actions: BrowserActions = !writable ? {} : {
    ...(view.createDoc ? { onCreateDoc: async (title: string, folder: string | null) => {
      const r = await view.createDoc!(title, folder);
      if (r.outcome === "added" && r.doc !== undefined) locate(folder, r.doc);
      return applied(r.outcome);
    } } : {}),
    ...(view.createFolder ? { onCreateFolder: async (name: string) => applied((await view.createFolder!(name)).outcome) } : {}),
    ...(view.renameFolder ? { onRenameFolder: async (folder: string, name: string) => applied(await view.renameFolder!(folder, name)) } : {}),
    ...(view.moveDoc ? { onMoveDoc: async (d: string, folder: string | null) => applied(await view.moveDoc!(d, folder)) } : {}),
  };
  // Only the real agent can be renewed from here, so only its lapse is offered (issue #93).
  const lapsed = useMemo(() => lapsedGrants(view.log, view.roster, view.viewer, view.now).filter((g) => g.agent === RENEWABLE_AGENT), [view]);
  const docsPanel = doc !== null && view.viewer !== ""
    ? <Suspense fallback={<p className="empty">Opening {doc.title}…</p>}>
        <DocPane room={view.room} doc={doc.id} title={doc.title} viewer={view.viewer} name={(id) => nameOf(view.roster, id)}
          folder={docFolder} onBrowse={(folder) => locate(folder, null)} proposals={pendingProposals(ds, doc.id)} {...resolve} />
      </Suspense>
    : <DocBrowser folders={folders} docs={docs} folder={openFolder} onFolder={(folder) => locate(folder, null)}
        onOpen={(id) => locate(docs.find((d) => d.id === id)?.folder ?? null, id)} {...actions} />;
  return (
    <div className={`app${drawerOpen ? " drawer-open" : ""}`}>
      <Rail org={view.org} room={view.title ?? view.room} {...(ws ? { workspace: ws } : {})} people={r.people} agents={r.agents} selected={selected} onSelect={select}
        waiting={ds.some((d) => d.state === "pending" && d.sponsor === view.viewer)} />
      <Thread room={view.title ?? view.room} log={view.log} roster={view.roster} notices={notices} lapsed={lapsed} live={view.status !== "demo"} {...(view.send ? { onSend: view.send } : {})} openDoc={doc && { id: doc.id, title: doc.title }} {...(view.renewAgent ? { onRenew: view.renewAgent } : {})}
        decisions={ds} viewer={view.viewer} {...resolve} onOpen={(d) => { setSelected(d.agent); setPinnedRun(d.run); setTab("agents"); }}
        onOpenDoc={(id) => { locate(docs.find((x) => x.id === id)?.folder ?? null, id); setTab("docs"); }} />
      <WorkPane tab={tab} onTab={setTab} docs={docsPanel}
        agents={<RunDetail detail={detail} now={view.now} {...(view.stop ? { onStop: view.stop } : {})} decision={decision} viewer={view.viewer} {...resolve}
          docTitle={(id) => docs.find((x) => x.id === id)?.title ?? null}
          onOpenDoc={(id) => { locate(docs.find((x) => x.id === id)?.folder ?? null, id); setTab("docs"); }} />} />
      <Drawer status={status} lanes={lanes} people={people} now={view.now} open={drawerOpen} onToggle={() => setDrawerOpen((o) => !o)} selected={selected} onSelect={select} />
      {view.status === "not_member"
        ? <p className="connection" role="alert">You're not a member of this room. Ask its creator to add your id.{view.retry && <> <button type="button" className="connection-retry" onClick={view.retry}>Try again</button></>}</p>
        : view.status !== "demo" && view.status !== "live" && <p className="connection" role="status">{view.status === "backoff" ? "Reconnecting…" : "Connecting…"}</p>}
      {view.latency && <p className="latency" aria-label="Message echo latency">p50 {ms(view.latency.p50)} ms · p95 {ms(view.latency.p95)} ms · n={view.latency.n}</p>}
    </div>
  );
}

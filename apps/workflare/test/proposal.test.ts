// Agent proposals as tracked changes (issue #87, M2 W6): proposal.ts's build, stale and held rules, then the whole path
// through DocDO and RoomDO: stage, bind on decision.request, apply once on the sponsor's approval, and nothing on deny
// or expiry.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as awareness from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { commandDigest, decisionDigest, signingPayload, type EventRow } from "@workflare/events";
import { signInPayload, type SignIn } from "@workflare/principals";
import type { DocDO, RoomDO } from "../src/index.ts";
import { buildEdit, FRAGMENT, flatPos, overlaps, plain, proposed, selectionOf, spanOf, texts, type ProposalMeta } from "../src/proposal.ts";
import { MAX_STAGED } from "../src/doc.ts";
import { connect, type Peer } from "./yjs-peer.ts";

const ANN = "user:0a0a0a0a-0000-4000-8000-00000000000a";
const BOB = "user:0b0b0b0b-0000-4000-8000-00000000000b";
const CAROL = "user:0c0c0c0c-0000-4000-8000-00000000000c";

const roomStub = (room: string) => env.ROOM.getByName(room) as DurableObjectStub<RoomDO>;
const docStub = (room: string, doc: string) => env.DOC.getByName(`${room}:${doc}`) as DurableObjectStub<DocDO>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A paragraph-per-line doc in y-prosemirror's layout, with the first line's "bold" bold. */
function paragraphs(doc: Y.Doc, lines: string[]): void {
  const root = doc.getXmlFragment(FRAGMENT);
  doc.transact(() => {
    const ps = lines.map(() => new Y.XmlElement("paragraph"));
    root.insert(0, ps);
    ps.forEach((p, i) => {
      const t = new Y.XmlText();
      p.insert(0, [t]);
      t.insert(0, lines[i]!);
    });
  });
  const first = texts(root)[0]!;
  const at = plain(first).indexOf("bold");
  if (at !== -1) first.format(at, 4, { strong: true });
}

const lines = (doc: Y.Doc) => texts(doc.getXmlFragment(FRAGMENT)).map(plain);
/** A y-prosemirror cursor over `t`[from, to), as awareness carries it. */
const cursor = (t: Y.XmlText, from: number, to = from) => ({
  anchor: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, from)),
  head: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, to)),
});

describe("proposal.ts (issue #87)", () => {
  it("builds a replacement on a fork: the doc is untouched, and the update produces exactly the proposed paragraph", () => {
    const doc = new Y.Doc();
    paragraphs(doc, ["A bold plan for Friday.", "Second line."]);
    const before = Y.encodeStateVector(doc);
    const built = buildEdit(doc, { find: "bold plan", replace: "careful plan" });
    if (!built.ok) throw new Error(built.reason);
    expect([...Y.encodeStateVector(doc)]).toEqual([...before]);
    expect(built.meta).toMatchObject({ base: "A bold plan for Friday.", at: 2, find: "bold plan", insert: "careful plan" });
    const after = new Y.Doc();
    Y.applyUpdate(after, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(after, built.update);
    expect(lines(after)).toEqual([proposed(built.meta), "Second line."]);
    expect(lines(after)[0]).toBe("A careful plan for Friday.");
    // The replacement keeps its first character's formatting.
    expect((texts(after.getXmlFragment(FRAGMENT))[0]!.toDelta() as { insert: string; attributes?: object }[])[1]).toEqual({ insert: "careful plan", attributes: { strong: true } });
  });

  it("refuses text it can't find, text found more than once, and an empty or oversized edit", () => {
    const doc = new Y.Doc();
    paragraphs(doc, ["one two", "two three"]);
    expect(buildEdit(doc, { find: "four", replace: "x" })).toEqual({ ok: false, reason: "not_found" });
    expect(buildEdit(doc, { find: "two", replace: "x" })).toEqual({ ok: false, reason: "ambiguous" });
    expect(buildEdit(doc, { find: "", replace: "x" })).toEqual({ ok: false, reason: "bad_edit" });
    expect(buildEdit(doc, { find: "one", replace: "one" })).toEqual({ ok: false, reason: "bad_edit" });
    expect(buildEdit(doc, { find: "one", replace: "x".repeat(4_001) })).toEqual({ ok: false, reason: "bad_edit" });
    // Across paragraphs is not one occurrence: the search never joins them.
    expect(buildEdit(doc, { find: "twotwo", replace: "x" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("goes stale on any edit to its paragraph or the paragraph's deletion, and follows edits elsewhere", () => {
    const doc = new Y.Doc();
    paragraphs(doc, ["Intro.", "Ship the draft on Friday."]);
    const built = buildEdit(doc, { find: "draft", replace: "final draft" });
    if (!built.ok) throw new Error(built.reason);
    const span = spanOf(doc, built.meta)!;
    expect(span).toMatchObject({ from: 9, to: 14 });
    // In ProseMirror positions: <p>Intro.</p> is 0..8, the second paragraph's text starts at 9.
    expect([span.start, span.end]).toEqual([9 + 9, 9 + 14]);
    const [intro, body] = texts(doc.getXmlFragment(FRAGMENT));
    intro!.insert(0, "New ");
    expect(spanOf(doc, built.meta)).toMatchObject({ start: 22, end: 27 });
    body!.insert(body!.length, " Thanks.");
    expect(spanOf(doc, built.meta)).toBeNull();
    const again = buildEdit(doc, { find: "draft", replace: "x" });
    if (!again.ok) throw new Error(again.reason);
    doc.getXmlFragment(FRAGMENT).delete(1, 1);
    expect(spanOf(doc, again.meta)).toBeNull();
  });

  it("changes only paragraph text: a match in a heading or code block is refused", () => {
    const doc = new Y.Doc();
    doc.transact(() => {
      for (const [name, text] of [["heading", "Weekly plan"], ["code_block", "let draft = 1"], ["paragraph", "Body."]] as const) {
        const el = new Y.XmlElement(name);
        doc.getXmlFragment(FRAGMENT).push([el]);
        const t = new Y.XmlText();
        el.insert(0, [t]);
        t.insert(0, text);
      }
    });
    expect(buildEdit(doc, { find: "Weekly", replace: "Daily" })).toEqual({ ok: false, reason: "not_in_paragraph" });
    expect(buildEdit(doc, { find: "draft", replace: "plan" })).toEqual({ ok: false, reason: "not_in_paragraph" });
    expect(buildEdit(doc, { find: "Body", replace: "Text" }).ok).toBe(true);
  });

  it("goes stale on a formatting change to its paragraph that leaves the text as it was", () => {
    const doc = new Y.Doc();
    paragraphs(doc, ["Ship the draft on Friday."]);
    const built = buildEdit(doc, { find: "draft", replace: "plan" });
    if (!built.ok) throw new Error(built.reason);
    const t = texts(doc.getXmlFragment(FRAGMENT))[0]!;
    t.format(0, 4, { em: true });
    expect(plain(t)).toBe(built.meta.base);
    expect(spanOf(doc, built.meta)).toBeNull();
  });

  it("holds the span for a selection or caret touching it, both ends included, and not for one beside it", () => {
    const doc = new Y.Doc();
    paragraphs(doc, ["Ship the draft on Friday."]);
    const built = buildEdit(doc, { find: "draft", replace: "plan" });
    if (!built.ok) throw new Error(built.reason);
    const span = spanOf(doc, built.meta)!;
    const t = texts(doc.getXmlFragment(FRAGMENT))[0]!;
    const held = (from: number, to?: number) => overlaps(selectionOf(doc, { cursor: cursor(t, from, to) })!, span);
    expect([held(0, 9), held(9), held(14), held(11, 12), held(20, 2), held(15), held(0, 8)]).toEqual([true, true, true, true, true, false, false]);
    expect(selectionOf(doc, { cursor: null })).toBeNull();
    expect(selectionOf(doc, { user: {} })).toBeNull();
    expect(selectionOf(doc, { cursor: { anchor: { nonsense: 1 }, head: 3 } })).toBeNull();
    expect(flatPos(doc.getXmlFragment(FRAGMENT), doc.getXmlFragment(FRAGMENT), 1)).toBe(27);
  });
});

type Frame = { t: string; command_id?: string; outcome?: string; reason?: string; code?: string; nonce?: string; ev?: EventRow;
  attach?: { payload?: Record<string, unknown> } };

/** A room socket, by member principal or as a signed-in agent. */
async function socket(room: string, headers: Record<string, string>) {
  const res = await roomStub(room).fetch(`https://wf-app/rooms/${room}/ws?after=0`, { headers: { Upgrade: "websocket", "x-wf-room": room, ...headers } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const inbox: Frame[] = [];
  ws.addEventListener("message", (e) => { if (e.data !== "pong") inbox.push(JSON.parse(e.data as string) as Frame); });
  const answer = async (command_id: string) => {
    await until(() => inbox.some((f) => f.command_id === command_id && (f.t === "ack" || f.t === "err")), `answer to ${command_id}`);
    return inbox.find((f) => f.command_id === command_id && (f.t === "ack" || f.t === "err"))!;
  };
  const send = async (command_id: string, kind: string, subject: string, body: Record<string, unknown>, auth?: Record<string, unknown>) => {
    ws.send(JSON.stringify({ t: "cmd", command_id, cmd: { kind, subject, body }, ...(auth ? { auth } : {}) }));
    return answer(command_id);
  };
  return { ws, inbox, send, events: () => inbox.filter((f) => f.t === "ev").map((f) => f) };
}

/** A room ANN created with BOB and CAROL, a doc in it whose text is `body`, BOB's agent quill with a live grant on a
 *  started run, and open doc peers for each person. */
async function proposalRoom(body: string[]) {
  const room = crypto.randomUUID();
  expect(await roomStub(room).create(room, ANN)).toBe(true);
  const ann = await socket(room, { "x-wf-principal": ANN });
  for (const m of [BOB, CAROL]) expect((await ann.send(crypto.randomUUID(), "member.add", `room:${room}`, { member: m })).outcome).toBe("applied");
  const created = await ann.send("mkdoc", "doc.create", `room:${room}`, { title: "Plan" });
  expect(created.outcome).toBe("applied");
  await until(() => ann.events().some((f) => f.ev!.kind === "doc.created"), "doc.created");
  const doc = (JSON.parse(ann.events().find((f) => f.ev!.kind === "doc.created")!.ev!.body) as { doc: string }).doc;
  const peers = new Map<string, Peer & { ws: WebSocket }>();
  for (const [p, client] of [[ANN, 101], [BOB, 102], [CAROL, 103]] as const) {
    const res = await docStub(room, doc).fetch(`https://wf-app/rooms/${room}/docs/${doc}/ws?client=${client}`, {
      headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-principal": p } });
    const ws = res.webSocket!;
    ws.binaryType = "arraybuffer";
    ws.accept();
    const peer = connect(ws, { Y, sync, awareness, client, name: p });
    await peer.synced;
    peers.set(p, Object.assign(peer, { ws }));
  }
  paragraphs(peers.get(ANN)!.doc as Y.Doc, body);
  await until(async () => (await serverText(room, doc)).join("\n") === body.join("\n"), "the body on the server");

  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const quill = { id: "agent:quill", key_id: "quill-k1", public_key: b64url(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer) };
  expect(await roomStub(room).addAgent(BOB, quill)).toEqual({ ok: true });
  const issued = await roomStub(room).grant(BOB, { principal: quill.id, actions: ["run.start", "decision.request", "run.stop"], expires_at: Date.now() + 600_000 });
  if (!issued.ok) throw new Error(issued.reason);
  const grant = issued.grant;
  const agent = await socket(room, { "x-wf-agent": quill.id });
  await until(() => agent.inbox.some((f) => f.t === "challenge"), "challenge");
  const signin: SignIn = { room_id: room, principal: quill.id, key_id: quill.key_id, nonce: agent.inbox.find((f) => f.t === "challenge")!.nonce!, ts: Date.now() };
  agent.ws.send(JSON.stringify({ t: "signin", signin, sig: b64url(await crypto.subtle.sign("Ed25519", kp.privateKey, signInPayload(signin))) }));
  await until(() => agent.inbox.some((f) => f.t === "signed_in"), "signed_in");
  const signed = async (command_id: string, kind: string, subject: string, b: Record<string, unknown>) => {
    const cmd_digest = await commandDigest({ command_id, kind, subject, body: b });
    const sig = b64url(await crypto.subtle.sign("Ed25519", kp.privateKey, signingPayload({ room_id: room, command_id, cmd_digest, grant_id: grant.id, grant_rev: grant.rev })));
    return agent.send(command_id, kind, subject, b, { grant_id: grant.id, grant_rev: grant.rev, sig });
  };
  /** Starts a run, stages `edit` and asks decision `id` for it; returns the ack, the payload, its digest and the run. */
  const propose = async (id: string, edit: { find: string; replace: string }, override: Partial<{ doc: string; update: string }> = {}) => {
    const start = await signed(`s-${id}`, "run.start", `room:${room}`, { brief_digest: "b".repeat(64), budget_micros: 0 });
    expect(start.outcome).toBe("applied");
    await until(() => agent.events().some((f) => f.ev!.kind === "run.started" && f.ev!.command_id === `s-${id}`), "run.started");
    const run = agent.events().find((f) => f.ev!.kind === "run.started" && f.ev!.command_id === `s-${id}`)!.ev!.run!;
    const staged = await docStub(room, doc).stageProposal(edit);
    if (!staged.ok) throw new Error(staged.reason);
    const payload = { doc, update: staged.digest, ...override };
    const subject = `run:${run}`;
    const ack = await signed(id, "decision.request", subject, { action: "doc.edit", blast_radius: 1, reversible: true, payload,
      payload_digest: await decisionDigest({ room, action: "doc.edit", subject, payload }) });
    return { ack, payload, run, digest: await decisionDigest({ room, action: "doc.edit", subject, payload }) };
  };
  const bob = await socket(room, { "x-wf-principal": BOB });
  const resolve = (command_id: string, decision: string, outcome: string, payload_digest: string) =>
    bob.send(command_id, "decision.resolve", `decision:${decision}`, { decision, outcome, payload_digest, grant_rev: grant.rev });
  return { room, doc, peers, propose, resolve, bob, agent, signed };
}

/** The server's paragraphs, rebuilt from SQLite as the DocDO does after a wake, and its state vector. */
const serverState = (room: string, doc: string) => runInDurableObject(docStub(room, doc), (_i, state) => {
  const d = new Y.Doc();
  const sql = state.storage.sql;
  const chunks = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot ORDER BY i").toArray().map((r) => new Uint8Array(r.data));
  if (chunks.length > 0) Y.applyUpdate(d, Uint8Array.from(chunks.flatMap((c) => [...c])));
  for (const r of sql.exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")) Y.applyUpdate(d, new Uint8Array(r.data));
  return { lines: lines(d), sv: [...Y.encodeStateVector(d)] };
});
const serverText = async (room: string, doc: string) => (await serverState(room, doc)).lines;
const roomEvents = (room: string) => runInDurableObject(roomStub(room), (_i, state) =>
  state.storage.sql.exec<{ kind: string; actor: string; body: string }>("SELECT kind, actor, body FROM events ORDER BY seq").toArray());

describe("doc.edit proposals through DocDO and RoomDO (issue #87)", () => {
  it("binds on request, renders from a member's fetch, and applies on the sponsor's approval with the same payload_digest", async () => {
    const { room, doc, peers, propose, resolve, bob } = await proposalRoom(["Ship the draft on Friday.", "Thanks."]);
    const { ack, payload, digest, run } = await propose("p1", { find: "draft", replace: "final draft" });
    expect(ack).toMatchObject({ outcome: "applied" });
    // The payload rides beside decision.requested, live and on catch-up; the body holds only its digest.
    const requested = bob.inbox.find((f) => f.t === "ev" && f.ev!.kind === "decision.requested")!;
    expect(requested.attach).toEqual({ payload });
    expect(JSON.parse(requested.ev!.body)).toMatchObject({ action: "doc.edit", payload_digest: digest });
    const late = await socket(room, { "x-wf-principal": CAROL });
    await until(() => late.events().some((f) => f.ev!.kind === "decision.requested"), "catch-up");
    expect(late.events().find((f) => f.ev!.kind === "decision.requested")!.attach).toEqual({ payload });
    // A member reads the bytes and what they replace; an unbound digest, or a non-member, gets nothing.
    const fetchProposal = (digest: string, who = BOB) => docStub(room, doc).fetch(`https://wf-app/rooms/${room}/docs/${doc}/proposals/${digest}`, {
      headers: { "x-wf-room": room, "x-wf-principal": who } });
    const got = await (await fetchProposal(payload.update)).json() as ProposalMeta & { update: string; state: string };
    expect(got).toMatchObject({ base: "Ship the draft on Friday.", at: 9, find: "draft", insert: "final draft", state: "staged" });
    const unbound = await docStub(room, doc).stageProposal({ find: "Thanks", replace: "Cheers" });
    expect((await fetchProposal(unbound.ok ? unbound.digest : "")).status).toBe(404);
    expect((await fetchProposal(payload.update, "user:0d0d0d0d-0000-4000-8000-00000000000d")).status).toBe(403);
    // Nothing changed yet.
    expect(await serverText(room, doc)).toEqual(["Ship the draft on Friday.", "Thanks."]);

    expect(await resolve("r1", "p1", "approved", digest)).toMatchObject({ outcome: "applied" });
    expect(await serverText(room, doc)).toEqual(["Ship the final draft on Friday.", "Thanks."]);
    await until(() => [...peers.values()].every((p) => lines(p.doc as Y.Doc)[0] === "Ship the final draft on Friday."), "the edit at every peer");
    const log = await roomEvents(room);
    const asked = log.find((e) => e.kind === "decision.requested")!, resolved = log.find((e) => e.kind === "decision.resolved")!;
    expect(JSON.parse(asked.body).payload_digest).toBe(digest);
    expect(JSON.parse(resolved.body)).toMatchObject({ decision: "p1", outcome: "approved", payload_digest: digest });
    expect(log.map((e) => e.kind).slice(-2)).toEqual(["decision.resolved", "run.resumed"]);
    expect(await runInDurableObject(roomStub(room), (_i, st) => st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", run).one().state)).toBe("running");
    // The agent is the update's editor; no doc text reached the log.
    expect(await runInDurableObject(docStub(room, doc), (_i, st) => st.storage.sql.exec<{ principal: string }>("SELECT principal FROM editors").toArray().map((r) => r.principal))).toContain("agent:quill");
    expect(JSON.stringify(log)).not.toContain("final draft");
    expect((await roomStub(room).verify()).ok).toBe(true);
  });

  it("leaves the doc byte-identical on deny and on expiry", async () => {
    const { room, doc, propose, resolve } = await proposalRoom(["Keep this exactly."]);
    const before = await serverState(room, doc);
    const { digest } = await propose("p1", { find: "exactly", replace: "roughly" });
    expect(await resolve("r1", "p1", "denied", digest)).toMatchObject({ outcome: "applied" });
    expect(await serverState(room, doc)).toEqual(before);

    const second = await proposalRoom(["Keep this exactly."]);
    const before2 = await serverState(second.room, second.doc);
    await second.propose("p1", { find: "exactly", replace: "roughly" });
    await runInDurableObject(roomStub(second.room), (_i, st) => {
      st.storage.sql.exec("UPDATE decisions SET due_at = 0 WHERE id = 'p1'");
      st.storage.sql.exec("UPDATE meta SET v = '0' WHERE k = 'decision_due'");
    });
    expect(await runDurableObjectAlarm(roomStub(second.room))).toBe(true);
    await until(async () => (await roomEvents(second.room)).some((e) => e.kind === "decision.resolved"), "the expiry");
    expect(JSON.parse((await roomEvents(second.room)).find((e) => e.kind === "decision.resolved")!.body).outcome).toBe("expired");
    expect(await serverState(second.room, second.doc)).toEqual(before2);
  });

  it("refuses the approval while another person's selection overlaps the span, and allows it once it moves", async () => {
    const { room, doc, peers, propose, resolve } = await proposalRoom(["Ship the draft on Friday."]);
    const { digest } = await propose("p1", { find: "draft", replace: "plan" });
    const carol = peers.get(CAROL)!, bob = peers.get(BOB)!;
    const select = async (p: Peer, from: number, to: number) => {
      p.awareness.setLocalStateField("cursor", cursor(texts((p.doc as Y.Doc).getXmlFragment(FRAGMENT))[0]!, from, to));
      const want = JSON.stringify(p.awareness.getLocalState().cursor);
      await until(() => runInDurableObject(docStub(room, doc), (_i, st) => st.storage.sql.exec<{ state: string }>(
        "SELECT state FROM awareness WHERE client = ?", (p.doc as Y.Doc).clientID).toArray().some((r) => JSON.stringify(JSON.parse(r.state).cursor) === want)), "stored cursor");
    };
    // The sponsor's own selection doesn't hold it against themselves.
    await select(bob, 9, 14);
    await select(carol, 12, 12);
    expect(await resolve("r1", "p1", "approved", digest)).toMatchObject({ outcome: "rejected", reason: "range_held" });
    expect(await serverText(room, doc)).toEqual(["Ship the draft on Friday."]);
    await select(carol, 18, 24);
    expect(await resolve("r2", "p1", "approved", digest)).toMatchObject({ outcome: "applied" });
    expect(await serverText(room, doc)).toEqual(["Ship the plan on Friday."]);
  });

  it("rejects a proposal on its own once its paragraph changed: decision.resolved(denied) and run.stopped by system:decision", async () => {
    const { room, doc, peers, propose, resolve } = await proposalRoom(["Ship the draft on Friday.", "Other."]);
    const { digest, run } = await propose("p1", { find: "draft", replace: "plan" });
    // An edit elsewhere leaves it fresh.
    texts((peers.get(ANN)!.doc as Y.Doc).getXmlFragment(FRAGMENT))[1]!.insert(0, "An ");
    await until(async () => (await serverText(room, doc))[1] === "An Other.", "the edit elsewhere");
    const state = () => runInDurableObject(docStub(room, doc), (_i, st) => st.storage.sql.exec<{ state: string }>("SELECT state FROM proposals").one().state);
    expect(await state()).toBe("staged");
    // An edit to its paragraph makes it stale at once, and an approval racing the room's rejection is refused.
    texts((peers.get(ANN)!.doc as Y.Doc).getXmlFragment(FRAGMENT))[0]!.insert(0, "Please ");
    await until(async () => (await state()) === "stale", "stale");
    const raced = await resolve("r1", "p1", "approved", digest);
    expect(["proposal_stale", "decision_closed"]).toContain(raced.reason);
    // The DocDO's alarm pokes the room, which rejects it.
    await until(async () => {
      await runDurableObjectAlarm(docStub(room, doc));
      return (await roomEvents(room)).some((e) => e.kind === "decision.resolved");
    }, "the room's rejection");
    const log = await roomEvents(room);
    expect(log.slice(-2).map((e) => [e.kind, e.actor, JSON.parse(e.body)])).toEqual([
      ["decision.resolved", "system:decision", expect.objectContaining({ decision: "p1", outcome: "denied", payload_digest: digest })],
      ["run.stopped", "system:decision", { reason: "proposal_stale" }],
    ]);
    expect(await runInDurableObject(roomStub(room), (_i, st) => st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", run).one().state)).toBe("stopped");
    expect(await serverText(room, doc)).toEqual(["Please Ship the draft on Friday.", "An Other."]);
    expect(await resolve("r2", "p1", "approved", digest)).toMatchObject({ outcome: "rejected", reason: "decision_closed" });
    // A second poke finds nothing pending and appends nothing; the log still verifies.
    await roomStub(room).proposalsStale(doc);
    expect((await roomEvents(room)).filter((e) => e.kind === "decision.resolved" || e.kind === "run.stopped")).toHaveLength(2);
    expect((await roomStub(room).verify()).ok).toBe(true);
  });

  it("applies only the update bound to the decision, once: a mismatch, a rebind or a second apply is refused", async () => {
    const { room, doc, propose, resolve } = await proposalRoom(["Alpha beta gamma."]);
    const one = await propose("p1", { find: "beta", replace: "BETA" });
    // The same update can't back a second decision, and an update nobody staged backs none.
    const again = await propose("p2", { find: "gamma", replace: "GAMMA" }, { update: one.payload.update });
    expect(again.ack).toMatchObject({ outcome: "rejected", reason: "proposal_taken" });
    const ghost = await propose("p3", { find: "Alpha", replace: "ALPHA" }, { update: "e".repeat(64) });
    expect(ghost.ack).toMatchObject({ outcome: "rejected", reason: "no_such_proposal" });
    const elsewhere = await propose("p4", { find: "Alpha", replace: "ALPHA" }, { doc: crypto.randomUUID() });
    expect(elsewhere.ack).toMatchObject({ outcome: "rejected", reason: "unknown_doc" });
    // A digest bound to another decision doesn't apply for this one.
    const d = docStub(room, doc);
    expect(await d.applyProposal(one.payload.update, { decision: "p9", agent: "agent:quill", resolver: BOB })).toEqual({ ok: false, reason: "proposal_mismatch" });
    expect(await serverText(room, doc)).toEqual(["Alpha beta gamma."]);
    expect(await resolve("r1", "p1", "approved", one.digest)).toMatchObject({ outcome: "applied" });
    const applied = await serverState(room, doc);
    expect(applied.lines).toEqual(["Alpha BETA gamma."]);
    // A repeat for the same decision applies nothing more (a room commit that failed after it retries this way).
    expect(await d.applyProposal(one.payload.update, { decision: "p1", agent: "agent:quill", resolver: BOB })).toEqual({ ok: true });
    expect(await serverState(room, doc)).toEqual(applied);
    expect(await d.bindProposal(one.payload.update, "p1")).toEqual({ ok: false, reason: "no_such_proposal" });
  });

  it("settles an approval whose commit didn't happen: applied in the doc, it commits by its resolver; not applied, it is dropped", async () => {
    const { room, doc, propose, bob } = await proposalRoom(["Ship the draft on Friday.", "Keep this."]);
    const { payload, run } = await propose("p1", { find: "draft", replace: "plan" });
    // As if the room failed after the DocDO answered: the doc changed and the intent is recorded, the decision is open.
    expect(await docStub(room, doc).applyProposal(payload.update, { decision: "p1", agent: "agent:quill", resolver: BOB })).toEqual({ ok: true });
    await runInDurableObject(roomStub(room), (_i, st) => { st.storage.sql.exec("INSERT INTO applying (decision, resolver, step_up) VALUES ('p1', ?, 0)", BOB); });
    // The next queued task settles it first.
    expect((await bob.send("m1", "message.post", `room:${room}`, { text: "hi" })).outcome).toBe("applied");
    const log = await roomEvents(room);
    const resolved = log.find((e) => e.kind === "decision.resolved")!;
    expect([resolved.actor, JSON.parse(resolved.body)]).toEqual([BOB, expect.objectContaining({ decision: "p1", outcome: "approved", step_up: false })]);
    expect(log.map((e) => e.kind)).toContain("run.resumed");
    expect(await runInDurableObject(roomStub(room), (_i, st) => [
      st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", run).one().state,
      st.storage.sql.exec("SELECT 1 FROM applying").toArray().length,
      // The resumed run has the drift alarm for its idle and grant checks.
      st.storage.sql.exec("SELECT 1 FROM meta WHERE k = 'drift_due'").toArray().length,
    ])).toEqual(["running", 0, 1]);
    expect(await serverText(room, doc)).toEqual(["Ship the plan on Friday.", "Keep this."]);

    // An intent the DocDO never applied is dropped, and the decision stays open for its sponsor.
    const second = await proposalRoom(["Keep this exactly."]);
    await second.propose("p1", { find: "exactly", replace: "roughly" });
    await runInDurableObject(roomStub(second.room), (_i, st) => { st.storage.sql.exec("INSERT INTO applying (decision, resolver, step_up) VALUES ('p1', ?, 0)", BOB); });
    expect((await second.bob.send("m1", "message.post", `room:${second.room}`, { text: "hi" })).outcome).toBe("applied");
    expect(await runInDurableObject(roomStub(second.room), (_i, st) => [
      st.storage.sql.exec<{ state: string }>("SELECT state FROM decisions WHERE id = 'p1'").one().state,
      st.storage.sql.exec("SELECT 1 FROM applying").toArray().length,
    ])).toEqual(["pending", 0]);
    expect((await roomStub(room).verify()).ok).toBe(true);
  });

  it("rejects an approval intent whose proposal went stale while it was held back", async () => {
    const { room, doc, peers, propose, bob } = await proposalRoom(["Ship the draft on Friday."]);
    await propose("p1", { find: "draft", replace: "plan" });
    await runInDurableObject(roomStub(room), (_i, st) => { st.storage.sql.exec("INSERT INTO applying (decision, resolver, step_up) VALUES ('p1', ?, 0)", BOB); });
    texts((peers.get(ANN)!.doc as Y.Doc).getXmlFragment(FRAGMENT))[0]!.insert(0, "Please ");
    await until(async () => (await serverText(room, doc))[0] === "Please Ship the draft on Friday.", "the edit");
    expect((await bob.send("m1", "message.post", `room:${room}`, { text: "hi" })).outcome).toBe("applied");
    await until(async () => (await roomEvents(room)).some((e) => e.kind === "decision.resolved"), "the rejection");
    const resolved = (await roomEvents(room)).find((e) => e.kind === "decision.resolved")!;
    expect([resolved.actor, JSON.parse(resolved.body).outcome]).toEqual(["system:decision", "denied"]);
    expect(await runInDurableObject(roomStub(room), (_i, st) => st.storage.sql.exec("SELECT 1 FROM applying").toArray().length)).toBe(0);
  });

  it("won't bind a proposal whose paragraph changed after it was staged, even once the text is restored", async () => {
    const { room, doc, peers, propose } = await proposalRoom(["Ship the draft on Friday."]);
    const staged = await docStub(room, doc).stageProposal({ find: "draft", replace: "plan" });
    if (!staged.ok) throw new Error(staged.reason);
    const t = texts((peers.get(ANN)!.doc as Y.Doc).getXmlFragment(FRAGMENT))[0]!;
    t.insert(0, "Please ");
    await until(async () => (await serverText(room, doc))[0] === "Please Ship the draft on Friday.", "the edit");
    t.delete(0, 7);
    await until(async () => (await serverText(room, doc))[0] === "Ship the draft on Friday.", "the restore");
    const { ack } = await propose("p1", { find: "Ship", replace: "Send" }, { update: staged.digest });
    expect(ack).toMatchObject({ outcome: "rejected", reason: "proposal_stale" });
  });

  it("doesn't count stale proposals against the staging cap", async () => {
    const { room, doc, peers } = await proposalRoom(["Ship the draft on Friday."]);
    for (let i = 0; i < MAX_STAGED; i++) {
      const r = await docStub(room, doc).stageProposal({ find: "draft", replace: "plan" });
      if (!r.ok) throw new Error(r.reason);
    }
    expect(await docStub(room, doc).stageProposal({ find: "draft", replace: "plan" })).toEqual({ ok: false, reason: "too_many_proposals" });
    texts((peers.get(ANN)!.doc as Y.Doc).getXmlFragment(FRAGMENT))[0]!.insert(0, "Please ");
    await until(async () => (await serverText(room, doc))[0] === "Please Ship the draft on Friday.", "the edit");
    expect(await docStub(room, doc).stageProposal({ find: "draft", replace: "plan" })).toMatchObject({ ok: true });
  });

  it("frees a proposal bound to a request the room never committed", async () => {
    const { room, doc, propose } = await proposalRoom(["Ship the draft on Friday."]);
    const staged = await docStub(room, doc).stageProposal({ find: "draft", replace: "plan" });
    if (!staged.ok) throw new Error(staged.reason);
    // The bind happened, then the room's commit of request "ghost" failed.
    expect(await docStub(room, doc).bindProposal(staged.digest, "ghost")).toEqual({ ok: true });
    const { ack } = await propose("p1", { find: "Ship", replace: "Send" }, { update: staged.digest });
    expect(ack).toMatchObject({ outcome: "applied" });
    // A proposal bound to a request the room did commit stays taken.
    const { ack: taken } = await propose("p2", { find: "Friday", replace: "Monday" }, { update: staged.digest });
    expect(taken).toMatchObject({ outcome: "rejected", reason: "proposal_taken" });
  });

  it("refuses a doc.edit payload that isn't {doc, update}", async () => {
    const { propose } = await proposalRoom(["Text."]);
    const bad = await propose("p1", { find: "Text", replace: "Words" }, { extra: "x" } as never);
    expect(bad.ack).toMatchObject({ outcome: "rejected", reason: "bad_body" });
  });
});

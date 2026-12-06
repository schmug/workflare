import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { COMMAND_EVENTS, decisionDigest, riskTier, verifyChain, type EventRow } from "@workflare/events";
import { friday } from "@workflare/fixtures";
import * as awareness from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import type { FixtureDO, RoomDO } from "../src/index.ts";
import { connect } from "./yjs-peer.ts";

const ANN = "user:0a0a0a0a-0000-4000-8000-00000000000a";
const BOB = "user:0b0b0b0b-0000-4000-8000-00000000000b";
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FRIDAY = friday();
const AGENT_STEPS = FRIDAY.steps.filter((st) => st.run !== null);

/** A minted room with ANN as creator, and its runner. */
async function room() {
  const id = crypto.randomUUID();
  const stub = env.ROOM.getByName(id) as DurableObjectStub<RoomDO>;
  expect(await stub.create(id, ANN)).toBe(true);
  return { id, stub, fx: env.FIXTURE.getByName(id) as DurableObjectStub<FixtureDO> };
}
const events = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, st) =>
  st.storage.sql.exec<EventRow>("SELECT * FROM events ORDER BY seq").toArray());
async function until<T>(read: () => Promise<T>, pred: (v: T) => boolean, what: string, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (pred(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await sleep(100);
  }
}

describe("FixtureDO (issue #36)", () => {
  it("plays every agent step of friday() into a minted room, in scenario order, as the right actor, sponsor and run", async () => {
    const { id, stub, fx } = await room();
    expect(await fx.start(id, ANN, { speed: 10_000 })).toEqual({ ok: true });
    // RoomDO allows RATE_LIMIT commands per agent per RATE_WINDOW_MS, so ~60 steps for one agent take ~20 s at any speed.
    await until(() => fx.status(), (s) => s?.state !== "running", "the replay to finish", 50_000);
    expect(await fx.status()).toMatchObject({ state: "finished", played: AGENT_STEPS.length, total: AGENT_STEPS.length });

    const rows = await events(stub);
    const agentRows = rows.filter((e) => e.actor.startsWith("agent:"));
    expect(agentRows.map((e) => [e.actor, e.kind])).toEqual(AGENT_STEPS.map((st) => [st.actor, COMMAND_EVENTS[st.cmd.kind]]));
    // A decision.requested body names the digest of its payload in this room and run, the tier the room computed, and
    // the revision of the grant the agent asked under.
    const expected = await Promise.all(AGENT_STEPS.map(async (st, i) => st.payload === undefined ? st.cmd.body : {
      ...st.cmd.body, risk_tier: riskTier(st.cmd.body as { action: string; blast_radius: number; reversible: boolean }), grant_rev: 1,
      payload_digest: await decisionDigest({ room: id, action: st.cmd.body["action"] as string, subject: `run:${agentRows[i]!.run}`, payload: st.payload }),
    }));
    expect(agentRows.map((e) => JSON.parse(e.body) as unknown)).toEqual(expected);
    // Kestrel and Thrush end paused on their decisions, kept outside the chain with their payloads.
    const waiting = await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ principal: string; state: string; payload: string }>(
      "SELECT d.principal, r.state, d.payload FROM decisions d JOIN runs r ON r.id = d.run WHERE d.state = 'pending' ORDER BY d.rowid").toArray());
    expect(waiting.map((w) => [w.principal, w.state, JSON.parse(w.payload)])).toEqual(AGENT_STEPS.filter((st) => st.payload).map((st) => [st.actor, "paused", st.payload]));
    // Every agent is sponsored by the member who started the run; the fixture's people are never minted or quoted.
    expect(new Set(agentRows.map((e) => e.sponsor))).toEqual(new Set([ANN]));
    expect(rows.filter((e) => e.kind === "message.posted")).toEqual([]);
    expect(rows.some((e) => /user:(schmug|dana|priya|marcus)/.test(`${e.actor} ${e.sponsor} ${e.body}`))).toBe(false);
    // Each agent's events carry the one run the room minted at its run.start.
    const runs = new Map(agentRows.filter((e) => e.kind === "run.started").map((e) => [e.actor, e.run]));
    expect(runs.size).toBe(5);
    for (const [actor, run] of runs) {
      expect(run).toMatch(UUIDV7);
      expect(new Set(agentRows.filter((e) => e.actor === actor).map((e) => e.run))).toEqual(new Set([run]));
    }
    expect(rows.filter((e) => e.kind === "member.joined" && e.subject.startsWith("agent:")).map((e) => [e.actor, e.subject]))
      .toEqual(FRIDAY.agents.map((a) => [ANN, a.id]));
    const digests = new Map(await runInDurableObject(stub, (_i, st) =>
      st.storage.sql.exec<{ command_id: string; cmd_digest: string }>("SELECT command_id, cmd_digest FROM commands").toArray().map((c) => [c.command_id, c.cmd_digest] as const)));
    expect(await verifyChain(id, rows, (c) => (c === null ? null : digests.get(c) ?? null))).toEqual({ ok: true, head: { epoch: 0, seq: rows.length, hash: rows.at(-1)!.hash } });
    expect(await runDurableObjectAlarm(fx)).toBe(false);
  }, 60_000);

  it("stops when its starter stops it: each open run gets run.stop, and nothing is sent after", async () => {
    const { id, stub, fx } = await room();
    expect(await fx.start(id, ANN, { speed: 1 })).toEqual({ ok: true });
    expect(await fx.start(id, ANN, { speed: 1 })).toEqual({ ok: false, reason: "already_started" });
    // At speed 1 the five run.starts are due at once, and the next step 24 s later.
    await until(() => events(stub), (rows) => rows.filter((e) => e.kind === "run.started").length === 5, "five run.started");
    expect(await fx.stop(BOB)).toBe(false);
    expect(await fx.stop(ANN)).toBe(true);
    const rows = await until(() => events(stub), (r) => r.filter((e) => e.kind === "run.stopped").length === 5, "five run.stopped");
    expect(rows.filter((e) => e.actor.startsWith("agent:")).map((e) => e.kind)).toEqual([...Array(5).fill("run.started"), ...Array(5).fill("run.stopped")]);
    expect(rows.filter((e) => e.kind === "run.stopped").map((e) => JSON.parse(e.body) as unknown)).toEqual(Array(5).fill({ reason: "replay_stopped" }));
    expect(await fx.status()).toMatchObject({ state: "stopped", played: 5 });
    expect(await runDurableObjectAlarm(fx)).toBe(false);
    await sleep(300);
    expect((await events(stub)).length).toBe(rows.length);
    expect(await fx.stop(ANN)).toBe(false);
  }, 20_000);

  it("ends when its starter leaves the room: the room removes the agents, and the replay fails instead of retrying", async () => {
    const { id, stub, fx } = await room();
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("INSERT INTO members (principal) VALUES (?)", BOB); });
    expect(await fx.start(id, BOB, { speed: 10_000 })).toEqual({ ok: true });
    await until(() => events(stub), (rows) => rows.filter((e) => e.kind === "run.started").length === 5, "five run.started");
    const res = await stub.fetch(`https://wf-app/rooms/${id}/ws?after=${Number.MAX_SAFE_INTEGER}`, { headers: { Upgrade: "websocket", "x-wf-room": id, "x-wf-principal": ANN } });
    const ann = res.webSocket!;
    ann.accept();
    ann.send(JSON.stringify({ t: "cmd", command_id: "rm-bob", cmd: { kind: "member.remove", subject: `room:${id}`, body: { member: BOB } } }));
    await until(() => fx.status(), (s) => s?.state === "failed", "the replay to fail", 15_000);
    ann.close();
    const rows = await events(stub);
    const left = rows.find((e) => e.kind === "member.left" && e.subject === BOB)!;
    // After BOB leaves, only the removal's own events: every agent's member.left, grant.revoked and run.stopped (#42).
    expect(rows.filter((e) => e.seq > left.seq && e.actor !== ANN)).toEqual([]);
    expect(await runDurableObjectAlarm(fx)).toBe(false);
  }, 30_000);
});

describe("FixtureDO.propose (issue #87)", () => {
  it("has Quill, sponsored by the caller, propose a doc edit as a doc.edit decision bound to a staged update", async () => {
    const { id, stub, fx } = await room();
    const ws = (await stub.fetch(`https://wf-app/rooms/${id}/ws?after=0`, { headers: { Upgrade: "websocket", "x-wf-room": id, "x-wf-principal": ANN } })).webSocket!;
    ws.accept();
    ws.send(JSON.stringify({ t: "cmd", command_id: "mk", cmd: { kind: "doc.create", subject: `room:${id}`, body: { title: "Plan" } } }));
    const created = await until(() => events(stub), (rows) => rows.some((e) => e.kind === "doc.created"), "doc.created");
    const doc = (JSON.parse(created.find((e) => e.kind === "doc.created")!.body) as { doc: string }).doc;
    // An empty doc has nothing to replace: refused, and the run it started is stopped.
    expect(await fx.propose(id, ANN, { doc, find: "draft", replace: "plan" })).toEqual({ ok: false, reason: "not_found" });
    // ANN writes a paragraph as the editor would.
    const res = await env.DOC.getByName(`${id}:${doc}`).fetch(`https://wf-app/rooms/${id}/docs/${doc}/ws?client=7`, {
      headers: { Upgrade: "websocket", "x-wf-room": id, "x-wf-principal": ANN } });
    const dws = res.webSocket!;
    dws.binaryType = "arraybuffer";
    dws.accept();
    const peer = connect(dws, { Y, sync, awareness, client: 7, name: ANN });
    await peer.synced;
    const ydoc = peer.doc as Y.Doc;
    ydoc.transact(() => {
      const p = new Y.XmlElement("paragraph");
      ydoc.getXmlFragment("prosemirror").insert(0, [p]);
      const t = new Y.XmlText();
      p.insert(0, [t]);
      t.insert(0, "Ship the draft on Friday.");
    });
    await sleep(200);
    const r = await fx.propose(id, ANN, { doc, find: "draft", replace: "plan" });
    if (!r.ok) throw new Error(r.reason);
    const asked = await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ principal: string; action: string; payload: string; state: string }>(
      "SELECT principal, action, payload, state FROM decisions WHERE id = ?", r.decision).one());
    const payload = JSON.parse(asked.payload) as { doc: string; update: string };
    expect({ ...asked, payload }).toMatchObject({ principal: "agent:quill", action: "doc.edit", state: "pending", payload: { doc } });
    const bound = await runInDurableObject(env.DOC.getByName(`${id}:${doc}`), (_i, st) => st.storage.sql.exec<{ decision: string; state: string }>(
      "SELECT decision, state FROM proposals WHERE digest = ?", payload.update).one());
    expect(bound).toEqual({ decision: r.decision, state: "staged" });
    // Only a member can sponsor Quill, and only the member it was first admitted for.
    expect(await fx.propose(id, BOB, { doc, find: "draft", replace: "x" })).toEqual({ ok: false, reason: "not_member" });
    ws.send(JSON.stringify({ t: "cmd", command_id: "add-bob", cmd: { kind: "member.add", subject: `room:${id}`, body: { member: BOB } } }));
    await until(() => events(stub), (rows) => rows.some((e) => e.kind === "member.joined" && e.subject === BOB), "BOB joined");
    expect(await fx.propose(id, BOB, { doc, find: "draft", replace: "x" })).toEqual({ ok: false, reason: "not_sponsor" });
    const rows = await events(stub);
    expect(rows.filter((e) => e.kind === "run.stopped").map((e) => JSON.parse(e.body))).toEqual([{ reason: "not_found" }]);
    expect(rows.find((e) => e.kind === "member.joined" && e.subject === "agent:quill")).toMatchObject({ actor: ANN });
    peer.close();
    ws.close();
  });
});

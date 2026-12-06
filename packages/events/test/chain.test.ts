import { describe, expect, it } from "vitest";
import { GENESIS, eventHash, sealEvent, verifyChain, type EventRow, type NewEvent } from "../src/index.ts";

const ROOM = "room:friday";
const digests: Record<string, string> = { "cmd-1": "a".repeat(64), "cmd-2": "b".repeat(64) };
const cmdDigestOf = (id: string | null) => (id ? digests[id] ?? null : null);

function ev(i: number, over: Partial<NewEvent> = {}): NewEvent {
  return {
    id: `0190000${i}-0000-7000-8000-000000000000`,
    command_id: i === 1 ? "cmd-1" : i === 2 ? "cmd-2" : null,
    ts: 1_790_000_000_000 + i,
    actor: i === 3 ? "system:drift" : "agent:rook",
    sponsor: i === 3 ? null : "user:schmug",
    run: i === 3 ? null : "run-01",
    kind: i === 1 ? "run.started" : i === 2 ? "run.tool_called" : "drift.suspected",
    subject: "run:run-01",
    body: { n: i, target: "lockfile" },
    v: 1,
    cost_micros: null,
    ...over,
  };
}

async function chainOf(n: number): Promise<EventRow[]> {
  const rows: EventRow[] = [];
  for (let i = 1; i <= n; i++) rows.push(await sealEvent(ROOM, rows.at(-1) ?? null, ev(i), cmdDigestOf(ev(i).command_id)));
  return rows;
}

describe("sealEvent", () => {
  it("links the first event of epoch 0 to GENESIS and each later event to the previous hash", async () => {
    const [a, b] = await chainOf(2);
    expect(a!.seq).toBe(1);
    expect(a!.epoch).toBe(0);
    expect(a!.prev).toBe(GENESIS);
    expect(b!.seq).toBe(2);
    expect(b!.prev).toBe(a!.hash);
    expect(a!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("assigns tier from the rule table, not from the caller", async () => {
    const [started, tool, drift] = await chainOf(3);
    expect(tool!.tier).toBe("routine");
    expect(drift!.tier).toBe("know");
    const decision = await sealEvent(ROOM, drift!, ev(4, { kind: "decision.requested", subject: "decision:d1" }), null);
    expect(decision.tier).toBe("decide");
    expect(started!.hash_v).toBe(1);
  });

  it("stores body as JCS text, so key order does not change the hash", async () => {
    const x = await sealEvent(ROOM, null, ev(3, { body: { b: 2, a: 1 } }), null);
    const y = await sealEvent(ROOM, null, ev(3, { body: { a: 1, b: 2 } }), null);
    expect(x.body).toBe('{"a":1,"b":2}');
    expect(x.hash).toBe(y.hash);
  });

  it("binds the room id and the causing command's digest into the hash", async () => {
    const base = await sealEvent(ROOM, null, ev(1), digests["cmd-1"]!);
    const otherRoom = await sealEvent("room:other", null, ev(1), digests["cmd-1"]!);
    const otherCmd = await sealEvent(ROOM, null, ev(1), "c".repeat(64));
    expect(otherRoom.hash).not.toBe(base.hash);
    expect(otherCmd.hash).not.toBe(base.hash);
    const { hash: _h, ...unsealed } = base;
    expect(await eventHash(ROOM, digests["cmd-1"]!, unsealed)).toBe(base.hash);
  });
});

describe("verifyChain", () => {
  it("passes a clean chain and returns its head", async () => {
    const rows = await chainOf(3);
    const r = await verifyChain(ROOM, rows, cmdDigestOf);
    expect(r).toEqual({ ok: true, head: { epoch: 0, seq: 3, hash: rows[2]!.hash } });
  });

  it("reports the first edited row by seq", async () => {
    const rows = await chainOf(3);
    rows[1] = { ...rows[1]!, body: '{"n":2,"target":"secrets"}' };
    const r = await verifyChain(ROOM, rows, cmdDigestOf);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.break).toMatchObject({ seq: 2, field: "hash" });
  });

  it("reports a re-parented row and a seq gap", async () => {
    const rows = await chainOf(3);
    const reparented = [rows[0]!, rows[1]!, { ...rows[2]!, prev: rows[0]!.hash }];
    const r1 = await verifyChain(ROOM, reparented, cmdDigestOf);
    if (!r1.ok) expect(r1.break).toMatchObject({ seq: 3, field: "prev" });
    else expect.unreachable("re-parented chain verified");
    const r2 = await verifyChain(ROOM, [rows[0]!, rows[2]!], cmdDigestOf);
    if (!r2.ok) expect(r2.break).toMatchObject({ seq: 3, field: "seq" });
    else expect.unreachable("gapped chain verified");
  });

  it("catches a fully recomputed rewrite only through the external anchor", async () => {
    const rows = await chainOf(3);
    const anchor = { epoch: 0, seq: 3, hash: rows[2]!.hash };
    // The writer rewrites row 2 and re-seals everything after it: internally consistent.
    const rewritten: EventRow[] = [rows[0]!];
    rewritten.push(await sealEvent(ROOM, rewritten[0]!, ev(2, { body: { n: 2, target: "secrets" } }), digests["cmd-2"]!));
    rewritten.push(await sealEvent(ROOM, rewritten[1]!, ev(3), null));
    expect((await verifyChain(ROOM, rewritten, cmdDigestOf)).ok).toBe(true);
    const r = await verifyChain(ROOM, rewritten, cmdDigestOf, { anchor });
    if (!r.ok) expect(r.break).toMatchObject({ seq: 3, field: "anchor", expected: anchor.hash });
    else expect.unreachable("rewritten chain matched the anchor");
    expect((await verifyChain(ROOM, rows, cmdDigestOf, { anchor })).ok).toBe(true);
  });

  it("starts a later epoch from its snapshot hash", async () => {
    const snapshot = "d".repeat(64);
    const first = await sealEvent(ROOM, null, ev(3), null, { epoch: 1, seq: 101, prev: snapshot });
    expect(first).toMatchObject({ epoch: 1, seq: 101, prev: snapshot });
    const second = await sealEvent(ROOM, first, ev(4), null);
    expect((await verifyChain(ROOM, [first, second], cmdDigestOf, { epochRoots: { 1: snapshot } })).ok).toBe(true);
    const r = await verifyChain(ROOM, [first, second], cmdDigestOf);
    if (!r.ok) expect(r.break).toMatchObject({ seq: 101, field: "prev" });
    else expect.unreachable("epoch 1 verified without its snapshot root");
  });
});

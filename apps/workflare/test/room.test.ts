import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AGENT_COMMANDS, CommandRow, commandDigest, decisionDigest, sealEvent, sha256Hex, signingPayload, verifyChain, verifyCommandSig, type EventRow, type Head, type Kind } from "@workflare/events";
import { friday, MIN, runEvents } from "@workflare/fixtures";
import { signInPayload, type SignIn } from "@workflare/principals";
import type { RoomDO, WorkspaceDO } from "../src/index.ts";
import type { StepUpOptions } from "../src/room.ts";
import type { PasskeyOptions } from "../src/workspace.ts";
import { DRIFT_SELECT } from "../src/drift.ts";
import { IDLE_RUN_MS } from "../src/room.ts";
import { CATCHUP_PAGE, CATCHUP_RATE, CONNECT_RATE, CONNECT_WINDOW_MS, DRIFT_RUNS_PER_ALARM, MAX_FRAME_BYTES, MAX_TEXT_BYTES, RATE_LIMIT, RATE_WINDOW_MS, SIGNIN_WINDOW_MS } from "../src/limits.ts";
import { WORKSPACE } from "../src/workspace.ts";
import { newPasskey, type Passkey } from "./webauthn.ts";

type ServerMsg =
  | { t: "ev"; ev: EventRow; head: Head; attach?: { text?: string } }
  | { t: "ack"; command_id: string; outcome: "applied" | "rejected"; reason?: string; seqs: number[] }
  | { t: "err"; code: string }
  | { t: "more"; after: number; until: number }
  | { t: "challenge"; nonce: string }
  | { t: "signed_in"; principal: string; until: number };
type Ev = Extract<ServerMsg, { t: "ev" }>;

// Access subs are UUIDs, and member.add only accepts user:<uuid>.
const ANN = "user:0a0a0a0a-0000-4000-8000-00000000000a";
const BOB = "user:0b0b0b0b-0000-4000-8000-00000000000b";
const CAROL = "user:0c0c0c0c-0000-4000-8000-00000000000c";

// Room ids are minted UUIDv4s (issue #16). Tests name rooms by label; rid() maps each label to one id for the file.
const ids = new Map<string, string>();
const rid = (label: string) => { let id = ids.get(label); if (id === undefined) ids.set(label, id = crypto.randomUUID()); return id; };
const stubFor = (room: string) => env.ROOM.getByName(rid(room)) as DurableObjectStub<RoomDO>;
const workspace = () => env.WORKSPACE.getByName(WORKSPACE) as DurableObjectStub<WorkspaceDO>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// Writes n message.posted events (text "m-<seq>") straight into a room's tables, with ANN (creator) and BOB as
// members, then evicts the room so it reloads its head. Faster than n commands and not subject to the
// per-connection rate limit.
async function seed(room: string, n: number) {
  const stub = stubFor(room);
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('room_id', ?), ('creator', ?)", rid(room), ANN);
    state.storage.sql.exec("INSERT INTO members (principal) VALUES (?), (?)", ANN, BOB);
    let head: Head | null = null;
    for (let seq = 1; seq <= n; seq++) {
      const id = `s${seq}`;
      const row = await sealEvent(rid(room), head, { id: `e${seq}`, command_id: id, ts: seq, actor: ANN, sponsor: null, run: null,
        kind: "message.posted", subject: `message:${id}`, body: { message: id, digest: "0".repeat(64) }, v: 1, cost_micros: null }, null);
      const cols = Object.keys(row);
      state.storage.sql.exec("INSERT INTO messages (id, text) VALUES (?, ?)", id, `m-${seq}`);
      state.storage.sql.exec(`INSERT INTO events (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(row));
      head = { epoch: row.epoch, seq: row.seq, hash: row.hash };
    }
  });
  await evictDurableObject(stub, { webSockets: "close" });
}

const counts = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, state) => ({
  events: state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events").one().n,
  commands: state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM commands").one().n,
}));

const connect = (room: string, principal: string, after = 0) => socket(room, { "x-wf-principal": principal }, after);

async function socket(room: string, headers: Record<string, string>, after: number) {
  const stub = stubFor(room);
  const res = await stub.fetch(`https://wf-app/rooms/${rid(room)}/ws?after=${after}`, {
    headers: { Upgrade: "websocket", "x-wf-room": rid(room), ...headers },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const inbox: ServerMsg[] = [];
  const raw: string[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.addEventListener("close", (e) => { closed = { code: e.code, reason: e.reason }; });
  ws.addEventListener("message", (e) => {
    const text = e.data as string;
    raw.push(text);
    if (text !== "pong") inbox.push(JSON.parse(text) as ServerMsg);
  });
  const until = async (pred: (m: ServerMsg[]) => boolean, what: string) => {
    const deadline = Date.now() + 3000;
    while (!pred(inbox)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; inbox: ${JSON.stringify(inbox)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const events = () => inbox.filter((m): m is Ev => m.t === "ev");
  const acks = () => inbox.filter((m) => m.t === "ack");
  const cmd = (command_id: string, kind: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ws.send(JSON.stringify({ t: "cmd", command_id, cmd: { kind, subject: `room:${rid(room)}`, body, ...extra } }));
  const post = (command_id: string, text: string, extra: Record<string, unknown> = {}) => cmd(command_id, "message.post", { text }, extra);
  return { ws, inbox, raw, until, events, acks, cmd, post, stub, closed: () => closed };
}

/** Creates `room` with the first principal as creator and adds the rest. Returns the head seq after setup. */
async function setup(room: string, creator: string, ...members: string[]): Promise<number> {
  expect(await stubFor(room).create(rid(room), creator)).toBe(true);
  if (members.length === 0) return 2;
  const owner = await connect(room, creator, 2);
  members.forEach((m, i) => owner.cmd(`setup-${i}`, "member.add", { member: m }));
  await owner.until((m) => m.filter((x) => x.t === "ack").length === members.length, "setup acks");
  owner.ws.close(1000, "setup done");
  return 2 + members.length;
}

describe("RoomDO", () => {
  it("refuses a connection without a server-derived principal", async () => {
    const res = await stubFor("r-auth").fetch("https://wf-app/rooms/r-auth/ws", { headers: { Upgrade: "websocket", "x-wf-room": "r-auth" } });
    expect(res.status).toBe(401);
  });

  it("appends a posted message once and fans it out with the head, keeping the text out of the event body", async () => {
    const base = await setup("r-fan", ANN, BOB);
    const ann = await connect("r-fan", ANN, base);
    const bob = await connect("r-fan", BOB, base);
    ann.post("c1", "hello room");
    await ann.until((m) => m.some((x) => x.t === "ack"), "ann's ack");
    await bob.until((m) => m.some((x) => x.t === "ev"), "bob's event");
    for (const c of [ann, bob]) {
      const [e] = c.events();
      expect(e!.ev).toMatchObject({ seq: base + 1, kind: "message.posted", actor: ANN, command_id: "c1", tier: "know" });
      expect(e!.ev.body).not.toContain("hello room");
      expect(e!.attach?.text).toBe("hello room");
      expect(e!.head).toEqual({ epoch: 0, seq: base + 1, hash: e!.ev.hash });
    }
    expect(ann.acks()).toEqual([{ t: "ack", command_id: "c1", outcome: "applied", seqs: [base + 1] }]);
  });

  it("rejects a command that claims another actor, or an unknown command, and logs command.rejected", async () => {
    const base = await setup("r-spoof", ANN);
    const ann = await connect("r-spoof", ANN, base);
    ann.post("c1", "i am bob", { actor: BOB });
    ann.ws.send(JSON.stringify({ t: "cmd", command_id: "c2", cmd: { kind: "grant.issue", subject: "grant:g1", body: {} } }));
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 2, "two acks");
    expect(ann.acks()).toEqual([
      { t: "ack", command_id: "c1", outcome: "rejected", reason: "spoofed_actor", seqs: [base + 1] },
      { t: "ack", command_id: "c2", outcome: "rejected", reason: "unknown_command", seqs: [base + 2] },
    ]);
    const evs = ann.events().map((e) => e.ev);
    expect(evs.map((e) => [e.kind, e.actor])).toEqual([["command.rejected", ANN], ["command.rejected", ANN]]);
    expect(JSON.parse(evs[0]!.body)).toMatchObject({ command_id: "c1", reason: "spoofed_actor", claimed_actor_digest: await sha256Hex(BOB) });
    expect(evs[0]!.body).not.toContain(BOB);
  });

  it("replays exactly the missed events on resume, with no gaps or duplicates", async () => {
    const base = await setup("r-resume", ANN, BOB);
    const ann = await connect("r-resume", ANN, base);
    for (const id of ["c1", "c2", "c3"]) ann.post(id, `m-${id}`);
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 3, "three acks");
    const bob1 = await connect("r-resume", BOB, base);
    await bob1.until((m) => m.filter((x) => x.t === "ev").length === 3, "bob catch-up");
    bob1.ws.close(1000, "leaving");
    ann.post("c4", "m-c4");
    ann.post("c5", "m-c5");
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 5, "five acks");
    const bob2 = await connect("r-resume", BOB, base + 3);
    await bob2.until((m) => m.filter((x) => x.t === "ev").length >= 2, "bob resume");
    await new Promise((r) => setTimeout(r, 50));
    expect(bob2.events().map((e) => e.ev.seq)).toEqual([base + 4, base + 5]);
    expect(bob2.events().map((e) => e.attach?.text)).toEqual(["m-c4", "m-c5"]);
  });

  it("answers a bare ping with pong and no error frame", async () => {
    const base = await setup("r-ping", ANN);
    const ann = await connect("r-ping", ANN, base);
    ann.ws.send("ping");
    const deadline = Date.now() + 3000;
    while (!ann.raw.includes("pong") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(ann.raw).toEqual(["pong"]);
  });

  it("refuses a command_id outside the id character set as a bad frame, writing nothing", async () => {
    const base = await setup("r-cid", ANN);
    const ann = await connect("r-cid", ANN, base);
    ann.post("hello, my name is Ann Example", "hi");
    await ann.until((m) => m.some((x) => x.t === "err"), "an error frame");
    expect(ann.inbox).toEqual([{ t: "err", code: "bad_frame" }]);
    const count = await runInDurableObject(ann.stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events").one().n);
    expect(count).toBe(base);
  });

  it("does not bind a room to a non-WebSocket request", async () => {
    const stub = stubFor("r-bind");
    const res = await stub.fetch("https://wf-app/rooms/r-bind/ws", { headers: { "x-wf-principal": ANN, "x-wf-room": "someone-else" } });
    expect(res.status).toBe(403);
    const base = await setup("r-bind", ANN);
    const ann = await connect("r-bind", ANN, base);
    expect(ann.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("does not re-apply a repeated command_id", async () => {
    const base = await setup("r-idem", ANN);
    const ann = await connect("r-idem", ANN, base);
    ann.post("c1", "once");
    ann.post("c1", "once");
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 2, "two acks");
    expect(ann.acks().map((a) => a.t === "ack" && [a.outcome, a.seqs])).toEqual([["applied", [base + 1]], ["applied", [base + 1]]]);
    expect(ann.events()).toHaveLength(1);
  });

  it("keeps a verifiable chain across eviction", async () => {
    const base = await setup("r-evict", ANN);
    const ann = await connect("r-evict", ANN, base);
    ann.post("c1", "before");
    ann.post("c2", "before");
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 2, "two acks");
    await evictDurableObject(ann.stub, { webSockets: "close" });
    const ann2 = await connect("r-evict", ANN, base + 2);
    ann2.post("c3", "after");
    await ann2.until((m) => m.some((x) => x.t === "ack"), "ack after eviction");
    const { rows, digests } = await runInDurableObject(ann2.stub, (_i, state) => ({
      rows: state.storage.sql.exec<EventRow>("SELECT * FROM events ORDER BY seq").toArray(),
      digests: Object.fromEntries(
        state.storage.sql.exec<{ command_id: string; cmd_digest: string }>("SELECT command_id, cmd_digest FROM commands").toArray()
          .map((r) => [r.command_id, r.cmd_digest]),
      ),
    }));
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    const result = await verifyChain(rid("r-evict"), rows, (id) => (id ? digests[id] ?? null : null));
    expect(result).toEqual({ ok: true, head: { epoch: 0, seq: 5, hash: rows[4]!.hash } });
  });

  it("refuses a frame over MAX_FRAME_BYTES with frame_too_large, writing nothing", async () => {
    const base = await setup("r-big", ANN);
    const ann = await connect("r-big", ANN, base);
    ann.post("c1", "é".repeat(MAX_FRAME_BYTES / 2)); // MAX_FRAME_BYTES of text alone, so the frame is over it
    await ann.until((m) => m.length > 0, "a reply");
    await sleep(50);
    expect(ann.inbox).toEqual([{ t: "err", code: "frame_too_large" }]);
    expect(await counts(ann.stub)).toEqual({ events: base, commands: 0 });
  });

  it("applies text of exactly MAX_TEXT_BYTES in 3-byte characters, even inside the largest envelope the frame schema allows (issue #13)", async () => {
    const base = await setup("r-text-max", ANN);
    const ann = await connect("r-text-max", ANN, base);
    const text = "字".repeat(MAX_TEXT_BYTES / 3);
    const command_id = "c".repeat(64);
    // Every other string at its schema maximum and JSON-escaped to 6 bytes a unit; actor must be the principal to apply.
    ann.ws.send(JSON.stringify({ t: "cmd", command_id, cmd: { kind: "message.post", subject: "\u0001".repeat(200), body: { text }, actor: ANN } }));
    await ann.until((m) => m.some((x) => x.t === "ack" || x.t === "err"), "an ack");
    expect(ann.inbox.find((x) => x.t === "ack" || x.t === "err")).toEqual({ t: "ack", command_id, outcome: "applied", seqs: [base + 1] });
    expect(ann.events().at(-1)?.attach?.text).toBe(text);
  });

  it("rejects text one byte over MAX_TEXT_BYTES with text_too_long, logging command.rejected with that reason (issue #13)", async () => {
    const base = await setup("r-text-over", ANN);
    const ann = await connect("r-text-over", ANN, base);
    ann.post("c1", "a".repeat(MAX_TEXT_BYTES + 1));
    await ann.until((m) => m.some((x) => x.t === "ack"), "an ack");
    expect(ann.acks()).toEqual([{ t: "ack", command_id: "c1", outcome: "rejected", reason: "text_too_long", seqs: [base + 1] }]);
    const ev = ann.events().at(-1)!.ev;
    expect([ev.kind, JSON.parse(ev.body).reason]).toEqual(["command.rejected", "text_too_long"]);
  });

  it(`closes a connection with 1013 on frame ${RATE_LIMIT + 1} inside ${RATE_WINDOW_MS} ms, writing no row for it`, async () => {
    const base = await setup("r-rate", ANN);
    const ann = await connect("r-rate", ANN, base);
    for (let i = 1; i <= RATE_LIMIT + 1; i++) ann.post(`c${i}`, `m${i}`);
    const deadline = Date.now() + 3000;
    while ((ann.closed() === null || (await counts(ann.stub)).commands < RATE_LIMIT) && Date.now() < deadline) await sleep(10);
    await sleep(50);
    expect(ann.closed()?.code).toBe(1013);
    const ids = await runInDurableObject(ann.stub, (_i, state) =>
      state.storage.sql.exec<{ command_id: string }>("SELECT command_id FROM commands").toArray().map((r) => r.command_id));
    expect(ids.sort()).toEqual(range(1, RATE_LIMIT).map((i) => `c${i}`).sort());
  });

  it(`counts frames from all of one principal's connections against one window of ${RATE_LIMIT}, leaving another principal's alone (issue #11)`, async () => {
    const base = await setup("r-shared", CAROL, ANN, BOB); // CAROL's setup frames don't touch ANN's window
    const a1 = await connect("r-shared", ANN, base);
    const a2 = await connect("r-shared", ANN, base);
    const bob = await connect("r-shared", BOB, base);
    const sent = (who: string) => runInDurableObject(a1.stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM commands WHERE actor = ?", who).one().n);
    for (let i = 1; i <= RATE_LIMIT / 2; i++) { a1.post(`a${i}`, "one"); a2.post(`b${i}`, "two"); }
    const deadline = Date.now() + 3000;
    while ((await sent(ANN)) < RATE_LIMIT && Date.now() < deadline) await sleep(10);
    a2.post("over", "three");
    while (a2.closed() === null && Date.now() < deadline) await sleep(10);
    expect(a2.closed()?.code).toBe(1013);
    bob.post("bob1", "still fine");
    await bob.until((m) => m.some((x) => x.t === "ack" && x.command_id === "bob1"), "bob's ack");
    expect(bob.acks().find((x) => x.t === "ack" && x.command_id === "bob1")).toMatchObject({ outcome: "applied" });
    expect([await sent(ANN), await sent(BOB)]).toEqual([RATE_LIMIT, 1]);
  });

  it(`refuses connect ${CONNECT_RATE + 1} by one principal inside ${CONNECT_WINDOW_MS} ms with 429 and no socket or row, leaving another principal alone (issue #11)`, async () => {
    await setup("r-connects", CAROL, ANN, BOB);
    const stub = stubFor("r-connects");
    const open = async (who: string) => {
      const res = await stub.fetch(`https://wf-app/rooms/${rid("r-connects")}/ws?after=0`, { headers: { Upgrade: "websocket", "x-wf-principal": who, "x-wf-room": rid("r-connects") } });
      res.webSocket?.accept();
      return res;
    };
    const statuses: number[] = [];
    for (let i = 0; i < CONNECT_RATE; i++) statuses.push((await open(ANN)).status);
    expect(statuses).toEqual(Array(CONNECT_RATE).fill(101));
    const before = await counts(stub);
    const sockets = await runInDurableObject(stub, (_i, state) => state.getWebSockets().length);
    const refused = await open(ANN);
    expect([refused.status, refused.webSocket]).toEqual([429, null]);
    expect(await runInDurableObject(stub, (_i, state) => state.getWebSockets().length)).toBe(sockets);
    expect(await counts(stub)).toEqual(before);
    expect((await open(BOB)).status).toBe(101);
  });

  it(`applies ${RATE_LIMIT} commands after ${CATCHUP_RATE} catch-up requests in one window, with no 1013 (issue #12)`, async () => {
    const base = await setup("r-cu-cmds", ANN);
    const ann = await connect("r-cu-cmds", ANN, base);
    for (let i = 0; i < CATCHUP_RATE; i++) ann.ws.send(JSON.stringify({ t: "catchup", after: 0 }));
    await ann.until((m) => m.filter((x) => x.t === "ev").length === CATCHUP_RATE * base, "every catch-up page");
    for (let i = 1; i <= RATE_LIMIT; i++) ann.post(`c${i}`, `m${i}`);
    await ann.until((m) => m.filter((x) => x.t === "ack").length === RATE_LIMIT, `${RATE_LIMIT} acks`);
    await sleep(50);
    expect(ann.closed()).toBeNull();
    expect(ann.acks().every((a) => a.t === "ack" && a.outcome === "applied")).toBe(true);
  });

  it(`answers catch-up request ${CATCHUP_RATE + 1} in one window with catchup_rate_limited and no page, keeping the socket (issue #12)`, async () => {
    await seed("r-cu-limit", 3);
    const ann = await connect("r-cu-limit", ANN, 3);
    for (let i = 0; i < CATCHUP_RATE; i++) ann.ws.send(JSON.stringify({ t: "catchup", after: 0 }));
    await ann.until((m) => m.filter((x) => x.t === "ev").length === CATCHUP_RATE * 3, "every allowed page");
    ann.ws.send(JSON.stringify({ t: "catchup", after: 0 }));
    await ann.until((m) => m.some((x) => x.t === "err"), "an error frame");
    await sleep(50);
    expect(ann.inbox.filter((x) => x.t === "err")).toEqual([{ t: "err", code: "catchup_rate_limited" }]);
    expect(ann.events()).toHaveLength(CATCHUP_RATE * 3);
    expect(ann.closed()).toBeNull();
  });

  it(`pages catch-up ${CATCHUP_PAGE} events per round, continuing from the last seq with no gaps or duplicates`, async () => {
    const total = 2 * CATCHUP_PAGE + 5;
    await seed("r-page", total);
    const ann = await connect("r-page", ANN, 0);
    await ann.until((m) => m.some((x) => x.t === "more"), "first page");
    expect(ann.events().map((e) => e.ev.seq)).toEqual(range(1, CATCHUP_PAGE));
    expect(ann.inbox.at(-1)).toEqual({ t: "more", after: CATCHUP_PAGE, until: total });
    const bob = await connect("r-page", BOB, total);
    bob.post("live", "live one");
    await ann.until((m) => m.some((x) => x.t === "ev" && x.ev.seq === total + 1), "the live event");
    ann.ws.send(JSON.stringify({ t: "catchup", after: CATCHUP_PAGE }));
    await ann.until((m) => m.filter((x) => x.t === "more").length === 2, "second page");
    ann.ws.send(JSON.stringify({ t: "catchup", after: 2 * CATCHUP_PAGE }));
    await ann.until((m) => m.filter((x) => x.t === "ev").length === total + 1, "last page");
    await sleep(50);
    expect(ann.events().map((e) => e.ev.seq).sort((a, b) => a - b)).toEqual(range(1, total + 1));
    expect(ann.inbox.filter((m) => m.t === "more")).toEqual([
      { t: "more", after: CATCHUP_PAGE, until: total },
      { t: "more", after: 2 * CATCHUP_PAGE, until: total },
    ]);
    for (const e of ann.events()) expect(e.attach?.text).toBe(e.ev.seq <= total ? `m-${e.ev.seq}` : "live one");
  });

  it("fetches catch-up message text with a query count that does not grow with the number of messages", async () => {
    await seed("r-q3", 3);
    await seed("r-q30", 30);
    const sqlProto = await runInDurableObject(stubFor("r-qproto"), (_i, state) => Object.getPrototypeOf(state.storage.sql) as SqlStorage);
    const exec = sqlProto.exec;
    const queriesDuringConnect = async (room: string) => {
      let n = 0;
      sqlProto.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage["exec"]>) { n++; return exec.apply(this, args); } as SqlStorage["exec"];
      try { await connect(room, ANN); } finally { sqlProto.exec = exec; }
      return n;
    };
    const n3 = await queriesDuringConnect("r-q3");
    const n30 = await queriesDuringConnect("r-q30");
    expect(n3).toBeGreaterThan(0);
    expect(n30).toBe(n3);
  });
});

describe("RoomDO membership", () => {
  it("refuses to create a room under a name other than its own, or under anything but a minted room id", async () => {
    const outcome = await stubFor("r-named").create(rid("r-other"), ANN).then(() => "created", () => "refused");
    expect(outcome).toBe("refused");
    const slug = env.ROOM.getByName("jane-doe-review") as DurableObjectStub<RoomDO>;
    expect(await slug.create("jane-doe-review", ANN).then(() => "created", () => "refused")).toBe("refused");
    expect(await runInDurableObject(slug, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events").one().n)).toBe(0);
  });

  it("creates a room once, even when two creates race", async () => {
    const results = await Promise.all([stubFor("r-race").create(rid("r-race"), ANN), stubFor("r-race").create(rid("r-race"), BOB)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const kinds = await runInDurableObject(stubFor("r-race"), (_i, state) =>
      state.storage.sql.exec<{ kind: string }>("SELECT kind FROM events ORDER BY seq").toArray().map((r) => r.kind));
    expect(kinds).toEqual(["room.created", "member.joined"]);
  });

  it("refuses a connection from a non-member or to an uncreated room, even past the Worker gate", async () => {
    await setup("r-gate", ANN);
    for (const [room, who] of [["r-gate", BOB], ["r-never", ANN]] as const) {
      const res = await stubFor(room).fetch(`https://wf-app/rooms/${rid(room)}/ws`, { headers: { Upgrade: "websocket", "x-wf-principal": who, "x-wf-room": rid(room) } });
      expect(res.status).toBe(403);
    }
  });

  it("logs a reset WorkspaceDO sends once, even when it lands after the member has left (issue #110)", async () => {
    const base = await setup("r-reset", ANN, BOB);
    const ann = await connect("r-reset", ANN, base);
    ann.cmd("c1", "member.remove", { member: BOB });
    await ann.until((m) => m.some((x) => x.t === "ack"), "remove ack");
    const stub = stubFor("r-reset");
    const resets = () => runInDurableObject(stub, (_i, st) =>
      st.storage.sql.exec<{ body: string }>("SELECT body FROM events WHERE kind = 'member.passkeys_reset'").toArray().map((e) => JSON.parse(e.body)));
    await stub.passkeysChanged(BOB, 2, { removed: 2 });
    await stub.passkeysChanged(BOB, 2, { removed: 2 });
    expect(await resets()).toEqual([{ member: BOB, method: "code", removed: 2 }]);
    // A plain notice for someone no longer here changes nothing.
    await stub.passkeysChanged(BOB, 3, null);
    expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ gen: number }>("SELECT gen FROM passkey_gens WHERE actor = ?", BOB).toArray())).toEqual([]);
    ann.ws.close();
  });

  it("answers a plain GET the way it would answer the handshake: 426 only for a member, 403 for a non-member or an uncreated room (issue #24)", async () => {
    await setup("r-probe", ANN);
    const probe = (room: string, who: string) =>
      stubFor(room).fetch(`https://wf-app/rooms/${rid(room)}/ws`, { headers: { "x-wf-principal": who, "x-wf-room": rid(room) } }).then((r) => r.status);
    expect([await probe("r-probe", ANN), await probe("r-probe", BOB), await probe("r-probe-never", ANN)]).toEqual([426, 403, 403]);
  });

  it("lets the creator add and remove members, logged with the creator as actor, and cuts a removed member off", async () => {
    const base = await setup("r-members", ANN);
    const ann = await connect("r-members", ANN, base);
    ann.cmd("c1", "member.add", { member: BOB });
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 1, "add ack");
    expect(await workspace().isMember(rid("r-members"), BOB)).toBe(true);

    const bob = await connect("r-members", BOB, base + 1);
    bob.cmd("c2", "member.add", { member: CAROL });
    await bob.until((m) => m.some((x) => x.t === "ack"), "bob's ack");
    ann.cmd("c3", "member.remove", { member: BOB });
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 2, "remove ack");
    expect(await workspace().isMember(rid("r-members"), BOB)).toBe(false);

    const deadline = Date.now() + 3000;
    while (bob.closed() === null && Date.now() < deadline) await sleep(10);
    expect(bob.closed()?.code).toBe(1008);
    expect(ann.events().map((e) => [e.ev.kind, e.ev.actor, e.ev.subject, JSON.parse(e.ev.body)])).toEqual([
      ["member.joined", ANN, BOB, { member: BOB }],
      ["command.rejected", BOB, "command:c2", { command_id: "c2", reason: "not_creator" }],
      ["member.left", ANN, BOB, { member: BOB }],
    ]);
    const res = await ann.stub.fetch(`https://wf-app/rooms/${rid("r-members")}/ws`, { headers: { Upgrade: "websocket", "x-wf-principal": BOB, "x-wf-room": rid("r-members") } });
    expect(res.status).toBe(403);
  });

  it("rejects malformed, duplicate, absent and creator targets without logging the client's text", async () => {
    const base = await setup("r-targets", ANN);
    const ann = await connect("r-targets", ANN, base);
    ann.cmd("c1", "member.add", { member: "user:dana@example.test" });
    ann.cmd("c2", "member.add", { member: ANN });
    ann.cmd("c3", "member.remove", { member: CAROL });
    ann.cmd("c4", "member.remove", { member: ANN });
    await ann.until((m) => m.filter((x) => x.t === "ack").length === 4, "four acks");
    expect(ann.acks().map((a) => a.t === "ack" && [a.command_id, a.outcome, a.reason])).toEqual([
      ["c1", "rejected", "bad_member"], ["c2", "rejected", "already_member"],
      ["c3", "rejected", "no_such_member"], ["c4", "rejected", "is_creator"],
    ]);
    expect(ann.events().some((e) => e.ev.body.includes("dana"))).toBe(false);
  });

  it("refuses commands, replays and catch-up from a removed principal's lingering socket, closing it and writing nothing", async () => {
    const base = await setup("r-late", ANN, BOB);
    const ann = await connect("r-late", ANN, base);
    ann.cmd("c1", "member.remove", { member: BOB });
    await ann.until((m) => m.some((x) => x.t === "ack"), "remove ack");
    const sent: string[] = [];
    const closes: number[] = [];
    const late = { deserializeAttachment: () => ({ principal: BOB, until: base + 1 }), send: (s: string) => sent.push(s),
      close: (code: number) => closes.push(code) } as unknown as WebSocket;
    const post = (command_id: string) => JSON.stringify({ t: "cmd", command_id, cmd: { kind: "message.post", subject: "room:r-late", body: { text: "still here?" } } });
    for (const frame of [post("c2"), post("c1"), JSON.stringify({ t: "catchup", after: 0 }), "{not json"]) {
      await runInDurableObject(ann.stub, (room) => room.webSocketMessage(late, frame));
    }
    expect(sent.map((s) => JSON.parse(s) as ServerMsg)).toEqual(Array(4).fill({ t: "err", code: "not_member" }));
    expect(closes).toEqual([1008, 1008, 1008, 1008]);
    expect(await counts(ann.stub)).toEqual({ events: base + 1, commands: 2 }); // setup-0 and c1, both ANN's
  });

  it("answers a reused command_id only for the principal and command that first used it", async () => {
    const base = await setup("r-owner", ANN, BOB);
    const ann = await connect("r-owner", ANN, base);
    const bob = await connect("r-owner", BOB, base);
    bob.post("rm-1", "taking ann's next id");
    await bob.until((m) => m.some((x) => x.t === "ack"), "bob's ack");
    ann.cmd("rm-1", "member.remove", { member: BOB });
    ann.post("dup", "one");
    ann.post("dup", "two");
    await ann.until((m) => m.filter((x) => x.t !== "ev").length === 3, "three replies");
    expect(ann.inbox.filter((m) => m.t !== "ev")).toEqual([
      { t: "err", code: "command_id_taken", command_id: "rm-1" },
      { t: "ack", command_id: "dup", outcome: "applied", seqs: [base + 2] },
      { t: "err", code: "command_id_taken", command_id: "dup" },
    ]);
    expect(await workspace().isMember(rid("r-owner"), BOB)).toBe(true);
    expect(bob.closed()).toBeNull();
  });

  it("closes, and sends nothing to, a socket whose principal is no longer a member at the next broadcast", async () => {
    const base = await setup("r-stray", ANN, BOB);
    const ann = await connect("r-stray", ANN, base);
    const bob = await connect("r-stray", BOB, base);
    // What a DO reset between committing member.left and closing that member's sockets would leave behind.
    await runInDurableObject(ann.stub, (_i, state) => { state.storage.sql.exec("DELETE FROM members WHERE principal = ?", BOB); });
    ann.post("c1", "after removal");
    await ann.until((m) => m.some((x) => x.t === "ack"), "ann's ack");
    const deadline = Date.now() + 3000;
    while (bob.closed() === null && Date.now() < deadline) await sleep(10);
    expect(bob.closed()?.code).toBe(1008);
    expect(bob.events()).toEqual([]);
  });

  it("re-pushes the member set to the gate index when its alarm fires", async () => {
    await setup("r-resync", ANN);
    await runInDurableObject(workspace(), (_i, state) => {
      state.storage.sql.exec("DELETE FROM room_members WHERE room = ?", rid("r-resync"));
      state.storage.sql.exec("DELETE FROM rooms WHERE room = ?", rid("r-resync"));
    });
    expect(await workspace().isMember(rid("r-resync"), ANN)).toBe(false);
    expect(await runDurableObjectAlarm(stubFor("r-resync"))).toBe(true);
    expect(await workspace().isMember(rid("r-resync"), ANN)).toBe(true);
  });
});

describe("WorkspaceDO", () => {
  it("ignores a member-set push older than the one it holds or than a revoke", async () => {
    const ws = workspace();
    await ws.syncRoom("w-order", 5, [ANN, BOB]);
    await ws.syncRoom("w-order", 4, [ANN]);
    expect(await ws.isMember("w-order", BOB)).toBe(true);
    await ws.syncRoom("w-order", 6, [ANN]);
    expect(await ws.isMember("w-order", BOB)).toBe(false);
    await ws.syncRoom("w-order", 7, [ANN, BOB]);
    await ws.revoke("w-order", BOB, 9);
    await ws.syncRoom("w-order", 8, [ANN, BOB]);
    expect(await ws.isMember("w-order", BOB)).toBe(false);
  });

  it("applies a push at the seq a revoke reserved, so a removal that never committed can't lock members out", async () => {
    const ws = workspace();
    await ws.syncRoom("w-reserved", 3, [ANN, BOB]);
    await ws.revoke("w-reserved", BOB, 4);
    await ws.syncRoom("w-reserved", 4, [ANN, BOB, CAROL]);
    expect([await ws.isMember("w-reserved", BOB), await ws.isMember("w-reserved", CAROL)]).toEqual([true, true]);
  });
});

describe("RoomDO create retries (issue #18)", () => {
  it("treats a repeat create by the same creator as success, and still refuses a different creator", async () => {
    const stub = stubFor("r-retry");
    expect(await stub.create(rid("r-retry"), ANN, "Weekly")).toBe(true);
    expect(await stub.create(rid("r-retry"), ANN, "Weekly")).toBe(true);
    expect(await stub.create(rid("r-retry"), BOB, "Weekly")).toBe(false);
    expect(await stub.create(rid("r-retry"), ANN, "Other")).toBe(false);
    expect(await counts(stub)).toEqual({ events: 2, commands: 0 });
  });
});

// Agent commands (issue #34). An agent's socket becomes agent:<id> by signing the room's challenge (issue #35, connectAgent).
// Each agent signs {room_id, command_id, cmd_digest, grant_id, grant_rev} with its own key.
const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = "d".repeat(64);
const FRIDAY = friday();
/** The first body the Friday fixture sends for `kind`, so these tests accept exactly what the replay will send. */
const fixtureBody = (kind: string) => FRIDAY.steps.find((st) => st.cmd.kind === kind)!.cmd.body;
/** A run.pause body. The fixture sends none: its runs pause by asking a decision (issue #83). */
const PAUSE = { reason: "awaiting_input" };

interface AgentKey { id: string; key_id: string; public_key: string; privateKey: CryptoKey }
type GrantRef = { id: string; rev: number };
type Conn = Awaited<ReturnType<typeof connect>>;

async function newAgent(id: string): Promise<AgentKey> {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  return { id, key_id: `${id.slice(6)}-k1`, public_key: b64url(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer), privateKey: kp.privateKey };
}

/** Admits `agent` to `room` for `sponsor` and grants it `actions` for `ttl` ms. */
async function enroll(room: string, sponsor: string, agent: AgentKey, actions: string[] = [...AGENT_COMMANDS], ttl = 60_000): Promise<GrantRef> {
  expect(await stubFor(room).addAgent(sponsor, { id: agent.id, key_id: agent.key_id, public_key: agent.public_key })).toEqual({ ok: true });
  const issued = await stubFor(room).grant(sponsor, { principal: agent.id, actions, expires_at: Date.now() + ttl });
  if (!issued.ok) throw new Error(`grant refused: ${issued.reason}`);
  return issued.grant;
}

/** Sends a command the way an AgentDO will: signed by `key` (default the agent's) for room `signRoom` (default this one). */
async function signed(c: Conn, room: string, agent: AgentKey, grant: GrantRef, command_id: string, kind: string, subject: string,
  body: Record<string, unknown>, opts: { key?: CryptoKey; signRoom?: string } = {}) {
  const cmd = { kind, subject, body };
  const cmd_digest = await commandDigest({ command_id, ...cmd });
  const payload = signingPayload({ room_id: opts.signRoom ?? rid(room), command_id, cmd_digest, grant_id: grant.id, grant_rev: grant.rev });
  const sig = b64url(await crypto.subtle.sign("Ed25519", opts.key ?? agent.privateKey, payload));
  c.ws.send(JSON.stringify({ t: "cmd", command_id, cmd, auth: { grant_id: grant.id, grant_rev: grant.rev, sig } }));
}

/** Opens a socket for `agent` the way an in-Worker agent does, by stub with x-wf-agent. It starts pending: the room sends
 *  {t:"challenge",nonce} and nothing else until sign-in. */
async function openAgent(room: string, agent: AgentKey, after = 0) {
  const c = await socket(room, { "x-wf-agent": agent.id }, after);
  await c.until((m) => m.some((x) => x.t === "challenge"), "the challenge");
  return { ...c, nonce: (c.inbox.find((x) => x.t === "challenge") as { nonce: string }).nonce };
}

/** The sign-in frame: {room_id, principal, key_id, nonce, ts} signed by `key` (default the agent's). */
async function signInFrame(room: string, agent: AgentKey, nonce: string, opts: { key?: CryptoKey; ts?: number } = {}) {
  const signin: SignIn = { room_id: rid(room), principal: agent.id, key_id: agent.key_id, nonce, ts: opts.ts ?? Date.now() };
  const sig = b64url(await crypto.subtle.sign("Ed25519", opts.key ?? agent.privateKey, signInPayload(signin)));
  return JSON.stringify({ t: "signin", signin, sig });
}

/** Opens a socket for `agent` and signs in; resolves once the room answers signed_in. */
async function connectAgent(room: string, agent: AgentKey, after = 0) {
  const c = await openAgent(room, agent, after);
  c.ws.send(await signInFrame(room, agent, c.nonce));
  await c.until((m) => m.some((x) => x.t === "signed_in"), "signed_in");
  return c;
}

/** Waits for `n` acks and returns them. */
async function acked(c: Conn, n: number) {
  await c.until((m) => m.filter((x) => x.t === "ack").length >= n, `${n} acks`);
  return c.acks() as Extract<ServerMsg, { t: "ack" }>[];
}

describe("RoomDO agent commands (issue #34)", () => {
  it("applies a signed run.start from an agent holding a live grant, with actor, sponsor and run set by the room", async () => {
    const base = await setup("r-agent-start", ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-agent-start", BOB, rook, ["run.start"]);
    const a = await connectAgent("r-agent-start", rook, base + 2);
    await signed(a, "r-agent-start", rook, grant, "c1", "run.start", `room:${rid("r-agent-start")}`, fixtureBody("run.start"));
    expect(await acked(a, 1)).toEqual([{ t: "ack", command_id: "c1", outcome: "applied", seqs: [base + 3] }]);
    const ev = a.events()[0]!.ev;
    expect(ev).toMatchObject({ kind: "run.started", actor: rook.id, sponsor: BOB, command_id: "c1", tier: "know", cost_micros: null });
    expect(ev.run).toMatch(UUIDV7);
    expect(ev.subject).toBe(`run:${ev.run}`);
    expect(JSON.parse(ev.body)).toEqual(fixtureBody("run.start"));
    // The stored command's signature verifies from its row and the agent's recorded key alone.
    const row = await runInDurableObject(a.stub, (_i, state) => state.storage.sql.exec("SELECT * FROM commands WHERE command_id = 'c1'").one());
    expect(row).toMatchObject({ actor: rook.id, key_id: rook.key_id, grant_id: grant.id, grant_rev: 1, outcome: "applied" });
    expect(await verifyCommandSig(fromB64url(rook.public_key), rid("r-agent-start"), CommandRow.parse(row))).toBe(true);
  });

  const refusals: [string, string, (room: string, rook: AgentKey, grant: GrantRef) => Promise<{ grant?: GrantRef; key?: CryptoKey }>][] = [
    ["a bad signature", "bad_signature", async () => ({ key: (await newAgent("agent:forger")).privateKey })],
    ["an expired grant", "expired", async (room, _r, grant) => {
      await runInDurableObject(stubFor(room), (_i, state) => { state.storage.sql.exec("UPDATE grants SET expires_at = ? WHERE id = ?", Date.now() - 1, grant.id); });
      return {};
    }],
    ["a revoked grant", "revoked", async (room, _r, grant) => { expect(await stubFor(room).revokeGrant(BOB, grant.id)).toBe(true); return {}; }],
    ["a grant for another room", "no_grant", async (room, rook) => {
      await setup(`${room}-other`, ANN, BOB);
      return { grant: await enroll(`${room}-other`, BOB, rook, ["run.start"]) };
    }],
    ["an action the grant doesn't cover", "action_not_granted", async (room, rook) => {
      const issued = await stubFor(room).grant(BOB, { principal: rook.id, actions: ["model.call"], expires_at: Date.now() + 60_000 });
      if (!issued.ok) throw new Error(issued.reason);
      return { grant: issued.grant };
    }],
  ];
  it.each(refusals)("rejects run.start signed under %s as %s, logging command.rejected and no run event", async (label, reason, arrange) => {
    const room = `r-agent-${reason}`;
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook, ["run.start"]);
    const { grant: used = grant, key } = await arrange(room, rook, grant);
    // arrange may issue or revoke a grant, which appends an event; start after whatever it wrote.
    const head = (await counts(stubFor(room))).events;
    const a = await connectAgent(room, rook, head);
    await signed(a, room, rook, used, "c1", "run.start", `room:${rid(room)}`, fixtureBody("run.start"), key ? { key } : {});
    expect(await acked(a, 1), label).toEqual([{ t: "ack", command_id: "c1", outcome: "rejected", reason, seqs: [head + 1] }]);
    expect(a.events().map((e) => [e.ev.kind, e.ev.actor, JSON.parse(e.ev.body)])).toEqual([["command.rejected", rook.id, { command_id: "c1", reason }]]);
    const kinds = await runInDurableObject(a.stub, (_i, state) => state.storage.sql.exec<{ kind: string }>("SELECT kind FROM events").toArray().map((r) => r.kind));
    expect(kinds.filter((k) => k.startsWith("run."))).toEqual([]);
  });

  it("rejects run.start from a user principal as agent_only", async () => {
    const base = await setup("r-agent-user", ANN, BOB);
    const bob = await connect("r-agent-user", BOB, base);
    bob.cmd("c1", "run.start", fixtureBody("run.start"));
    expect(await acked(bob, 1)).toEqual([{ t: "ack", command_id: "c1", outcome: "rejected", reason: "agent_only", seqs: [base + 1] }]);
    expect(bob.events().map((e) => e.ev.kind)).toEqual(["command.rejected"]);
  });

  it("puts model.call's cost in the event's cost_micros column, on the agent's run", async () => {
    const base = await setup("r-agent-cost", ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-agent-cost", BOB, rook);
    const a = await connectAgent("r-agent-cost", rook, base + 2);
    await signed(a, "r-agent-cost", rook, grant, "c1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, 1);
    const run = a.events()[0]!.ev.run!;
    await signed(a, "r-agent-cost", rook, grant, "c2", "model.call", `run:${run}`, { model: "workers-ai/default", tokens: 4600, cost_micros: 230_000 });
    expect((await acked(a, 2))[1]).toMatchObject({ outcome: "applied" });
    expect(a.events()[1]!.ev).toMatchObject({ kind: "run.model_called", run, subject: `run:${run}`, sponsor: BOB, cost_micros: 230_000, tier: "routine" });
    const stored = await runInDurableObject(a.stub, (_i, state) => state.storage.sql.exec<{ cost_micros: number }>("SELECT cost_micros FROM events WHERE command_id = 'c2'").one().cost_micros);
    expect(stored).toBe(230_000);
  });

  it("applies every agent command kind with the Friday fixture's bodies, walking a run through pause, resume and finish", async () => {
    const base = await setup("r-agent-kinds", ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-agent-kinds", BOB, rook);
    const a = await connectAgent("r-agent-kinds", rook, base + 2);
    const send = (id: string, kind: string, subject: string, body: Record<string, unknown>) => signed(a, "r-agent-kinds", rook, grant, id, kind, subject, body);
    await send("s1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, 1);
    const run = a.events()[0]!.ev.run!;
    const ask = FRIDAY.steps.find((st) => st.cmd.kind === "decision.request")!;
    const decision = { ...ask.cmd.body, payload: ask.payload,
      payload_digest: await decisionDigest({ room: rid("r-agent-kinds"), action: ask.cmd.body["action"] as string, subject: `run:${run}`, payload: ask.payload! }) };
    const steps: [string, Record<string, unknown>][] = [
      ["tool.call", fixtureBody("tool.call")], ["tool.return", fixtureBody("tool.return")], ["model.call", fixtureBody("model.call")],
      ["output.emit", fixtureBody("output.emit")], ["run.pause", PAUSE], ["run.resume", {}], ["decision.request", decision], ["run.finish", {}],
    ];
    for (const [i, [kind, body]] of steps.entries()) await send(`s${i + 2}`, kind, `run:${run}`, body);
    await send("t1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, steps.length + 2);
    const second = a.events().at(-1)!.ev.run!;
    await send("t2", "run.stop", `run:${second}`, { reason: "requested" });
    const acks = await acked(a, steps.length + 3);
    expect(acks.filter((x) => x.outcome !== "applied")).toEqual([]);
    expect(a.events().map((e) => [e.ev.kind, e.ev.run, e.ev.tier])).toEqual([
      ["run.started", run, "know"], ["run.tool_called", run, "routine"], ["run.tool_returned", run, "routine"],
      ["run.model_called", run, "routine"], ["run.output", run, "know"], ["run.paused", run, "know"], ["run.resumed", run, "routine"],
      ["decision.requested", run, "decide"], ["decision.resolved", run, "know"], ["run.finished", run, "know"],
      ["run.started", second, "know"], ["run.stopped", second, "know"],
    ]);
    // The request paused the run; finishing it withdrew the decision (issue #83).
    expect(a.events()[7]!.ev.subject).toBe("decision:s8");
    expect(JSON.parse(a.events()[8]!.ev.body)).toMatchObject({ decision: "s8", outcome: "withdrawn" });
    expect(a.events().every((e) => e.ev.actor === rook.id && e.ev.sponsor === BOB)).toBe(true);
  });

  it("refuses a command naming another agent's run, an ended run, a disallowed step, or a bad body", async () => {
    const base = await setup("r-agent-runs", ANN, BOB);
    const rook = await newAgent("agent:rook");
    const wren = await newAgent("agent:wren");
    const rookGrant = await enroll("r-agent-runs", BOB, rook);
    const wrenGrant = await enroll("r-agent-runs", ANN, wren);
    const r = await connectAgent("r-agent-runs", rook, base + 4);
    const w = await connectAgent("r-agent-runs", wren, base + 4);
    await signed(r, "r-agent-runs", rook, rookGrant, "r1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(r, 1);
    const run = r.events()[0]!.ev.run!;
    await signed(w, "r-agent-runs", wren, wrenGrant, "w1", "model.call", `run:${run}`, fixtureBody("model.call"));
    await signed(r, "r-agent-runs", rook, rookGrant, "r2", "run.resume", `run:${run}`, {});
    await signed(r, "r-agent-runs", rook, rookGrant, "r3", "tool.call", `run:${run}`, { tool: "read", target: "a note to the team about it", args_digest: DIGEST });
    await signed(r, "r-agent-runs", rook, rookGrant, "r4", "run.finish", `run:${run}`, {});
    await signed(r, "r-agent-runs", rook, rookGrant, "r5", "tool.call", `run:${run}`, fixtureBody("tool.call"));
    await acked(w, 1);
    const acks = await acked(r, 5);
    expect([w.acks()[0]!, ...acks.slice(1)].map((x) => [x.command_id, x.outcome, x.reason])).toEqual([
      ["w1", "rejected", "no_such_run"], ["r2", "rejected", "bad_run_state"], ["r3", "rejected", "bad_body"],
      ["r4", "applied", undefined], ["r5", "rejected", "bad_run_state"],
    ]);
    const bodies = await runInDurableObject(r.stub, (_i, state) => state.storage.sql.exec<{ body: string }>("SELECT body FROM events").toArray().map((e) => e.body).join());
    expect(bodies).not.toContain("a note to the team");
  });

  it("refuses every non-agent kind from an agent, so an agent can't post, add or remove members unsigned (PR #41 review)", async () => {
    const base = await setup("r-agent-userkinds", ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-agent-userkinds", BOB, rook);
    const a = await connectAgent("r-agent-userkinds", rook, base + 2);
    a.post("c1", "hello from an agent");
    await signed(a, "r-agent-userkinds", rook, grant, "c2", "message.post", "room:x", { text: "signed hello" });
    a.cmd("c3", "member.remove", { member: BOB });
    const acks = await acked(a, 3);
    expect(acks.map((x) => [x.command_id, x.outcome, x.reason])).toEqual([
      ["c1", "rejected", "not_for_agents"], ["c2", "rejected", "not_for_agents"], ["c3", "rejected", "not_for_agents"],
    ]);
    expect(a.events().map((e) => e.ev.kind)).toEqual(["command.rejected", "command.rejected", "command.rejected"]);
    expect(await runInDurableObject(a.stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages").one().n)).toBe(0);
  });

  it("refuses to admit an agent whose key is a small-order point, and a signature in a non-canonical encoding (PR #41 review)", async () => {
    const base = await setup("r-agent-keys", ANN, BOB);
    const identity = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    // DO RPC .rejects passes spuriously in this vitest; assert the settled outcome instead.
    const outcome = await stubFor("r-agent-keys").addAgent(BOB, { id: "agent:weak", key_id: "weak-k1", public_key: identity })
      .then(() => "ok", () => "threw");
    expect(outcome).toBe("threw");
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-agent-keys", BOB, rook);
    const a = await connectAgent("r-agent-keys", rook, base + 2);
    const cmd = { kind: "run.start", subject: "room:x", body: fixtureBody("run.start") };
    const payload = signingPayload({ room_id: rid("r-agent-keys"), command_id: "c1", cmd_digest: await commandDigest({ command_id: "c1", ...cmd }), grant_id: grant.id, grant_rev: grant.rev });
    const sig = b64url(await crypto.subtle.sign("Ed25519", rook.privateKey, payload));
    // The last of 86 characters carries 2 bits of the signature and 4 unused bits; setting one leaves the bytes alone.
    const alias = sig.slice(0, 85) + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(sig[85]!) | 1];
    a.ws.send(JSON.stringify({ t: "cmd", command_id: "c1", cmd, auth: { grant_id: grant.id, grant_rev: grant.rev, sig: alias } }));
    await a.until((m) => m.some((x) => x.t === "err"), "bad_frame");
    expect(a.inbox.filter((x) => x.t === "err")).toEqual([{ t: "err", code: "bad_frame" }]);
    expect(await counts(a.stub)).toMatchObject({ commands: 1 });
  });

  it("admits an agent only for a member sponsoring it, and lets only that sponsor grant to it or revoke the grant", async () => {
    await setup("r-agent-admit", ANN, BOB);
    const stub = stubFor("r-agent-admit");
    const rook = await newAgent("agent:rook");
    const rec = { id: rook.id, key_id: rook.key_id, public_key: rook.public_key };
    expect(await stub.addAgent(CAROL, rec)).toEqual({ ok: false, reason: "not_member" });
    expect(await stub.addAgent(BOB, rec)).toEqual({ ok: true });
    expect(await stub.addAgent(BOB, rec)).toEqual({ ok: false, reason: "already_member" });
    expect(await stub.grant(ANN, { principal: rook.id, actions: ["run.start"], expires_at: Date.now() + 60_000 })).toEqual({ ok: false, reason: "not_sponsor" });
    expect(await stub.grant(BOB, { principal: rook.id, actions: ["run.start"], expires_at: Date.now() - 1 })).toEqual({ ok: false, reason: "already_expired" });
    const issued = await stub.grant(BOB, { principal: rook.id, actions: ["run.start"], expires_at: Date.now() + 60_000 });
    expect(issued).toMatchObject({ ok: true, grant: { rev: 1 } });
    const id = issued.ok ? issued.grant.id : "";
    expect(await stub.revokeGrant(ANN, id)).toBe(false);
    expect(await stub.revokeGrant(BOB, id)).toBe(true);
    const joined = await runInDurableObject(stub, (_i, state) => state.storage.sql.exec<{ actor: string; subject: string }>(
      "SELECT actor, subject FROM events WHERE kind = 'member.joined' ORDER BY seq DESC LIMIT 1").one());
    expect(joined).toEqual({ actor: BOB, subject: rook.id });
  });

  it("removes a sponsor's agents with the sponsor, revoking their grants and closing their sockets", async () => {
    const base = await setup("r-agent-cascade", ANN, BOB);
    const stub = stubFor("r-agent-cascade");
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-agent-cascade", BOB, rook);
    const second = await stub.grant(BOB, { principal: rook.id, actions: ["run.start"], expires_at: Date.now() + 60_000 });
    const gone = await stub.grant(BOB, { principal: rook.id, actions: ["run.start"], expires_at: Date.now() + 60_000 });
    if (!second.ok || !gone.ok) throw new Error("grant refused");
    expect(await stub.revokeGrant(BOB, gone.grant.id)).toBe(true);
    const a = await connectAgent("r-agent-cascade", rook, base + 5);
    const ann = await connect("r-agent-cascade", ANN, base + 5);
    ann.cmd("c1", "member.remove", { member: BOB });
    await acked(ann, 1);
    // Every member.left first, then one grant.revoked per grant the removal revoked, in issue order; the grant BOB
    // already revoked gets no second event.
    expect(ann.events().map((e) => [e.ev.kind, e.ev.actor, e.ev.subject, e.ev.command_id, JSON.parse(e.ev.body)])).toEqual([
      ["member.left", ANN, BOB, "c1", { member: BOB }], ["member.left", ANN, rook.id, "c1", { member: rook.id }],
      ["grant.revoked", ANN, `grant:${grant.id}`, "c1", { grant: grant.id, rev: 1 }],
      ["grant.revoked", ANN, `grant:${second.grant.id}`, "c1", { grant: second.grant.id, rev: 1 }],
    ]);
    const deadline = Date.now() + 3000;
    while (a.closed() === null && Date.now() < deadline) await sleep(10);
    expect(a.closed()?.code).toBe(1008);
    const live = await runInDurableObject(ann.stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM grants WHERE revoked_at IS NULL").one().n);
    expect(live).toBe(0);
    const res = await ann.stub.fetch(`https://wf-app/rooms/${rid("r-agent-cascade")}/ws`, { headers: { Upgrade: "websocket", "x-wf-agent": rook.id, "x-wf-room": rid("r-agent-cascade") } });
    expect(res.status).toBe(403);
  });

  it("stops the running and paused runs of a removed sponsor's agent, after the member.left and grant.revoked events (issue #42)", async () => {
    const room = "r-agent-leave-runs";
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook);
    const a = await connectAgent(room, rook, base + 2);
    await signed(a, room, rook, grant, "s1", "run.start", "room:x", fixtureBody("run.start"));
    await signed(a, room, rook, grant, "s2", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, 2);
    const [running, paused] = a.events().map((e) => e.ev.run!);
    await signed(a, room, rook, grant, "s3", "run.pause", `run:${paused}`, PAUSE);
    expect((await acked(a, 3)).map((x) => x.outcome)).toEqual(["applied", "applied", "applied"]);
    const ann = await connect(room, ANN, base + 5);
    ann.cmd("c1", "member.remove", { member: BOB });
    expect((await acked(ann, 1))[0]!.seqs).toEqual([base + 6, base + 7, base + 8, base + 9, base + 10]);
    expect(ann.events().map((e) => [e.ev.kind, e.ev.actor, e.ev.sponsor, e.ev.run, e.ev.subject, e.ev.command_id, JSON.parse(e.ev.body)])).toEqual([
      ["member.left", ANN, null, null, BOB, "c1", { member: BOB }],
      ["member.left", ANN, null, null, rook.id, "c1", { member: rook.id }],
      ["grant.revoked", ANN, null, null, `grant:${grant.id}`, "c1", { grant: grant.id, rev: 1 }],
      ["run.stopped", ANN, BOB, running, `run:${running}`, "c1", { reason: "member_left" }],
      ["run.stopped", ANN, BOB, paused, `run:${paused}`, "c1", { reason: "member_left" }],
    ]);
    const states = await runInDurableObject(ann.stub, (_i, state) => state.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM runs ORDER BY rowid").toArray());
    expect(states).toEqual([{ id: running, state: "stopped" }, { id: paused, state: "stopped" }]);
  });

  it("rejects a re-admitted, re-granted agent's command on a run it had open when removed, as bad_run_state (issue #42)", async () => {
    const room = "r-agent-readmit";
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const first = await enroll(room, BOB, rook);
    const a = await connectAgent(room, rook, base + 2);
    await signed(a, room, rook, first, "s1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, 1);
    const run = a.events()[0]!.ev.run!;
    const ann = await connect(room, ANN, base + 3);
    ann.cmd("c1", "member.remove", { member: rook.id });
    const [left] = await acked(ann, 1);
    const again = await enroll(room, BOB, rook);
    const b = await connectAgent(room, rook, left!.seqs.at(-1)! + 1);
    await signed(b, room, rook, again, "s2", "model.call", `run:${run}`, fixtureBody("model.call"));
    expect((await acked(b, 1)).map((x) => [x.command_id, x.outcome, x.reason])).toEqual([["s2", "rejected", "bad_run_state"]]);
    expect(ann.events().filter((e) => e.ev.command_id === "c1").map((e) => [e.ev.kind, e.ev.run])).toEqual([["member.left", null], ["grant.revoked", null], ["run.stopped", run]]);
  });
});

type AgentConn = Awaited<ReturnType<typeof openAgent>>;

/** The attachments of `stub`'s open sockets. */
const attachments = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, state) => state.getWebSockets().map((w) => w.deserializeAttachment() as Record<string, unknown>));

async function closedWith(c: { closed: () => { code: number } | null }) {
  const deadline = Date.now() + 3000;
  while (c.closed() === null && Date.now() < deadline) await sleep(10);
  return c.closed()?.code;
}

describe("RoomDO R2 anchors and verify (issue #51)", () => {
  /** Runs the room's alarm as if the anchor were due (runDurableObjectAlarm doesn't advance the clock). */
  async function anchorNow(stub: DurableObjectStub<RoomDO>) {
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('anchor_due', '0')"); });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
  }
  const anchors = async (room: string) => {
    const listed = await env.ANCHORS.list({ prefix: `anchors/${rid(room)}/` });
    return Promise.all(listed.objects.map(async (o) => ({ key: o.key, body: await (await env.ANCHORS.get(o.key))!.json() })));
  };
  const head = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, st) =>
    st.storage.sql.exec<{ epoch: number; seq: number; hash: string }>("SELECT epoch, seq, hash FROM events ORDER BY seq DESC LIMIT 1").one());

  /** A room with messages and two applied agent commands, anchored at its head. */
  async function anchoredRoom(room: string) {
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook, ["run.start"]);
    const a = await connectAgent(room, rook, base + 2);
    await signed(a, room, rook, grant, "c1", "run.start", `room:${rid(room)}`, fixtureBody("run.start"));
    await signed(a, room, rook, grant, "c2", "run.start", `room:${rid(room)}`, fixtureBody("run.start"));
    await acked(a, 2);
    const ann = await connect(room, ANN, Number.MAX_SAFE_INTEGER);
    ann.post("m1", "hello");
    await acked(ann, 1);
    await anchorNow(stubFor(room));
    return stubFor(room);
  }

  it("writes the head to R2 when the anchor is due, once per head, under a key with its epoch and seq", async () => {
    const stub = await anchoredRoom("r-anchor");
    const h = await head(stub);
    const written = await anchors("r-anchor");
    expect(written).toEqual([{ key: expect.stringContaining(`/0-${h.seq}.json`), body: { room_id: rid("r-anchor"), ...h } }]);
    // Anchored at the head: nothing stays scheduled until the next append.
    expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec("SELECT v FROM meta WHERE k = 'anchor_due'").toArray())).toEqual([]);
  });

  it("verifies an untouched room clean against its latest anchor, with every applied agent command's sig", async () => {
    const stub = await anchoredRoom("r-verify");
    const h = await head(stub);
    expect(await stub.verify()).toEqual({ ok: true, head: h, anchor: h, commands: { checked: 2, verified: 2, failed: [] } });
  });

  it("reports the first tampered event row by seq and field", async () => {
    const stub = await anchoredRoom("r-verify-row");
    const target = await runInDurableObject(stub, (_i, st) => {
      const row = st.storage.sql.exec<{ seq: number }>("SELECT seq FROM events WHERE kind = 'message.posted'").one();
      st.storage.sql.exec("UPDATE events SET actor = ? WHERE seq = ?", BOB, row.seq);
      return row.seq;
    });
    const out = await stub.verify();
    expect(out.ok).toBe(false);
    expect(out.break).toMatchObject({ seq: target, field: "hash" });
  });

  it("names a stored agent command whose sig no longer verifies", async () => {
    const stub = await anchoredRoom("r-verify-sig");
    await runInDurableObject(stub, (_i, st) => {
      const sig = st.storage.sql.exec<{ sig: string }>("SELECT sig FROM commands WHERE command_id = 'c2'").one().sig;
      st.storage.sql.exec("UPDATE commands SET sig = ? WHERE command_id = 'c2'", (sig[0] === "A" ? "B" : "A") + sig.slice(1));
    });
    const out = await stub.verify();
    expect(out.commands).toEqual({ checked: 2, verified: 1, failed: ["c2"] });
    expect(out.ok).toBe(false);
  });

  it("retries a failed R2 write on the next alarm without holding appends", async () => {
    const room = "r-anchor-retry";
    await setup(room, ANN);
    const stub = stubFor(room);
    await runInDurableObject(stub, (inst: RoomDO) => {
      const real = inst.anchors;
      inst.anchors = { put: async () => { inst.anchors = real; throw new Error("r2 down"); } } as unknown as R2Bucket;
    });
    await anchorNow(stub);
    expect(await anchors(room)).toEqual([]);
    const ann = await connect(room, ANN, Number.MAX_SAFE_INTEGER);
    ann.post("m1", "still appending");
    await acked(ann, 1);
    const due = await runInDurableObject(stub, (_i, st) => Number(st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'anchor_due'").one().v));
    expect(due).toBeGreaterThan(Date.now());
    await anchorNow(stub);
    expect((await anchors(room)).map((a) => (a.body as { seq: number }).seq)).toEqual([(await head(stub)).seq]);
  });
});

describe("RoomDO member stop (issue #50)", () => {
  it("lets any member stop a running run: one run.stopped with the member as actor and the run's sponsor", async () => {
    const room = "r-member-stop";
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook, ["run.start", "run.finish"]);
    const a = await connectAgent(room, rook, base + 2);
    await signed(a, room, rook, grant, "c1", "run.start", `room:${rid(room)}`, fixtureBody("run.start"));
    await signed(a, room, rook, grant, "c2", "run.start", `room:${rid(room)}`, fixtureBody("run.start"));
    await acked(a, 2);
    const [running, done] = a.events().filter((m) => m.ev.kind === "run.started").map((m) => m.ev.run!);
    await signed(a, room, rook, grant, "c3", "run.finish", `run:${done}`, {});
    await acked(a, 3);

    const ann = await connect(room, ANN, Number.MAX_SAFE_INTEGER);
    const stop = (id: string, run: string, body: Record<string, unknown> = { reason: "stopped_by_member" }) =>
      ann.ws.send(JSON.stringify({ t: "cmd", command_id: id, cmd: { kind: "run.stop", subject: `run:${run}`, body } }));
    stop("s1", running!);
    stop("s2", running!);
    stop("s3", done!);
    stop("s4", "0190a4c0-0000-7000-8000-000000000000");
    stop("s5", running!, { reason: "because I said so" });
    await acked(ann, 5);
    expect(ann.acks().map((x) => [x.command_id, x.outcome, x.reason])).toEqual([
      ["s1", "applied", undefined], ["s2", "rejected", "bad_run_state"], ["s3", "rejected", "bad_run_state"],
      ["s4", "rejected", "no_such_run"], ["s5", "rejected", "bad_body"]]);
    const rows = await runInDurableObject(stubFor(room), (_i, state) => state.storage.sql.exec<EventRow>(
      "SELECT * FROM events WHERE command_id GLOB 's[0-9]' ORDER BY seq").toArray());
    expect(rows.map((e) => e.kind)).toEqual(["run.stopped", "command.rejected", "command.rejected", "command.rejected", "command.rejected"]);
    expect(rows[0]).toMatchObject({ actor: ANN, sponsor: BOB, run: running, subject: `run:${running}`, tier: "know" });
    expect(JSON.parse(rows[0]!.body)).toEqual({ reason: "stopped_by_member" });
    // The agent's run is over: its own next command on it is refused.
    const state = await runInDurableObject(stubFor(room), (_i, st) => st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", running!).one().state);
    expect(state).toBe("stopped");
    // A non-member never gets a socket to send one on.
    const res = await stubFor(room).fetch(`https://wf-app/rooms/${rid(room)}/ws`, { headers: { Upgrade: "websocket", "x-wf-room": rid(room), "x-wf-principal": CAROL } });
    expect(res.status).toBe(403);
  });
});

describe("RoomDO reply text on output.emit (issue #38)", () => {
  it("keeps an output's text only when the body names reply:<command_id> with its digest, and never for another kind", async () => {
    const room = "r-reply-text";
    const base = await setup(room, ANN, BOB);
    const lark = await newAgent("agent:lark");
    const grant = await enroll(room, BOB, lark, ["run.start", "output.emit", "model.call"]);
    const a = await connectAgent(room, lark, base + 2);
    await signed(a, room, lark, grant, "c1", "run.start", `room:${rid(room)}`, fixtureBody("run.start"));
    await acked(a, 1);
    const run = `run:${a.events()[0]!.ev.run}`;
    const text = "Deploys freeze at 4pm.";
    const digest = await sha256Hex(text);
    await signed(a, room, lark, grant, "c2", "output.emit", run, { artifact: "reply:c1", digest, text });
    await signed(a, room, lark, grant, "c3", "output.emit", run, { artifact: "reply:c3", digest: DIGEST, text });
    await signed(a, room, lark, grant, "c4", "model.call", run, { ...fixtureBody("model.call"), text });
    await signed(a, room, lark, grant, "c5", "output.emit", run, { artifact: "reply:c5", digest, text });
    expect((await acked(a, 5)).map((x) => [x.command_id, x.outcome, x.reason])).toEqual([
      ["c1", "applied", undefined], ["c2", "rejected", "bad_body"], ["c3", "rejected", "bad_body"], ["c4", "rejected", "bad_body"], ["c5", "applied", undefined]]);
    const out = a.events().find((m) => m.ev.kind === "run.output")!;
    expect(JSON.parse(out.ev.body)).toEqual({ artifact: "reply:c5", digest });
    expect((out as { attach?: unknown }).attach).toEqual({ text });
    const texts = await runInDurableObject(a.stub, (_i, state) => state.storage.sql.exec("SELECT id, text FROM messages").toArray());
    expect(texts).toEqual([{ id: "c5", text }]);
  });
});

describe("RoomDO agent sign-in (issue #35)", () => {
  it("attaches agent:<id> on a valid sign-in, then sends the catch-up page, including what landed while pending, then applies signed commands", async () => {
    const room = "r-signin";
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook, ["run.start"]);
    const a = await openAgent(room, rook, base);
    const ann = await connect(room, ANN, base + 2);
    ann.post("m1", "while rook is pending");
    await acked(ann, 1);
    await sleep(50);
    expect(a.inbox).toEqual([{ t: "challenge", nonce: a.nonce }]);
    expect(a.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    a.ws.send(await signInFrame(room, rook, a.nonce));
    await a.until((m) => m.filter((x) => x.t === "ev").length === 3, "the catch-up page");
    expect(a.inbox.slice(0, 2)).toEqual([{ t: "challenge", nonce: a.nonce }, { t: "signed_in", principal: rook.id, until: base + 3 }]);
    expect(a.events().map((e) => e.ev.seq)).toEqual([base + 1, base + 2, base + 3]);
    expect(await attachments(a.stub)).toContainEqual({ principal: rook.id, until: base + 3 });
    await signed(a, room, rook, grant, "c1", "run.start", "room:x", fixtureBody("run.start"));
    expect(await acked(a, 1)).toEqual([{ t: "ack", command_id: "c1", outcome: "applied", seqs: [base + 4] }]);
    expect(a.events().map((e) => e.ev.seq)).toEqual([base + 1, base + 2, base + 3, base + 4]);
    expect(a.events().at(-1)!.ev).toMatchObject({ kind: "run.started", actor: rook.id, sponsor: BOB });
  });

  const refusals: [string, string, (room: string, rook: AgentKey, a: AgentConn, grant: GrantRef) => Promise<string>][] = [
    ["the wrong key", "key", async (room, rook, a) => signInFrame(room, rook, a.nonce, { key: (await newAgent("agent:forger")).privateKey })],
    ["a replayed nonce", "replay", async (room, rook) => {
      // A sign-in that already succeeded on another connection, sent again as captured.
      const first = await openAgent(room, rook);
      const frame = await signInFrame(room, rook, first.nonce);
      first.ws.send(frame);
      await first.until((m) => m.some((x) => x.t === "signed_in"), "the first sign-in");
      return frame;
    }],
    ["a nonce from another connection", "other", async (room, rook) => signInFrame(room, rook, (await openAgent(room, rook)).nonce)],
    ["a stale timestamp", "stale", async (room, rook, a) => signInFrame(room, rook, a.nonce, { ts: Date.now() - 61_000 })],
    ["a revoked principal", "revoked", async (room, rook, a) => {
      await runInDurableObject(stubFor(room), (_i, state) => { state.storage.sql.exec("UPDATE agents SET revoked_at = ? WHERE principal = ?", Date.now(), rook.id); });
      return signInFrame(room, rook, a.nonce);
    }],
    ["a frame sent before sign-in", "early", async (room, _r, _a, grant) => {
      const cmd = { kind: "run.start", subject: "room:x", body: fixtureBody("run.start") };
      return JSON.stringify({ t: "cmd", command_id: "c1", cmd, auth: { grant_id: grant.id, grant_rev: grant.rev, sig: "A".repeat(86) } });
    }],
    ["a challenge older than SIGNIN_WINDOW_MS", "expired", async (room, rook, a) => {
      await runInDurableObject(stubFor(room), (_i, state) => {
        for (const w of state.getWebSockets()) {
          const att = w.deserializeAttachment() as { nonce?: string; issued?: number };
          if (att.nonce === a.nonce) w.serializeAttachment({ ...att, issued: Date.now() - SIGNIN_WINDOW_MS - 1 });
        }
      });
      return signInFrame(room, rook, a.nonce);
    }],
  ];
  it.each(refusals)("closes with 1008 and writes nothing on a sign-in with %s", async (label, slug, arrange) => {
    const room = `r-signin-${slug}`;
    await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook, ["run.start"]);
    const a = await openAgent(room, rook);
    const frame = await arrange(room, rook, a, grant);
    const before = await counts(a.stub);
    a.ws.send(frame);
    expect(await closedWith(a), label).toBe(1008);
    expect(a.inbox).toEqual([{ t: "challenge", nonce: a.nonce }]);
    expect(await counts(a.stub)).toEqual(before);
    expect((await attachments(a.stub)).filter((x) => x["principal"] === rook.id && x["nonce"] === undefined).length).toBe(slug === "replay" ? 1 : 0);
  });

  it("consumes the nonce on a socket's first frame whatever its outcome, and voids a sign-in whose verify a second frame overtakes", async () => {
    const room = "r-signin-once";
    await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    await enroll(room, BOB, rook);
    const forger = (await newAgent("agent:forger")).privateKey;
    // Stand-ins for pending sockets, so a second frame is delivered even after the first closed its socket: frames a
    // client sends back to back can both arrive while the first one's verify is awaited.
    const twin = async () => {
      const a = await openAgent(room, rook);
      let att = (await attachments(a.stub)).find((x) => x["nonce"] === a.nonce)!;
      const out = { sent: [] as string[], closes: [] as number[], att: () => att };
      const ws = { deserializeAttachment: () => att, serializeAttachment: (v: Record<string, unknown>) => { att = v; }, send: (s: string) => out.sent.push(s),
        close: (code: number) => out.closes.push(code), readyState: WebSocket.OPEN } as unknown as WebSocket;
      return { ...out, ws, nonce: a.nonce };
    };
    const first = await twin();
    const [forged, valid] = [await signInFrame(room, rook, first.nonce, { key: forger }), await signInFrame(room, rook, first.nonce)];
    await runInDurableObject(stubFor(room), async (r) => { await Promise.all([r.webSocketMessage(first.ws, forged), r.webSocketMessage(first.ws, valid)]); });
    await runInDurableObject(stubFor(room), (r) => r.webSocketMessage(first.ws, valid));
    const second = await twin();
    const ok = await signInFrame(room, rook, second.nonce);
    await runInDurableObject(stubFor(room), async (r) => { await Promise.all([r.webSocketMessage(second.ws, ok), r.webSocketMessage(second.ws, "{}")]); });
    expect([first.sent, first.closes, first.att()["principal"]]).toEqual([[], [1008, 1008, 1008], undefined]);
    expect([second.sent, second.closes, second.att()["principal"]]).toEqual([[], [1008, 1008], undefined]);
  });

  it("refuses an agent principal asserted in x-wf-principal, and an agent socket for a non-member, revoked or unknown agent", async () => {
    const room = "r-signin-header";
    await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const wren = await newAgent("agent:wren");
    await enroll(room, BOB, rook);
    await enroll(room, BOB, wren);
    await runInDurableObject(stubFor(room), (_i, state) => { state.storage.sql.exec("UPDATE agents SET revoked_at = ? WHERE principal = ?", Date.now(), wren.id); });
    const open = (headers: Record<string, string>) => stubFor(room).fetch(`https://wf-app/rooms/${rid(room)}/ws`, { headers: { Upgrade: "websocket", "x-wf-room": rid(room), ...headers } })
      .then((r) => { r.webSocket?.accept(); return r.status; });
    expect([
      await open({ "x-wf-principal": rook.id }),
      await open({ "x-wf-principal": BOB, "x-wf-agent": rook.id }),
      await open({ "x-wf-agent": wren.id }),
      await open({ "x-wf-agent": "agent:nobody" }),
      await open({ "x-wf-agent": BOB }),
    ]).toEqual([401, 401, 403, 403, 401]);
    expect(await attachments(stubFor(room))).toEqual([]);
  });

  it("completes a sign-in after the room hibernates between the challenge and the signed reply", async () => {
    const room = "r-signin-hibernate";
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook, ["run.start"]);
    const a = await openAgent(room, rook, base);
    await evictDurableObject(a.stub); // hibernates the socket: the room's memory is gone, the attachment stays
    a.ws.send(await signInFrame(room, rook, a.nonce));
    await a.until((m) => m.filter((x) => x.t === "ev").length === 2, "the catch-up page");
    expect(a.inbox.slice(0, 2)).toEqual([{ t: "challenge", nonce: a.nonce }, { t: "signed_in", principal: rook.id, until: base + 2 }]);
    await signed(a, room, rook, grant, "c1", "run.start", "room:x", fixtureBody("run.start"));
    expect(await acked(a, 1)).toEqual([{ t: "ack", command_id: "c1", outcome: "applied", seqs: [base + 3] }]);
  });
});

describe("RoomDO grant events (issue #40)", () => {
  const lastEvent = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<EventRow>("SELECT * FROM events ORDER BY seq DESC LIMIT 1").one());

  it("appends grant.issued with the sponsor as actor and only ids and numbers in its body", async () => {
    const base = await setup("r-grant-issued", ANN, BOB);
    const stub = stubFor("r-grant-issued");
    const rook = await newAgent("agent:rook");
    expect(await stub.addAgent(BOB, { id: rook.id, key_id: rook.key_id, public_key: rook.public_key })).toEqual({ ok: true });
    const bob = await connect("r-grant-issued", BOB, base + 1);
    const expires_at = Date.now() + 60_000;
    const issued = await stub.grant(BOB, { principal: rook.id, actions: ["run.start", "model.call"], expires_at });
    if (!issued.ok) throw new Error(issued.reason);
    await bob.until((m) => m.some((x) => x.t === "ev"), "grant.issued broadcast");
    const ev = bob.events()[0]!.ev;
    expect(ev).toMatchObject({ seq: base + 2, kind: "grant.issued", actor: BOB, sponsor: null, run: null, command_id: null,
      subject: `grant:${issued.grant.id}`, tier: "know", cost_micros: null });
    // actions are stored and logged sorted, whatever order the sponsor named them in.
    expect(JSON.parse(ev.body)).toEqual({ grant: issued.grant.id, rev: 1, principal: rook.id, actions: ["model.call", "run.start"], expires_at });
    expect(await lastEvent(stub)).toEqual(ev);
  });

  it("appends grant.revoked with the issuer as actor when the issuer revokes", async () => {
    const base = await setup("r-grant-revoked", ANN, BOB);
    const stub = stubFor("r-grant-revoked");
    const grant = await enroll("r-grant-revoked", BOB, await newAgent("agent:rook"));
    expect(await stub.revokeGrant(BOB, grant.id)).toBe(true);
    const ev = await lastEvent(stub);
    expect(ev).toMatchObject({ seq: base + 3, kind: "grant.revoked", actor: BOB, sponsor: null, run: null, command_id: null,
      subject: `grant:${grant.id}`, tier: "know" });
    expect(JSON.parse(ev.body)).toEqual({ grant: grant.id, rev: 1 });
  });

  it("appends nothing for a refused grant() or revokeGrant()", async () => {
    await setup("r-grant-refused", ANN, BOB);
    const stub = stubFor("r-grant-refused");
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-grant-refused", BOB, rook);
    const before = await counts(stub);
    const req = { principal: rook.id, actions: ["run.start"], expires_at: Date.now() + 60_000 };
    expect(await stub.grant(CAROL, req)).toEqual({ ok: false, reason: "not_member" });
    expect(await stub.grant(ANN, req)).toEqual({ ok: false, reason: "not_sponsor" });
    expect(await stub.grant(BOB, { ...req, principal: "agent:nobody" })).toEqual({ ok: false, reason: "not_sponsor" });
    expect(await stub.grant(BOB, { ...req, expires_at: Date.now() - 1 })).toEqual({ ok: false, reason: "already_expired" });
    // DO RPC .rejects passes spuriously in this vitest; assert the settled outcome instead.
    expect(await stub.grant(BOB, { ...req, actions: ["message.post"] }).then(() => "ok", () => "threw")).toBe("threw");
    expect(await stub.revokeGrant(ANN, grant.id)).toBe(false);
    expect(await stub.revokeGrant(BOB, "no-such-grant")).toBe(false);
    expect(await stub.revokeGrant(BOB, grant.id)).toBe(true);
    expect(await stub.revokeGrant(BOB, grant.id)).toBe(false);
    expect(await counts(stub)).toEqual({ ...before, events: before.events + 1 });
  });
});

// Drift on RoomDO's alarm (issue #37). Runs and their events are written straight into SQL, like seed(), so these
// tests don't depend on how an agent signs in (#35). The Friday fixture's runs are replayed so that "now" is its
// minute 18, 3:42pm: Rook has looped for 18 minutes without output, and Heron has produced output throughout.
describe("RoomDO drift alarm (issue #37)", () => {
  type RunEv = { kind: string; ts: number; body: string; cost_micros: number | null };

  /** The fixture agent `name`'s run, shifted so its minute 18 is now. */
  const fixtureRun = (name: string) => {
    const agent = FRIDAY.agents.find((a) => a.name === name)!;
    const shift = Date.now() - 18 * MIN - FRIDAY.start_ts;
    return { agent, evs: runEvents(FRIDAY, agent.run).map((e) => ({ ...e, ts: e.ts + shift })) };
  };

  /** Appends `evs` to `room`'s chain as events of `agent`'s run `run` (sponsor ANN), recording the agent with a live
   *  grant and the run in `state`, then evicts the room so it reloads its head. */
  async function seedRun(room: string, agent: string, run: string, state: string, evs: RunEv[]) {
    const stub = stubFor(room);
    await runInDurableObject(stub, async (_i, st) => {
      const sql = st.storage.sql;
      if (sql.exec("SELECT 1 FROM agents WHERE principal = ?", agent).toArray().length === 0) {
        sql.exec("INSERT INTO agents (principal, sponsor, key_id, public_key, created_at, revoked_at) VALUES (?, ?, 'k1', ?, 0, NULL)", agent, ANN, "A".repeat(43));
        sql.exec("INSERT INTO members (principal) VALUES (?)", agent);
        // A live grant, so the alarm doesn't stop the run as one whose grant ended.
        sql.exec("INSERT INTO grants (id, principal, room, actions, parent, parent_rev, parent_issuance, issued_by, expires_at, rev, issuance, revoked_at) VALUES (?, ?, ?, '[]', NULL, NULL, NULL, ?, ?, 1, 'i', NULL)",
          `g-${agent}`, agent, rid(room), ANN, Date.now() + 3_600_000);
      }
      sql.exec("INSERT OR REPLACE INTO runs (id, principal, state) VALUES (?, ?, ?)", run, agent, state);
      const last = sql.exec<{ epoch: number; seq: number; hash: string }>("SELECT epoch, seq, hash FROM events ORDER BY seq DESC LIMIT 1").toArray()[0];
      let head: Head | null = last ? { epoch: last.epoch, seq: last.seq, hash: last.hash } : null;
      for (const e of evs) {
        const row = await sealEvent(rid(room), head, { id: crypto.randomUUID(), command_id: null, ts: e.ts, actor: agent, sponsor: ANN, run,
          kind: e.kind as Kind, subject: `run:${run}`, body: JSON.parse(e.body) as Record<string, unknown>, v: 1, cost_micros: e.cost_micros }, null);
        const cols = Object.keys(row);
        sql.exec(`INSERT INTO events (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(row));
        head = { epoch: row.epoch, seq: row.seq, hash: row.hash };
      }
    });
    await evictDurableObject(stub, { webSockets: "close" });
  }

  /** Fires the room's alarm as if its drift evaluation were due: DRIFT_EVAL_MS has passed since the last one. */
  async function fire(stub: DurableObjectStub<RoomDO>) {
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("UPDATE meta SET v = '0' WHERE k = 'drift_due'"); });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
  }

  const driftEvents = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, st) =>
    st.storage.sql.exec<EventRow>("SELECT * FROM events WHERE kind LIKE 'drift.%' ORDER BY seq").toArray());
  const alarmAt = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, st) => st.storage.getAlarm());

  it("flags a Rook-like run exactly once, and clears it exactly once after it produces output", async () => {
    await setup("r-drift-rook", ANN);
    const stub = stubFor("r-drift-rook");
    const { agent, evs } = fixtureRun("Rook");
    await seedRun("r-drift-rook", agent.id, agent.run, "running", evs);
    for (let i = 0; i < 4; i++) await fire(stub);
    const flagged = await driftEvents(stub);
    expect(flagged.map((e) => e.kind)).toEqual(["drift.suspected"]);
    expect(flagged[0]).toMatchObject({ actor: "system:drift", command_id: null, run: agent.run, sponsor: ANN, subject: `run:${agent.run}`,
      tier: "know", cost_micros: null });
    // Ids and numbers only: the score and its four signals, as evaluate() emits them.
    const body = JSON.parse(flagged[0]!.body) as { score: number; signals: Record<string, number> };
    expect(Object.keys(body).sort()).toEqual(["score", "signals"]);
    expect(Object.keys(body.signals).sort()).toEqual(["cost", "errorLoop", "noOutput", "repetition"]);
    expect(body.score).toBeGreaterThanOrEqual(0.6);
    expect(Object.values(body.signals).every((x) => typeof x === "number")).toBe(true);

    await seedRun("r-drift-rook", agent.id, agent.run, "running", [{ kind: "run.output", ts: Date.now(), body: JSON.stringify({ digest: DIGEST }), cost_micros: null }]);
    for (let i = 0; i < 3; i++) await fire(stub);
    expect((await driftEvents(stub)).map((e) => e.kind)).toEqual(["drift.suspected", "drift.cleared"]);
  });

  it("writes no drift event for a productive run", async () => {
    await setup("r-drift-heron", ANN);
    const stub = stubFor("r-drift-heron");
    const { agent, evs } = fixtureRun("Heron");
    await seedRun("r-drift-heron", agent.id, agent.run, "running", evs);
    for (let i = 0; i < 4; i++) await fire(stub);
    expect(await driftEvents(stub)).toEqual([]);
  });

  it("still re-pushes the member index, and the chain verifies after drift events", async () => {
    await setup("r-drift-chain", ANN);
    const stub = stubFor("r-drift-chain");
    const { agent, evs } = fixtureRun("Rook");
    await seedRun("r-drift-chain", agent.id, agent.run, "running", evs);
    await runInDurableObject(workspace(), (_i, st) => {
      st.storage.sql.exec("DELETE FROM room_members WHERE room = ?", rid("r-drift-chain"));
      st.storage.sql.exec("DELETE FROM rooms WHERE room = ?", rid("r-drift-chain"));
    });
    expect(await workspace().isMember(rid("r-drift-chain"), ANN)).toBe(false);
    for (let i = 0; i < 2; i++) await fire(stub);
    expect(await workspace().isMember(rid("r-drift-chain"), ANN)).toBe(true);
    expect((await driftEvents(stub)).map((e) => e.kind)).toEqual(["drift.suspected"]);
    const rows = await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<EventRow>("SELECT * FROM events ORDER BY seq").toArray());
    expect(await verifyChain(rid("r-drift-chain"), rows, () => null)).toEqual({ ok: true, head: { epoch: 0, seq: rows.length, hash: rows.at(-1)!.hash } });
  });

  it("stops the drift alarm once no run is running, and doesn't score a paused run", async () => {
    await setup("r-drift-idle", ANN);
    const stub = stubFor("r-drift-idle");
    const { agent, evs } = fixtureRun("Rook");
    await seedRun("r-drift-idle", agent.id, agent.run, "running", evs);
    await fire(stub);
    expect(await alarmAt(stub)).toBeGreaterThan(Date.now());
    // Paused, as Kestrel and Thrush are while a decision waits: not scored, and nothing keeps the alarm.
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("UPDATE runs SET state = 'paused' WHERE id = ?", agent.run); });
    await fire(stub);
    // The drift schedule ends; the only alarm left is the R2 anchor's (issue #51).
    const due = await runInDurableObject(stub, (_i, st) => Object.fromEntries(
      st.storage.sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k LIKE '%_due'").toArray().map((r) => [r.k, Number(r.v)])));
    expect(Object.keys(due)).toEqual(["anchor_due"]);
    expect(await alarmAt(stub)).toBe(due["anchor_due"]);
    // Scored again, Rook's second evaluation would have flagged it.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await driftEvents(stub)).toEqual([]);
  });

  it("picks runs to score off the drift queue's index, never sorting every running run (issue #72)", async () => {
    await setup("r-drift-queue", ANN);
    const stub = stubFor("r-drift-queue");
    const { agent, evs } = fixtureRun("Rook");
    await seedRun("r-drift-queue", agent.id, agent.run, "running", evs);
    await seedRun("r-drift-queue", agent.id, "run-paused", "paused", []);
    await seedRun("r-drift-queue", agent.id, "run-done", "finished", []);
    const queue = () => runInDurableObject(stub, (_i, st) =>
      st.storage.sql.exec<{ run: string; at: number }>("SELECT run, at FROM drift_queue ORDER BY run").toArray());
    expect(await queue()).toEqual([{ run: agent.run, at: 0 }]);
    const plan = await runInDurableObject(stub, (_i, st) =>
      st.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${DRIFT_SELECT}`, DRIFT_RUNS_PER_ALARM).toArray().map((r) => r.detail));
    expect(plan.join("\n")).toContain("drift_queue_at");
    expect(plan.join("\n")).not.toContain("TEMP B-TREE");
    // Scoring moves the run back in the queue; leaving 'running' takes it out, and coming back puts it back in place.
    await fire(stub);
    const [scored] = await queue();
    expect(scored!.at).toBeGreaterThan(0);
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("UPDATE runs SET state = 'paused' WHERE id = ?", agent.run); });
    expect(await queue()).toEqual([]);
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("UPDATE runs SET state = 'running' WHERE id = ?", agent.run); });
    expect(await queue()).toEqual([scored]);
    // A room that ran before the queue existed fills it from its running runs on its next start, once.
    await runInDurableObject(stub, (_i, st) => {
      st.storage.sql.exec("DELETE FROM drift_queue");
      st.storage.sql.exec("DELETE FROM meta WHERE k = 'drift_queue'");
    });
    await evictDurableObject(stub, { webSockets: "close" });
    expect(await queue()).toEqual([scored]);
  });

  it("arms drift_due when an agent starts or resumes a run over its signed socket (issue #72)", async () => {
    const base = await setup("r-drift-arm", ANN, BOB);
    const stub = stubFor("r-drift-arm");
    const rook = await newAgent("agent:rook");
    const grant = await enroll("r-drift-arm", BOB, rook, ["run.start", "run.pause", "run.resume"]);
    const driftDue = () => runInDurableObject(stub, (_i, st) =>
      st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'drift_due'").toArray()[0]?.v ?? null);
    const expectArmed = async (after: number) => {
      const due = Number(await driftDue());
      expect(due).toBeGreaterThanOrEqual(after + 60_000);
      expect(due).toBeLessThanOrEqual(Date.now() + 60_000);
      expect(await alarmAt(stub)).toBeLessThanOrEqual(due);
    };
    expect(await driftDue()).toBeNull();

    const a = await connectAgent("r-drift-arm", rook, base + 2);
    let t = Date.now();
    await signed(a, "r-drift-arm", rook, grant, "s1", "run.start", `room:${rid("r-drift-arm")}`, fixtureBody("run.start"));
    await acked(a, 1);
    await expectArmed(t);
    const run = a.events()[0]!.ev.run!;

    // Paused, the next alarm finds nothing running and ends the drift schedule.
    await signed(a, "r-drift-arm", rook, grant, "s2", "run.pause", `run:${run}`, PAUSE);
    await acked(a, 2);
    await fire(stub);
    expect(await driftDue()).toBeNull();

    t = Date.now();
    await signed(a, "r-drift-arm", rook, grant, "s3", "run.resume", `run:${run}`, {});
    expect((await acked(a, 3)).map((x) => x.outcome)).toEqual(["applied", "applied", "applied"]);
    await expectArmed(t);
  });

  it("stops a running run with no non-system event for IDLE_RUN_MS as idle, and leaves busy and paused runs alone (issue #72)", async () => {
    await setup("r-drift-idle-run", ANN);
    const stub = stubFor("r-drift-idle-run");
    const now = Date.now();
    const ev = (kind: string, ago: number) => ({ kind, ts: now - ago, body: kind === "run.started" ? JSON.stringify({ brief_digest: DIGEST, budget_micros: 1 }) : "{}", cost_micros: null });
    // Silent past the limit, though the drift scorer kept writing about it.
    await seedRun("r-drift-idle-run", "agent:rook", "run-idle", "running", [ev("run.started", IDLE_RUN_MS + 60_000)]);
    await runInDurableObject(stub, async (_i, st) => {
      const last = st.storage.sql.exec<{ epoch: number; seq: number; hash: string }>("SELECT epoch, seq, hash FROM events ORDER BY seq DESC LIMIT 1").one();
      const row = await sealEvent(rid("r-drift-idle-run"), last, { id: crypto.randomUUID(), command_id: null, ts: now - 1_000, actor: "system:drift", sponsor: ANN,
        run: "run-idle", kind: "drift.suspected", subject: "run:run-idle", body: {}, v: 1, cost_micros: null }, null);
      const cols = Object.keys(row);
      st.storage.sql.exec(`INSERT INTO events (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(row));
    });
    await evictDurableObject(stub, { webSockets: "close" });
    await seedRun("r-drift-idle-run", "agent:kestrel", "run-busy", "running", [ev("run.started", IDLE_RUN_MS + 60_000), ev("run.tool_called", IDLE_RUN_MS - 60_000)]);
    await seedRun("r-drift-idle-run", "agent:thrush", "run-paused", "paused", [ev("run.started", IDLE_RUN_MS + 60_000)]);
    await fire(stub);
    const { states, stops } = await runInDurableObject(stub, (_i, st) => ({
      states: Object.fromEntries(st.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM runs").toArray().map((r) => [r.id, r.state])),
      stops: st.storage.sql.exec<EventRow>("SELECT * FROM events WHERE kind = 'run.stopped'").toArray().map((e) => [e.run, e.actor, e.sponsor, JSON.parse(e.body)]),
    }));
    expect(states).toEqual({ "run-idle": "stopped", "run-busy": "running", "run-paused": "paused" });
    expect(stops).toEqual([["run-idle", "system:drift", ANN, { reason: "idle" }]]);
    expect((await stub.verify()).ok).toBe(true);

    // Each run's last non-system activity is kept in one row, and rebuilt from the log if the table predates the run.
    const activity = () => runInDurableObject(stub, (_i, st) =>
      Object.fromEntries(st.storage.sql.exec<{ run: string; at: number }>("SELECT run, at FROM run_activity").toArray().map((r) => [r.run, r.at])));
    const want = { "run-idle": now - IDLE_RUN_MS - 60_000, "run-busy": now - IDLE_RUN_MS + 60_000, "run-paused": now - IDLE_RUN_MS - 60_000 };
    expect(await activity()).toEqual(want);
    await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("DELETE FROM run_activity"); st.storage.sql.exec("DELETE FROM meta WHERE k = 'run_activity'"); });
    await evictDurableObject(stub, { webSockets: "close" });
    await stub.verify();
    expect(await activity()).toEqual(want);
  });

  it("stops a run once its agent's grant has expired or been revoked, and ends the drift schedule (issue #72)", async () => {
    for (const how of ["expired", "revoked"] as const) {
      const room = `r-drift-grant-${how}`;
      const base = await setup(room, ANN, BOB);
      const stub = stubFor(room);
      const rook = await newAgent("agent:rook");
      const grant = await enroll(room, BOB, rook, ["run.start"]);
      const a = await connectAgent(room, rook, base + 2);
      await signed(a, room, rook, grant, "s1", "run.start", `room:${rid(room)}`, fixtureBody("run.start"));
      await acked(a, 1);
      const run = a.events()[0]!.ev.run!;

      // While the grant is live, the alarm leaves the run alone.
      await fire(stub);
      expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", run).one().state)).toBe("running");

      if (how === "revoked") expect(await stub.revokeGrant(BOB, grant.id)).toBe(true);
      else await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("UPDATE grants SET expires_at = ? WHERE id = ?", Date.now() - 1, grant.id); });
      await fire(stub);
      const { state, last, due } = await runInDurableObject(stub, (_i, st) => ({
        state: st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", run).one().state,
        last: st.storage.sql.exec<EventRow>("SELECT * FROM events ORDER BY seq DESC LIMIT 1").one(),
        due: st.storage.sql.exec("SELECT v FROM meta WHERE k = 'drift_due'").toArray()[0] ?? null,
      }));
      expect(state).toBe("stopped");
      expect(last).toMatchObject({ kind: "run.stopped", actor: "system:grant", sponsor: BOB, run, subject: `run:${run}` });
      expect(JSON.parse(last.body)).toEqual({ reason: "grant_ended" });
      expect(due).toBeNull();
      expect((await stub.verify()).ok).toBe(true);
    }
  });
});

describe("RoomDO decisions (issue #83)", () => {
  const PAYLOAD = { form: "form:intake", version: DIGEST };
  const ASK = { action: "form.publish", blast_radius: 1, reversible: true };
  type Ack = Extract<ServerMsg, { t: "ack" }>;

  /** A room where BOB sponsors rook, whose run has asked decision d1 to act on PAYLOAD; and BOB's and ANN's sockets from
   *  the head after the request. rook is marked to be woken, and the room's waker records each wake. */
  async function asking(room: string, ask: typeof ASK = ASK) {
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook);
    const a = await connectAgent(room, rook, base + 2);
    await signed(a, room, rook, grant, "s1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, 1);
    const run = a.events()[0]!.ev.run!;
    const digest = await decisionDigest({ room: rid(room), action: ask.action, subject: `run:${run}`, payload: PAYLOAD });
    await signed(a, room, rook, grant, "d1", "decision.request", `run:${run}`, { ...ask, payload_digest: digest, payload: PAYLOAD });
    expect((await acked(a, 2))[1]).toMatchObject({ command_id: "d1", outcome: "applied" });
    const stub = stubFor(room);
    const woken: [string, string][] = [];
    await runInDurableObject(stub, (inst: RoomDO, st) => {
      st.storage.sql.exec("INSERT INTO wake (principal) VALUES (?)", rook.id);
      inst.waker = async (name, r) => { woken.push([name, r]); };
    });
    const head = (await counts(stub)).events;
    return { a, rook, grant, run, digest, head, woken, stub, bob: await connect(room, BOB, head), ann: await connect(room, ANN, head) };
  }
  const resolve = (c: Conn, command_id: string, body: Record<string, unknown>, subject = `decision:${String(body["decision"])}`) =>
    c.ws.send(JSON.stringify({ t: "cmd", command_id, cmd: { kind: "decision.resolve", subject, body } }));
  const runState = (stub: DurableObjectStub<RoomDO>, run: string) => runInDurableObject(stub, (_i, st) =>
    st.storage.sql.exec<{ state: string }>("SELECT state FROM runs WHERE id = ?", run).one().state);
  const resolvedRows = (stub: DurableObjectStub<RoomDO>) => runInDurableObject(stub, (_i, st) =>
    st.storage.sql.exec<EventRow>("SELECT * FROM events WHERE kind = 'decision.resolved' ORDER BY seq").toArray());
  const reasons = (acks: Ack[]) => acks.map((x) => [x.command_id, x.outcome, x.reason]);

  it("pauses the run on a request, with the room's risk tier and the grant revision in the body and the payload kept outside the chain", async () => {
    const { a, run, digest, stub } = await asking("r-dec-ask");
    const ev = a.events()[1]!.ev;
    expect(ev).toMatchObject({ kind: "decision.requested", subject: "decision:d1", run, tier: "decide" });
    expect(JSON.parse(ev.body)).toEqual({ ...ASK, payload_digest: digest, risk_tier: 0, grant_rev: 1 });
    expect(await runState(stub, run)).toBe("paused");
    const stored = await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ payload: string; state: string }>("SELECT payload, state FROM decisions WHERE id = 'd1'").one());
    expect({ ...stored, payload: JSON.parse(stored.payload) as unknown }).toEqual({ payload: PAYLOAD, state: "pending" });
  });

  it("refuses a request with no payload, a payload its digest doesn't name, or a client-set tier or grant revision", async () => {
    const room = "r-dec-ask-bad";
    const base = await setup(room, ANN, BOB);
    const rook = await newAgent("agent:rook");
    const grant = await enroll(room, BOB, rook);
    const a = await connectAgent(room, rook, base + 2);
    await signed(a, room, rook, grant, "s1", "run.start", "room:x", fixtureBody("run.start"));
    await acked(a, 1);
    const run = a.events()[0]!.ev.run!;
    const digest = await decisionDigest({ room: rid(room), action: ASK.action, subject: `run:${run}`, payload: PAYLOAD });
    await signed(a, room, rook, grant, "d1", "decision.request", `run:${run}`, { ...ASK, payload_digest: digest });
    await signed(a, room, rook, grant, "d2", "decision.request", `run:${run}`, { ...ASK, payload_digest: digest, payload: { ...PAYLOAD, form: "form:other" } });
    await signed(a, room, rook, grant, "d3", "decision.request", `run:${run}`, { ...ASK, payload_digest: digest, payload: PAYLOAD, risk_tier: 0 });
    await signed(a, room, rook, grant, "d4", "decision.request", `run:${run}`, { ...ASK, payload_digest: digest, payload: PAYLOAD, grant_rev: 1 });
    expect(reasons((await acked(a, 5)).slice(1))).toEqual([
      ["d1", "rejected", "bad_body"], ["d2", "rejected", "digest_mismatch"], ["d3", "rejected", "bad_body"], ["d4", "rejected", "bad_body"],
    ]);
    expect(await runState(stubFor(room), run)).toBe("running");
  });

  it("lets the sponsor approve: decision.resolved with the same digest, the run resumed, and the agent woken", async () => {
    const { bob, run, digest, grant, woken, stub, head } = await asking("r-dec-approve");
    resolve(bob, "r1", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev });
    expect(await acked(bob, 1)).toEqual([{ t: "ack", command_id: "r1", outcome: "applied", seqs: [head + 1, head + 2] }]);
    expect(bob.events().map((e) => [e.ev.kind, e.ev.actor, e.ev.sponsor, e.ev.run, e.ev.subject, e.ev.tier, JSON.parse(e.ev.body)])).toEqual([
      ["decision.resolved", BOB, BOB, run, "decision:d1", "know", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: 1, step_up: false }],
      ["run.resumed", BOB, BOB, run, `run:${run}`, "routine", {}],
    ]);
    expect(await runState(stub, run)).toBe("running");
    expect(woken).toEqual([["rook", rid("r-dec-approve")]]);
    expect((await stub.verify()).ok).toBe(true);
  });

  it("refuses a resolve from a member who isn't the sponsor, with a wrong digest or a stale grant_rev, or for no such decision", async () => {
    const { bob, ann, a, rook, grant, run, digest, stub } = await asking("r-dec-refuse");
    const body = { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev };
    resolve(ann, "x1", body);
    resolve(bob, "x2", { ...body, payload_digest: DIGEST });
    resolve(bob, "x3", { ...body, grant_rev: grant.rev + 1 });
    resolve(bob, "x4", { ...body, decision: "d9" });
    resolve(bob, "x5", body, `decision:d9`);
    resolve(bob, "x6", { ...body, outcome: "expired" });
    expect(reasons(await acked(ann, 1))).toEqual([["x1", "rejected", "not_sponsor"]]);
    expect(reasons(await acked(bob, 5))).toEqual([
      ["x2", "rejected", "digest_mismatch"], ["x3", "rejected", "stale_grant_rev"], ["x4", "rejected", "no_such_decision"],
      ["x5", "rejected", "bad_body"], ["x6", "rejected", "bad_body"],
    ]);
    // Nor may the agent resolve its own decision, or resume its run past it.
    await signed(a, "r-dec-refuse", rook, grant, "x7", "decision.resolve", "decision:d1", body);
    await signed(a, "r-dec-refuse", rook, grant, "x8", "run.resume", `run:${run}`, {});
    expect(reasons((await acked(a, 4)).slice(2))).toEqual([["x7", "rejected", "not_for_agents"], ["x8", "rejected", "decision_pending"]]);
    expect(await resolvedRows(stub)).toEqual([]);
    expect(await runState(stub, run)).toBe("paused");
  });

  it("refuses an approval once the agent's grant is revoked, so approval never outlives or widens it; a denial still stands", async () => {
    const { bob, grant, digest, run, stub } = await asking("r-dec-revoked");
    expect(await stub.revokeGrant(BOB, grant.id)).toBe(true);
    resolve(bob, "r1", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev });
    resolve(bob, "r2", { decision: "d1", outcome: "denied", payload_digest: digest, grant_rev: grant.rev });
    expect(reasons(await acked(bob, 2))).toEqual([["r1", "rejected", "grant_not_live"], ["r2", "applied", undefined]]);
    expect(await runState(stub, run)).toBe("stopped");
  });

  it("stops the run on a denial, and refuses a second resolve as decision_closed", async () => {
    const { bob, run, digest, grant, woken, stub } = await asking("r-dec-deny");
    resolve(bob, "r1", { decision: "d1", outcome: "denied", payload_digest: digest, grant_rev: grant.rev });
    resolve(bob, "r2", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev });
    expect(reasons(await acked(bob, 2))).toEqual([["r1", "applied", undefined], ["r2", "rejected", "decision_closed"]]);
    expect(bob.events().slice(0, 2).map((e) => [e.ev.kind, e.ev.actor, JSON.parse(e.ev.body)])).toEqual([
      ["decision.resolved", BOB, { decision: "d1", outcome: "denied", payload_digest: digest, grant_rev: 1, step_up: false }],
      ["run.stopped", BOB, { reason: "decision_denied" }],
    ]);
    expect(await runState(stub, run)).toBe("stopped");
    expect(woken).toEqual([]);
  });

  it("refuses to approve a tier 1+ decision without step-up (issue #84), but lets the sponsor deny it", async () => {
    const { bob, digest, grant } = await asking("r-dec-tier", { action: "mail.send", blast_radius: 40, reversible: false });
    resolve(bob, "r1", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev });
    resolve(bob, "r2", { decision: "d1", outcome: "denied", payload_digest: digest, grant_rev: grant.rev });
    expect(reasons(await acked(bob, 2))).toEqual([["r1", "rejected", "step_up_required"], ["r2", "applied", undefined]]);
  });

  describe("passkey step-up (issue #84)", () => {
    const ORIGIN = "https://wf.example";
    const RP = "wf.example";
    const TIER1 = { action: "mail.send", blast_radius: 1, reversible: false };
    const TIER2 = { action: "mail.send", blast_radius: 40, reversible: false };
    /** BOB's passkey, registered once in WorkspaceDO (shared by the whole file) as POST /passkeys would. */
    let bobs: Promise<Passkey> | undefined;
    const enrol = (principal: string) => bobs ??= register(principal);
    async function register(principal: string): Promise<Passkey> {
      const pk = await newPasskey();
      const w = workspace();
      // The RPC stub's type drops the WebAuthn option types, as in the Worker.
      const opts = (await w.passkeyOptions(principal, RP, ORIGIN, Date.now())) as unknown as PasskeyOptions;
      if (!opts.ok) throw new Error(opts.reason);
      const added = await w.addPasskey(principal, RP, ORIGIN, Date.now(), { registration: await pk.register(opts.registration, ORIGIN) });
      expect(added).toMatchObject({ ok: true, id: pk.id });
      return pk;
    }
    const open = async (stub: DurableObjectStub<RoomDO>, principal: string, decision = "d1") =>
      (await stub.stepUpOptions(principal, decision, ORIGIN, RP, await workspace().credentials(principal))) as unknown as StepUpOptions;
    async function options(stub: DurableObjectStub<RoomDO>, principal: string) {
      const r = await open(stub, principal);
      if (!r.ok) throw new Error(r.reason);
      return r;
    }

    it("approves a tier 1 decision with the sponsor's passkey, recording step_up passkey", async () => {
      const pk = await enrol(BOB);
      const { bob, run, digest, grant, stub, head, woken } = await asking("r-su-ok", TIER1);
      const o = await options(stub, BOB);
      expect([o.tier, o.phrase, o.options.userVerification, o.options.rpId, o.options.allowCredentials?.map((c) => c.id)]).toEqual([1, null, "required", RP, [pk.id]]);
      resolve(bob, "r1", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev, step_up: { assertion: await pk.assert(o.options, ORIGIN) } });
      expect(await acked(bob, 1)).toEqual([{ t: "ack", command_id: "r1", outcome: "applied", seqs: [head + 1, head + 2] }]);
      expect(bob.events().map((e) => [e.ev.kind, JSON.parse(e.ev.body)])).toEqual([
        ["decision.resolved", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: 1, step_up: "passkey" }],
        ["run.resumed", {}],
      ]);
      expect(await runState(stub, run)).toBe("running");
      expect(woken).toEqual([["rook", rid("r-su-ok")]]);
      // Nothing of the assertion reaches the log or the room's tables once used.
      const raw = await runInDurableObject(stub, (_i, st) => [
        st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM step_ups").one().n,
        st.storage.sql.exec<{ body: string }>("SELECT body FROM events").toArray().map((r) => r.body).join(),
      ] as const);
      expect(raw[0]).toBe(0);
      expect(raw[1]).not.toContain(pk.id);
    });

    it("refuses an assertion made for another decision, another room or another origin, a replay, and one without user verification", async () => {
      const pk = await enrol(BOB);
      const other = await newPasskey();
      const x = await asking("r-su-x", TIER1);
      const y = await asking("r-su-y", TIER1);
      const z = await asking("r-su-z", TIER1);
      const body = (c: typeof x, assertion: unknown) => ({ decision: "d1", outcome: "approved", payload_digest: c.digest, grant_rev: c.grant.rev, step_up: { assertion } });
      const forX = await options(x.stub, BOB);
      await options(y.stub, BOB);
      const a = await pk.assert(forX.options, ORIGIN);
      // Room y has its own step-up open, over another challenge; room z has none.
      resolve(y.bob, "y1", body(y, a));
      resolve(z.bob, "z1", body(z, a));
      expect(reasons(await acked(y.bob, 1))).toEqual([["y1", "rejected", "step_up_invalid"]]);
      expect(reasons(await acked(z.bob, 1))).toEqual([["z1", "rejected", "step_up_invalid"]]);
      // In room x: a stale grant_rev uses the challenge up, so the same assertion can't be sent again.
      resolve(x.bob, "x1", { ...body(x, a), grant_rev: x.grant.rev + 1 });
      resolve(x.bob, "x2", body(x, a));
      expect(reasons(await acked(x.bob, 2))).toEqual([["x1", "rejected", "stale_grant_rev"], ["x2", "rejected", "step_up_invalid"]]);
      const bad = [
        await pk.assert((await options(x.stub, BOB)).options, "https://pr-1.preview.wf.example"),
        await pk.assert((await options(x.stub, BOB)).options, ORIGIN, { uv: false }),
        await pk.assert((await options(x.stub, BOB)).options, ORIGIN, { rpId: "evil.example" }),
        await other.assert((await options(x.stub, BOB)).options, ORIGIN),
      ];
      for (const [i, assertion] of bad.entries()) {
        await options(x.stub, BOB);
        resolve(x.bob, `b${i}`, body(x, assertion));
      }
      expect(reasons((await acked(x.bob, 6)).slice(2)).map((r) => r[2])).toEqual(["step_up_invalid", "step_up_invalid", "step_up_invalid", "step_up_invalid"]);
      expect(await resolvedRows(x.stub)).toEqual([]);
      expect(await runState(x.stub, x.run)).toBe("paused");
    });

    it("refuses an assertion whose challenge has expired", async () => {
      const pk = await enrol(BOB);
      const { bob, digest, grant, stub } = await asking("r-su-late", TIER1);
      const o = await options(stub, BOB);
      await runInDurableObject(stub, (_i, st) => { st.storage.sql.exec("UPDATE step_ups SET expires_at = 0"); });
      resolve(bob, "r1", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev, step_up: { assertion: await pk.assert(o.options, ORIGIN) } });
      expect(reasons(await acked(bob, 1))).toEqual([["r1", "rejected", "step_up_invalid"]]);
    });

    it("opens step-up only for the sponsor of a pending tier 1+ decision who holds a passkey", async () => {
      await enrol(BOB);
      const t0 = await asking("r-su-open0");
      expect(await open(t0.stub, BOB)).toEqual({ ok: false, reason: "no_step_up" });
      const t1 = await asking("r-su-open1", TIER1);
      expect(await open(t1.stub, ANN)).toEqual({ ok: false, reason: "not_sponsor" });
      expect(await open(t1.stub, BOB, "d9")).toEqual({ ok: false, reason: "no_such_decision" });
      expect(await t1.stub.stepUpOptions(BOB, "d1", ORIGIN, RP, [])).toEqual({ ok: false, reason: "no_passkey" });
      resolve(t1.bob, "r1", { decision: "d1", outcome: "denied", payload_digest: t1.digest, grant_rev: t1.grant.rev });
      await acked(t1.bob, 1);
      expect(await open(t1.stub, BOB)).toEqual({ ok: false, reason: "decision_closed" });
    });

    it("refuses a step-up from a passkey snapshot older than a change the room has heard of, and drops open ones (issue #110)", async () => {
      await enrol(BOB);
      const { stub } = await asking("r-su-gen", TIER1);
      const creds = await workspace().credentials(BOB);
      await options(stub, BOB);
      await stub.passkeysChanged(BOB, 3, null);
      expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM step_ups").one().n)).toBe(0);
      expect(await stub.stepUpOptions(BOB, "d1", ORIGIN, RP, creds, 2)).toEqual({ ok: false, reason: "passkeys_changed" });
      expect(((await stub.stepUpOptions(BOB, "d1", ORIGIN, RP, creds, 3)) as unknown as StepUpOptions).ok).toBe(true);
      // A notice from an older or the same change, arriving late, never moves the room's generation back and leaves the
      // step-up opened at the current one alone.
      await stub.passkeysChanged(BOB, 1, null);
      await stub.passkeysChanged(BOB, 3, null);
      expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM step_ups").one().n)).toBe(1);
      expect(await stub.stepUpOptions(BOB, "d1", ORIGIN, RP, creds, 2)).toEqual({ ok: false, reason: "passkeys_changed" });
    });

    it("takes a snapshot newer than the room has heard of as that change's notice, so the notice arriving later keeps the step-up (issue #110)", async () => {
      await enrol(BOB);
      const { stub } = await asking("r-su-early", TIER1);
      const creds = await workspace().credentials(BOB);
      const steps = () => runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM step_ups").one().n);
      expect(((await stub.stepUpOptions(BOB, "d1", ORIGIN, RP, creds, 2)) as unknown as StepUpOptions).ok).toBe(true);
      await stub.passkeysChanged(BOB, 1, null);
      await stub.passkeysChanged(BOB, 2, null);
      expect(await steps()).toBe(1);
      expect(await stub.stepUpOptions(BOB, "d1", ORIGIN, RP, creds, 1)).toEqual({ ok: false, reason: "passkeys_changed" });
      // A later change still drops it.
      await stub.passkeysChanged(BOB, 3, null);
      expect(await steps()).toBe(0);
    });

    it("needs the typed phrase for tier 2, keeping the challenge for a corrected retry", async () => {
      const pk = await enrol(BOB);
      const { bob, digest, grant, stub, run } = await asking("r-su-tier2", TIER2);
      const o = await options(stub, BOB);
      expect([o.tier, o.phrase]).toEqual([2, "mail.send"]);
      const assertion = await pk.assert(o.options, ORIGIN);
      const body = { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev };
      resolve(bob, "r1", { ...body, step_up: { assertion } });
      resolve(bob, "r2", { ...body, step_up: { assertion, phrase: "mail.sen" } });
      resolve(bob, "r3", { ...body, step_up: { assertion, phrase: "mail.send" } });
      expect(reasons(await acked(bob, 3))).toEqual([["r1", "rejected", "phrase_mismatch"], ["r2", "rejected", "phrase_mismatch"], ["r3", "applied", undefined]]);
      expect(JSON.parse((await resolvedRows(stub))[0]!.body)).toMatchObject({ outcome: "approved", step_up: "passkey" });
      expect(await runState(stub, run)).toBe("running");
    });
  });

  it("expires an unresolved decision on the room's alarm and stops the run", async () => {
    const { bob, run, digest, grant, stub } = await asking("r-dec-expire");
    // runDurableObjectAlarm doesn't advance the clock: rewind the decision's due time instead.
    await runInDurableObject(stub, (_i, st) => {
      st.storage.sql.exec("UPDATE decisions SET due_at = 0 WHERE id = 'd1'");
      st.storage.sql.exec("UPDATE meta SET v = '0' WHERE k = 'decision_due'");
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await bob.until((m) => m.filter((x) => x.t === "ev").length === 2, "the expiry");
    expect(bob.events().map((e) => [e.ev.kind, e.ev.actor, e.ev.sponsor, e.ev.command_id, JSON.parse(e.ev.body)])).toEqual([
      ["decision.resolved", "system:decision", BOB, null, { decision: "d1", outcome: "expired", payload_digest: digest, grant_rev: 1, step_up: false }],
      ["run.stopped", "system:decision", BOB, null, { reason: "decision_expired" }],
    ]);
    expect(await runState(stub, run)).toBe("stopped");
    expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec("SELECT v FROM meta WHERE k = 'decision_due'").toArray())).toEqual([]);
    resolve(bob, "r1", { decision: "d1", outcome: "approved", payload_digest: digest, grant_rev: grant.rev });
    expect(reasons(await acked(bob, 1))).toEqual([["r1", "rejected", "decision_closed"]]);
    expect((await stub.verify()).ok).toBe(true);
  });

  it("withdraws a waiting decision when the run ends another way: the agent stops it, a member stops it, or its sponsor leaves", async () => {
    const own = await asking("r-dec-withdraw-own");
    await signed(own.a, "r-dec-withdraw-own", own.rook, own.grant, "s9", "run.stop", `run:${own.run}`, { reason: "requested" });
    await acked(own.a, 3);
    const byMember = await asking("r-dec-withdraw-member");
    byMember.ann.ws.send(JSON.stringify({ t: "cmd", command_id: "m1", cmd: { kind: "run.stop", subject: `run:${byMember.run}`, body: { reason: "stopped_by_member" } } }));
    await acked(byMember.ann, 1);
    const left = await asking("r-dec-withdraw-left");
    left.ann.cmd("m1", "member.remove", { member: BOB });
    await acked(left.ann, 1);
    for (const [r, actor, stopped] of [[own, own.rook.id, "requested"], [byMember, ANN, "stopped_by_member"], [left, ANN, "member_left"]] as const) {
      const evs = (await runInDurableObject(r.stub, (_i, st) => st.storage.sql.exec<EventRow>("SELECT * FROM events WHERE seq > ? AND run = ? ORDER BY seq", r.head, r.run).toArray()))
        .map((e) => [e.kind, e.actor, JSON.parse(e.body)]);
      expect(evs).toEqual([
        ["decision.resolved", actor, { decision: "d1", outcome: "withdrawn", payload_digest: r.digest, grant_rev: 1, step_up: false }],
        ["run.stopped", actor, { reason: stopped }],
      ]);
      expect(await runInDurableObject(r.stub, (_i, st) => st.storage.sql.exec<{ state: string }>("SELECT state FROM decisions WHERE id = 'd1'").one().state)).toBe("withdrawn");
      expect((await r.stub.verify()).ok).toBe(true);
    }
  });

  it("withdraws a waiting decision by system:grant when the run stops because its grant was revoked (issue #72)", async () => {
    const r = await asking("r-dec-grant-ended");
    expect(await r.stub.revokeGrant(BOB, r.grant.id)).toBe(true);
    await runInDurableObject(r.stub, (_i, st) => { st.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('drift_due', ?)", String(Date.now() - 1)); });
    expect(await runDurableObjectAlarm(r.stub)).toBe(true);
    const evs = (await runInDurableObject(r.stub, (_i, st) => st.storage.sql.exec<EventRow>("SELECT * FROM events WHERE seq > ? AND run = ? ORDER BY seq", r.head, r.run).toArray()))
      .map((e) => [e.kind, e.actor, JSON.parse(e.body)]);
    expect(evs).toEqual([
      ["decision.resolved", "system:grant", { decision: "d1", outcome: "withdrawn", payload_digest: r.digest, grant_rev: 1, step_up: false }],
      ["run.stopped", "system:grant", { reason: "grant_ended" }],
    ]);
    expect(await runInDurableObject(r.stub, (_i, st) => ({
      decision: st.storage.sql.exec<{ state: string }>("SELECT state FROM decisions WHERE id = 'd1'").one().state,
      due: st.storage.sql.exec("SELECT v FROM meta WHERE k IN ('decision_due', 'drift_due')").toArray(),
    }))).toEqual({ decision: "withdrawn", due: [] });
    expect((await r.stub.verify()).ok).toBe(true);
  });
});

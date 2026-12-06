import { env } from "cloudflare:workers";
import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey as JoseKey } from "jose";
import { verifyChain, type EventRow } from "@workflare/events";
import worker, { MAX_FIXTURE_SPEED, type RoomDO } from "../src/index.ts";
import { serviceUser } from "../src/access.ts";
import { newPasskey } from "./webauthn.ts";
import { DOC_LOOKUP_RATE, LIST_RATE, MAX_ROOMS_PER_CREATOR, PASSKEY_NOTICE_ATTEMPTS, PASSKEY_NOTICE_BATCH, RECOVERY_RATE, RECOVERY_WINDOW_MS, REPLAY_RATE, RESERVATION_GRACE_MS, ROOM_CREATE_RATE } from "../src/limits.ts";

const TEAM = "https://wf-test.cloudflareaccess.com";
const ANN_SUB = "7f3c2a10-5b4e-4c8a-9d21-3e6f0a1b2c3d";
const BOB_SUB = "0b6d9e4f-1a2c-4d3e-8f5a-6b7c8d9e0f1a";
const AUD = "wf-test-aud";
let good: JoseKey;
let rogue: JoseKey;

beforeAll(async () => {
  const kp = await generateKeyPair("RS256", { extractable: true });
  good = kp.privateKey;
  rogue = (await generateKeyPair("RS256")).privateKey;
  const jwks = { keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json(jwks);
    throw new Error(`unexpected outbound fetch in test: ${url}`);
  });
});

interface Mint { sub?: string; aud?: string; iss?: string; exp?: string | number; iat?: number; key?: JoseKey | Uint8Array; alg?: string }
const mint = (o: Mint = {}) =>
  new SignJWT({ email: "ann@example.test" })
    .setProtectedHeader({ alg: o.alg ?? "RS256", kid: "k1" })
    .setSubject(o.sub ?? ANN_SUB)
    .setIssuer(o.iss ?? TEAM)
    .setAudience(o.aud ?? AUD)
    .setIssuedAt(o.iat)
    .setExpirationTime(o.exp ?? "5m")
    .sign(o.key ?? good);

const open = (path: string, headers: Record<string, string> = {}, e: Env = env) =>
  worker.fetch(new Request(`https://wf.example${path}`, { headers: { Upgrade: "websocket", ...headers } }), e);
const post = (path: string, token: string, body?: unknown, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`https://wf.example${path}`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
/** POST /rooms; returns the server-minted room id. */
async function create(token: string, body?: unknown): Promise<string> {
  const res = await post("/rooms", token, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { room: string }).room;
}
// A room id no one has minted: the right shape, so only existence could tell it apart.
const unminted = () => crypto.randomUUID();
const roomCreated = (room: string) => listDurableObjectIds(env.ROOM).then((ids) => ids.some((id) => id.equals(env.ROOM.idFromName(room))));

type Frame = { t: string; ev?: { kind: string; actor: string; subject: string; body: string } };
async function frames(res: Response, until: (f: Frame[]) => boolean) {
  const ws = res.webSocket!;
  ws.accept();
  const got: Frame[] = [];
  ws.addEventListener("message", (e) => { got.push(JSON.parse(e.data as string) as Frame); });
  const deadline = Date.now() + 3000;
  while (!until(got) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  return { ws, got };
}

describe("wf-app Access gate", () => {
  it("rejects a room connection without an Access token", async () => {
    expect((await open(`/rooms/${unminted()}/ws`)).status).toBe(401);
  });

  it("rejects wrong audience, wrong issuer, expired, rogue-signed and non-RS256 tokens", async () => {
    const bad = [
      await mint({ aud: "someone-else" }),
      await mint({ iss: "https://evil.cloudflareaccess.com" }),
      await mint({ exp: Math.floor(Date.now() / 1000) - 60 }),
      await mint({ key: rogue }),
      await mint({ alg: "HS256", key: new TextEncoder().encode("a-shared-secret-at-least-32-bytes!!") }),
      await mint({ sub: "ann@example.test" }),
      await mint({ sub: "" }),
    ];
    for (const token of bad) expect((await open(`/rooms/${unminted()}/ws`, { "Cf-Access-Jwt-Assertion": token })).status).toBe(401);
  });

  it("derives the principal from the token's sub and ignores client-sent x-wf-* headers", async () => {
    const room = await create(await mint());
    const res = await open(`/rooms/${room}/ws?after=0`, {
      "Cf-Access-Jwt-Assertion": await mint(),
      "x-wf-principal": "user:mallory",
      "x-wf-room": "someone-elses-room",
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const frames: Frame[] = [];
    ws.addEventListener("message", (e) => { frames.push(JSON.parse(e.data as string) as Frame); });
    ws.send(JSON.stringify({ t: "cmd", command_id: "c1", cmd: { kind: "message.post", subject: `room:${room}`, body: { text: "hi" } } }));
    const posted = () => frames.find((f) => f.ev?.kind === "message.posted");
    const deadline = Date.now() + 3000;
    while (!posted() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(posted()?.ev?.actor).toBe(`user:${ANN_SUB}`);
  });

  it("rejects a malformed room id before authenticating", async () => {
    for (const bad of ["Bad_Room!", "friday", unminted().toUpperCase()]) {
      expect((await open(`/rooms/${bad}/ws`, { "Cf-Access-Jwt-Assertion": await mint() })).status).toBe(400);
    }
  });

  it("fails closed when the Access application is missing or misconfigured", async () => {
    const token = await mint();
    for (const bad of [{ ACCESS_AUD: "" }, { ACCESS_TEAM_DOMAIN: "http://wf-test.cloudflareaccess.com" }, { ACCESS_TEAM_DOMAIN: "https://evil.example" }, { ACCESS_TEAM_DOMAIN: "wf-test" }]) {
      expect((await open(`/rooms/${unminted()}/ws`, { "Cf-Access-Jwt-Assertion": token }, { ...env, ...bad })).status).toBe(503);
    }
  });

  it("still serves /health and 404s unknown paths", async () => {
    expect((await worker.fetch(new Request("https://wf.example/health"), env)).status).toBe(200);
    expect((await worker.fetch(new Request("https://wf.example/nope"), env)).status).toBe(404);
  });
});

describe("wf-app Access service tokens (previews only)", () => {
  const CLIENT = "0123456789abcdef0123456789abcdef.access";
  const OTHER = "fedcba9876543210fedcba9876543210.access";
  // Access's app token for a service token: sub "", type "app", common_name = the Client ID.
  const service = (o: { cn?: string; type?: string; sub?: string; aud?: string } = {}) =>
    new SignJWT({ type: o.type ?? "app", common_name: o.cn ?? CLIENT })
      .setProtectedHeader({ alg: "RS256", kid: "k1" }).setSubject(o.sub ?? "").setIssuer(TEAM).setAudience(o.aud ?? AUD)
      .setIssuedAt().setExpirationTime("5m").sign(good);
  const me = async (token: string, e: Env) => {
    const res = await worker.fetch(new Request("https://wf.example/me", { headers: { "Cf-Access-Jwt-Assertion": token } }), e);
    return { status: res.status, body: res.status === 200 ? ((await res.json()) as { principal: string }).principal : await res.text() };
  };
  const on = { ...env, ACCESS_SERVICE_TOKENS: ` ${OTHER}, ${CLIENT} ` } as Env;

  it("are refused when ACCESS_SERVICE_TOKENS is empty, as in production", async () => {
    expect(await me(await service(), { ...env, ACCESS_SERVICE_TOKENS: "" } as Env)).toEqual({ status: 401, body: "bad_sub" });
  });

  it("sign in a listed Client ID as a stable user: principal shaped like an Access sub", async () => {
    const principal = await serviceUser(CLIENT);
    expect(principal).toMatch(/^user:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(principal).not.toBe(await serviceUser(OTHER));
    expect(await me(await service(), on)).toEqual({ status: 200, body: principal });
    expect(await me(await service({ cn: OTHER }), on)).toEqual({ status: 200, body: await serviceUser(OTHER) });
  });

  it("refuse an unlisted or malformed Client ID, a user token's type, and a non-empty non-UUID sub", async () => {
    for (const bad of [{ cn: "00000000000000000000000000000000.access" }, { cn: CLIENT.toUpperCase() }, { cn: CLIENT.slice(0, -7) },
      { type: "org" }, { sub: CLIENT }]) {
      expect((await me(await service(bad), on)).status).toBe(401);
    }
  });

  it("still need the right audience; ACCESS_AUD may list several", async () => {
    expect((await me(await service({ aud: "previews-aud" }), on)).status).toBe(401);
    const both = { ...on, ACCESS_AUD: "wf-test-aud,previews-aud" } as Env;
    expect((await me(await service({ aud: "previews-aud" }), both)).status).toBe(200);
    expect((await me(await mint({ aud: "previews-aud" }), both)).body).toBe(`user:${ANN_SUB}`);
    expect((await me(await mint({ aud: "someone-else" }), both)).status).toBe(401);
    expect((await me(await mint(), { ...env, ACCESS_AUD: " , " } as Env)).status).toBe(503);
  });
});

describe("wf-app room membership gate", () => {
  it("makes the creator a member: room.created then member.joined, both with the creator as actor", async () => {
    const room = await create(await mint());
    const res = await open(`/rooms/${room}/ws?after=0`, { "Cf-Access-Jwt-Assertion": await mint() });
    expect(res.status).toBe(101);
    const { got } = await frames(res, (f) => f.filter((x) => x.t === "ev").length >= 2);
    const ann = `user:${ANN_SUB}`;
    expect(got.map((f) => f.ev && [f.ev.kind, f.ev.actor, f.ev.subject, JSON.parse(f.ev.body)])).toEqual([
      ["room.created", ann, `room:${room}`, { room }],
      ["member.joined", ann, ann, { member: ann }],
    ]);
  });

  it("gives a non-member 403 and leaves the RoomDO without a connection", async () => {
    const room = await create(await mint());
    const res = await open(`/rooms/${room}/ws?after=0`, { "Cf-Access-Jwt-Assertion": await mint({ sub: BOB_SUB }) });
    expect(res.status).toBe(403);
    expect(await runInDurableObject(env.ROOM.getByName(room), (_i, state) => state.getWebSockets().length)).toBe(0);
  });

  it("gives 403 for an unknown room without ever creating its RoomDO", async () => {
    const room = unminted();
    const res = await open(`/rooms/${room}/ws?after=0`, { "Cf-Access-Jwt-Assertion": await mint() });
    expect(res.status).toBe(403);
    expect(await roomCreated(room)).toBe(false);
  });

  it("admits a member the creator adds, and shuts them out again once removed", async () => {
    const room = await create(await mint());
    const bob = `user:${BOB_SUB}`;
    const res = await open(`/rooms/${room}/ws?after=2`, { "Cf-Access-Jwt-Assertion": await mint() });
    const { ws, got } = await frames(res, () => true);
    const acks = () => got.filter((f) => f.t === "ack").length;
    const waitAcks = async (n: number) => { const d = Date.now() + 3000; while (acks() < n && Date.now() < d) await new Promise((r) => setTimeout(r, 10)); };
    ws.send(JSON.stringify({ t: "cmd", command_id: "c1", cmd: { kind: "member.add", subject: `room:${room}`, body: { member: bob } } }));
    await waitAcks(1);
    expect((await open(`/rooms/${room}/ws`, { "Cf-Access-Jwt-Assertion": await mint({ sub: BOB_SUB }) })).status).toBe(101);
    ws.send(JSON.stringify({ t: "cmd", command_id: "c2", cmd: { kind: "member.remove", subject: `room:${room}`, body: { member: bob } } }));
    await waitAcks(2);
    expect((await open(`/rooms/${room}/ws`, { "Cf-Access-Jwt-Assertion": await mint({ sub: BOB_SUB }) })).status).toBe(403);
  });

  it("answers a plain GET on the socket route 426 for a member and 403 for a non-member, which the shell's membership probe reads (issue #24)", async () => {
    const room = await create(await mint());
    const get = async (sub: string) => (await worker.fetch(new Request(`https://wf.example/rooms/${room}/ws`, { headers: { "Cf-Access-Jwt-Assertion": await mint({ sub }) } }), env)).status;
    expect([await get(ANN_SUB), await get(BOB_SUB)]).toEqual([426, 403]);
  });

  it("fails closed with 403 when the membership index cannot be read", async () => {
    const room = await create(await mint());
    const broken = { ...env, WORKSPACE: { getByName: () => { throw new Error("index unavailable"); } } } as unknown as Env;
    expect((await open(`/rooms/${room}/ws`, { "Cf-Access-Jwt-Assertion": await mint() }, broken)).status).toBe(403);
  });

  it("refuses cross-origin room requests before they reach a room", async () => {
    const token = await mint();
    expect((await open(`/rooms/${unminted()}/ws`, { "Cf-Access-Jwt-Assertion": token, Origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/rooms", token, undefined, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/rooms", token, undefined, { Origin: "https://wf.example" })).status).toBe(201);
  });
});

describe("wf-app doc socket route (issue #86)", () => {
  // Its own creator, so these rooms don't spend Ann's creation limit, which other tests count on.
  const DANA_SUB = "5d5d5d5d-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
  /** A room `token`'s holder creates, with a doc in it; returns both ids. */
  async function roomWithDoc(token: string): Promise<{ room: string; doc: string }> {
    const room = await create(token);
    const { ws, got } = await frames(await open(`/rooms/${room}/ws?after=2`, { "Cf-Access-Jwt-Assertion": token }), () => true);
    ws.send(JSON.stringify({ t: "cmd", command_id: "d1", cmd: { kind: "doc.create", subject: `room:${room}`, body: { title: "Notes" } } }));
    const d = Date.now() + 3000;
    while (!got.some((f) => f.ev?.kind === "doc.created") && Date.now() < d) await new Promise((r) => setTimeout(r, 10));
    ws.close(1000);
    return { room, doc: (JSON.parse(got.find((f) => f.ev?.kind === "doc.created")!.ev!.body) as { doc: string }).doc };
  }
  const status = async (res: Response) => { if (!res.webSocket) await res.text(); else { res.webSocket.accept(); res.webSocket.close(1000); } return res.status; };

  it("opens for a member with the Access principal, ignoring a client's x-wf-* headers, and refuses everyone else like the room socket", async () => {
    const ann = await mint({ sub: DANA_SUB });
    const { room, doc } = await roomWithDoc(ann);
    const path = `/rooms/${room}/docs/${doc}/ws?client=7`;
    // Claiming to be Bob, a non-member, changes nothing: the Worker overwrites every x-wf-* header.
    expect(await status(await open(path, { "Cf-Access-Jwt-Assertion": ann, "x-wf-principal": `user:${BOB_SUB}`, "x-wf-room": unminted() }))).toBe(101);
    expect(await status(await open(path, { "Cf-Access-Jwt-Assertion": await mint({ sub: BOB_SUB }) }))).toBe(403);
    expect(await status(await open(`/rooms/${unminted()}/docs/${doc}/ws?client=7`, { "Cf-Access-Jwt-Assertion": ann }))).toBe(403);
    expect(await status(await open(path))).toBe(401);
    expect(await status(await open(path, { "Cf-Access-Jwt-Assertion": ann, Origin: "https://evil.example" }))).toBe(403);
    expect(await status(await open(`/rooms/${room}/docs/notes/ws`, { "Cf-Access-Jwt-Assertion": ann }))).toBe(400);
    const get = await worker.fetch(new Request(`https://wf.example/rooms/${room}/docs/${doc}/ws`, { headers: { "Cf-Access-Jwt-Assertion": ann } }), env);
    expect(await status(get)).toBe(426);
  });

  it("answers another room's doc 404, even to a member of both rooms", async () => {
    const ann = await mint({ sub: DANA_SUB });
    const a = await roomWithDoc(ann), b = await roomWithDoc(ann);
    expect(await status(await open(`/rooms/${a.room}/docs/${b.doc}/ws?client=7`, { "Cf-Access-Jwt-Assertion": ann }))).toBe(404);
  });

  it("answers a doc id the room never created 404 at the Worker, never addressing a DocDO, and rate-limits doc lookups", async () => {
    const ann = await mint({ sub: DANA_SUB });
    const { room, doc } = await roomWithDoc(ann);
    let addressed = 0;
    const counted = { ...env, DOC: { getByName: (name: string) => { addressed++; return env.DOC.getByName(name); } } } as unknown as Env;
    const req = (id: string, upgrade = true) => new Request(`https://wf.example/rooms/${room}/docs/${id}/ws?client=7`,
      { headers: { "Cf-Access-Jwt-Assertion": ann, ...(upgrade ? { Upgrade: "websocket" } : {}) } }) as Parameters<typeof worker.fetch>[0];
    expect(await status(await worker.fetch(req(crypto.randomUUID()), counted))).toBe(404);
    expect(await status(await worker.fetch(req(crypto.randomUUID(), false), counted))).toBe(404);
    expect(addressed).toBe(0);
    expect(await status(await worker.fetch(req(doc, false), counted))).toBe(426);
    expect(addressed).toBe(1);
    // Every lookup counts, found or not: 30 a minute, the 3 above included.
    const seen: number[] = [];
    for (let i = 0; i < DOC_LOOKUP_RATE; i++) seen.push(await status(await worker.fetch(req(crypto.randomUUID(), false), counted)));
    expect(seen.filter((s) => s === 404)).toHaveLength(DOC_LOOKUP_RATE - 3);
    expect(seen.slice(-3)).toEqual([429, 429, 429]);
    expect(await status(await worker.fetch(req(doc, false), counted))).toBe(429);
    expect(addressed).toBe(1);
  });
});

describe("wf-app room ids (issue #16)", () => {
  it("answers an admitted non-member the same for a room they aren't in as for one that doesn't exist, on every room route", async () => {
    const room = unminted();
    expect(await (env.ROOM.getByName(room) as DurableObjectStub<RoomDO>).create(room, `user:${ANN_SUB}`)).toBe(true);
    const nowhere = unminted();
    const bob = await mint({ sub: BOB_SUB });
    const probe = async (id: string) => {
      const seen: unknown[] = [];
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        for (const path of [`/rooms/${id}`, `/rooms/${id}/ws`]) {
          for (const upgrade of [{}, { Upgrade: "websocket" }]) {
            const res = await worker.fetch(new Request(`https://wf.example${path}`, { method, headers: { "Cf-Access-Jwt-Assertion": bob, ...upgrade } }), env);
            seen.push([method, path.replace(id, ":id"), upgrade, res.status, await res.text(), [...res.headers]]);
          }
        }
      }
      return seen;
    };
    expect(await probe(room)).toEqual(await probe(nowhere));
    expect(await runInDurableObject(env.ROOM.getByName(room), (_i, state) => state.getWebSockets().length)).toBe(0);
    expect(await roomCreated(nowhere)).toBe(false);
  });

  it("mints the room id, so no client-chosen text reaches room.created, its subject or the room_id in the hash", async () => {
    const chosen = unminted();
    expect((await post(`/rooms/${chosen}`, await mint())).status).not.toBe(201);
    expect(await roomCreated(chosen)).toBe(false);

    const name = "Jane Doe review";
    const room = await create(await mint(), { name });
    expect(room).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await create(await mint(), { name })).not.toBe(room);
    const { rows, stored } = await runInDurableObject(env.ROOM.getByName(room), (_i, state) => ({
      rows: state.storage.sql.exec<EventRow>("SELECT * FROM events ORDER BY seq").toArray(),
      stored: state.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'name'").toArray()[0]?.v,
    }));
    expect(rows.map((r) => [r.kind, r.subject, JSON.parse(r.body)])[0]).toEqual(["room.created", `room:${room}`, { room }]);
    expect(await verifyChain(room, rows, () => null)).toEqual({ ok: true, head: { epoch: 0, seq: 2, hash: rows[1]!.hash } });
    expect(JSON.stringify(rows)).not.toMatch(/jane|doe|review/i);
    expect(stored).toBe(name); // the display name sits beside the log, where it can be renamed or deleted
  });

  it(`bounds room creation per principal: ${ROOM_CREATE_RATE} an hour and ${MAX_ROOMS_PER_CREATOR} in all, refused before any RoomDO exists`, async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    for (let i = 0; i < ROOM_CREATE_RATE; i++) await create(token);
    const before = (await listDurableObjectIds(env.ROOM)).length;
    const burst = await post("/rooms", token);
    expect([burst.status, await burst.text()]).toEqual([429, "room_rate"]);
    // Age those rooms out of the hour, then fill the rest of the lifetime cap with confirmed rows (issue #22:
    // an unconfirmed row this old would be an expired reservation and wouldn't count).
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) => {
      state.storage.sql.exec("UPDATE directory SET created_at = 0 WHERE creator = ?", `user:${sub}`);
      for (let i = ROOM_CREATE_RATE; i < MAX_ROOMS_PER_CREATOR; i++) {
        const room = crypto.randomUUID();
        state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, 0)", room, `user:${sub}`);
        state.storage.sql.exec("INSERT INTO rooms (room, seq) VALUES (?, 1)", room);
      }
    });
    const full = await post("/rooms", token);
    expect([full.status, await full.text()]).toEqual([429, "room_limit"]);
    expect((await listDurableObjectIds(env.ROOM)).length).toBe(before);
    expect((await post("/rooms", await mint({ sub: crypto.randomUUID() }))).status).toBe(201);
  });

  it("refuses a create body with anything but an optional display name, creating nothing", async () => {
    const sub = crypto.randomUUID();
    for (const body of [{ room: unminted() }, { name: "" }, { name: 7 }, { name: "x".repeat(101) }, { name: "a\u0000b" }, { name: "a\u202Eb" }, { name: "a\u2028b" }, "not an object"]) {
      expect((await post("/rooms", await mint({ sub }), body)).status).toBe(400);
    }
    const bad = await worker.fetch(new Request("https://wf.example/rooms", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await mint({ sub }) }, body: "{not json" }), env);
    expect(bad.status).toBe(400);
    expect(await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM directory WHERE creator = ?", `user:${sub}`).one().n)).toBe(0);
  });
});

const get = (path: string, token: string | null, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`https://wf.example${path}`, { headers: { ...(token === null ? {} : { "Cf-Access-Jwt-Assertion": token }), ...headers } }), env);
type Listed = { room: string; name: string | null };
async function listRooms(token: string): Promise<Listed[]> {
  const res = await get("/rooms", token);
  expect(res.status).toBe(200);
  return ((await res.json()) as { rooms: Listed[] }).rooms.sort((a, b) => a.room.localeCompare(b.room));
}
/** Sends one member.add over the creator's socket and resolves with its ack. */
async function addMember(room: string, token: string, member: string) {
  const res = await open(`/rooms/${room}/ws?after=2`, { "Cf-Access-Jwt-Assertion": token });
  const { ws, got } = await frames(res, () => true);
  ws.send(JSON.stringify({ t: "cmd", command_id: crypto.randomUUID().replace(/-/g, ""), cmd: { kind: "member.add", subject: `room:${room}`, body: { member } } }));
  const d = Date.now() + 3000;
  while (!got.some((f) => f.t === "ack") && Date.now() < d) await new Promise((r) => setTimeout(r, 10));
  ws.close(1000, "done");
  return got.find((f) => f.t === "ack") as unknown as { outcome: string };
}
const directoryRows = (creator: string) => runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) =>
  state.storage.sql.exec<{ room: string }>("SELECT room FROM directory WHERE creator = ?", creator).toArray().map((r) => r.room));
const createWithKey = (token: string, key: string, body?: unknown, e: Env = env) =>
  worker.fetch(new Request("https://wf.example/rooms", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), e);

describe("wf-app create and join (issue #18)", () => {
  it("answers GET /me with the caller's principal and nothing else", async () => {
    const sub = crypto.randomUUID();
    const res = await get("/me", await mint({ sub }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ principal: `user:${sub}` });
    expect((await get("/me", null)).status).toBe(401);
  });

  it("lists only the caller's rooms, and a room the creator adds them to appears in their list and opens for them", async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const ann = await mint({ sub: a });
    const bob = await mint({ sub: b });
    const planning = await create(ann, { name: "Planning" });
    const solo = await create(bob);
    expect(await listRooms(ann)).toEqual([{ room: planning, name: "Planning" }]);
    expect(await listRooms(bob)).toEqual([{ room: solo, name: null }]);
    expect((await open(`/rooms/${planning}/ws`, { "Cf-Access-Jwt-Assertion": bob })).status).toBe(403);

    expect((await addMember(planning, ann, `user:${b}`)).outcome).toBe("applied");
    expect(await listRooms(bob)).toEqual([{ room: planning, name: "Planning" }, { room: solo, name: null }].sort((x, y) => x.room.localeCompare(y.room)));
    expect(await listRooms(ann)).toEqual([{ room: planning, name: "Planning" }]);
    expect((await open(`/rooms/${planning}/ws`, { "Cf-Access-Jwt-Assertion": bob })).status).toBe(101);
  });

  it(`bounds GET /rooms to ${LIST_RATE} requests per principal in its window, leaving other principals unaffected (issue #21)`, async () => {
    const [mine, theirs] = [crypto.randomUUID(), crypto.randomUUID()];
    const token = await mint({ sub: mine });
    await create(token);
    for (let i = 0; i < LIST_RATE; i++) expect((await get("/rooms", token)).status).toBe(200);
    const refused = await get("/rooms", token);
    expect([refused.status, await refused.text()]).toEqual([429, "list_rate"]);
    expect((await get("/rooms", await mint({ sub: theirs }))).status).toBe(200);
  });

  it("keeps the Origin check, Access auth and method limits on /me and /rooms", async () => {
    const token = await mint();
    for (const path of ["/me", "/rooms"]) {
      expect((await get(path, token, { Origin: "https://evil.example" })).status).toBe(403);
      expect((await get(path, null)).status).toBe(401);
    }
    const put = await worker.fetch(new Request("https://wf.example/rooms", { method: "PUT", headers: { "Cf-Access-Jwt-Assertion": token } }), env);
    expect([put.status, put.headers.get("Allow")]).toEqual([405, "GET, POST"]);
    const postMe = await worker.fetch(new Request("https://wf.example/me", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token } }), env);
    expect([postMe.status, postMe.headers.get("Allow")]).toEqual([405, "GET"]);
  });

  it("gives one room id, one directory row and one RoomDO for the same principal and Idempotency-Key", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    const before = (await listDurableObjectIds(env.ROOM)).length;
    const first = await createWithKey(token, "attempt-1", { name: "Standup" });
    const again = await createWithKey(token, "attempt-1", { name: "Standup" });
    expect([first.status, again.status]).toEqual([201, 201]);
    const { room } = (await first.json()) as { room: string };
    expect(await again.json()).toEqual({ room });
    expect(await directoryRows(`user:${sub}`)).toEqual([room]);
    expect((await listDurableObjectIds(env.ROOM)).length).toBe(before + 1);
  });

  it("gives another principal sending the same key its own room, answered exactly like a first use", async () => {
    const key = "shared-key";
    const mine = await createWithKey(await mint({ sub: crypto.randomUUID() }), key);
    const theirs = await createWithKey(await mint({ sub: crypto.randomUUID() }), key);
    expect([mine.status, theirs.status]).toEqual([201, 201]);
    expect([...theirs.headers]).toEqual([...mine.headers]);
    const [a, b] = [(await mine.json()) as { room: string }, (await theirs.json()) as { room: string }];
    expect(a.room).not.toBe(b.room);
  });

  it("finishes a create whose RoomDO call failed, before or after it committed, on a retry with the same key, using one slot", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    const before = { ...env, ROOM: { getByName: () => ({ create: async () => { throw new Error("room unreachable"); } }) } } as unknown as Env;
    const after = { ...env, ROOM: { getByName: (n: string) => ({ create: async (...a: [string, string, string | null]) => {
      await (env.ROOM.getByName(n) as DurableObjectStub<RoomDO>).create(...a);
      throw new Error("answer lost");
    } }) } } as unknown as Env;
    expect((await createWithKey(token, "retro", { name: "Retro" }, before)).status).toBe(503);
    expect((await createWithKey(token, "retro", { name: "Retro" }, after)).status).toBe(503);
    const retry = await createWithKey(token, "retro", { name: "Retro" });
    expect(retry.status).toBe(201);
    const { room } = (await retry.json()) as { room: string };
    expect(await directoryRows(`user:${sub}`)).toEqual([room]);
    expect(await listRooms(token)).toEqual([{ room, name: "Retro" }]);
    expect((await open(`/rooms/${room}/ws`, { "Cf-Access-Jwt-Assertion": token })).status).toBe(101);
  });

  it("answers a key reused with a different name with 422 and changes nothing", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    const first = await createWithKey(token, "k1", { name: "Alpha" });
    const { room } = (await first.json()) as { room: string };
    for (const body of [{ name: "Beta" }, undefined]) expect((await createWithKey(token, "k1", body)).status).toBe(422);
    expect(await directoryRows(`user:${sub}`)).toEqual([room]);
    expect(await listRooms(token)).toEqual([{ room, name: "Alpha" }]);
  });

  it(`bounds replays of one creator's Idempotency-Key to ${REPLAY_RATE} requests in its window, never spending a creation slot (issue #21)`, async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    const key = "replay-bound";
    const first = await createWithKey(token, key, { name: "Standup" });
    expect(first.status).toBe(201);
    const { room } = (await first.json()) as { room: string };
    for (let i = 0; i < REPLAY_RATE; i++) {
      const res = await createWithKey(token, key, { name: "Standup" });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ room });
    }
    const refused = await createWithKey(token, key, { name: "Standup" });
    expect([refused.status, await refused.text()]).toEqual([429, "replay_rate"]);
    expect(await directoryRows(`user:${sub}`)).toEqual([room]);
    // a fresh key still mints: the replay bound never touched ROOM_CREATE_RATE / MAX_ROOMS_PER_CREATOR
    expect((await createWithKey(token, "fresh-key")).status).toBe(201);
    expect(await directoryRows(`user:${sub}`)).toHaveLength(2);
  });

  it("an unconfirmed row past RESERVATION_GRACE_MS doesn't count toward MAX_ROOMS_PER_CREATOR (issue #22, decision D)", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) => {
      for (let i = 0; i < MAX_ROOMS_PER_CREATOR - 1; i++) {
        const room = crypto.randomUUID();
        state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, 0)", room, `user:${sub}`);
        state.storage.sql.exec("INSERT INTO rooms (room, seq) VALUES (?, 1)", room);
      }
      // One more reservation, unconfirmed and older than the grace period: at the cap only if it still counted.
      state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, ?)",
        crypto.randomUUID(), `user:${sub}`, Date.now() - RESERVATION_GRACE_MS - 1);
    });
    expect((await post("/rooms", token)).status).toBe(201);
  });

  it("an unconfirmed row inside RESERVATION_GRACE_MS still counts toward MAX_ROOMS_PER_CREATOR", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) => {
      for (let i = 0; i < MAX_ROOMS_PER_CREATOR - 1; i++) {
        const room = crypto.randomUUID();
        state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, 0)", room, `user:${sub}`);
        state.storage.sql.exec("INSERT INTO rooms (room, seq) VALUES (?, 1)", room);
      }
      state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, ?)",
        crypto.randomUUID(), `user:${sub}`, Date.now() - 1000);
    });
    const res = await post("/rooms", token);
    expect([res.status, await res.text()]).toEqual([429, "room_limit"]);
  });

  it("a confirmed row counts toward MAX_ROOMS_PER_CREATOR no matter how old", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) => {
      for (let i = 0; i < MAX_ROOMS_PER_CREATOR; i++) {
        const room = crypto.randomUUID();
        state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, 0)", room, `user:${sub}`);
        state.storage.sql.exec("INSERT INTO rooms (room, seq) VALUES (?, 1)", room);
      }
    });
    const res = await post("/rooms", token);
    expect([res.status, await res.text()]).toEqual([429, "room_limit"]);
  });

  it(`unconfirmed rows still count toward the ${ROOM_CREATE_RATE}-an-hour ROOM_CREATE_RATE`, async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) => {
      for (let i = 0; i < ROOM_CREATE_RATE; i++) {
        state.storage.sql.exec("INSERT INTO directory (room, creator, created_at) VALUES (?, ?, ?)", crypto.randomUUID(), `user:${sub}`, Date.now());
      }
    });
    const res = await post("/rooms", token);
    expect([res.status, await res.text()]).toEqual([429, "room_rate"]);
  });

  it("replaying an expired reservation's Idempotency-Key still returns the same id and finishes the create; no directory row is ever deleted", async () => {
    const sub = crypto.randomUUID();
    const token = await mint({ sub });
    const broken = { ...env, ROOM: { getByName: () => ({ create: async () => { throw new Error("room unreachable"); } }) } } as unknown as Env;
    const first = await createWithKey(token, "expired-retry", { name: "Standup" }, broken);
    expect(first.status).toBe(503);
    const [room] = await directoryRows(`user:${sub}`);
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, state) => {
      state.storage.sql.exec("UPDATE directory SET created_at = ? WHERE room = ?", Date.now() - RESERVATION_GRACE_MS - 1, room);
    });
    const replay = await createWithKey(token, "expired-retry", { name: "Standup" });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual({ room });
    expect(await directoryRows(`user:${sub}`)).toEqual([room]);
    expect(await listRooms(token)).toEqual([{ room, name: "Standup" }]);
  });
});

describe("wf-app verify route (issue #51)", () => {
  const get = (room: string, headers: Record<string, string>) => worker.fetch(new Request(`https://wf.example/rooms/${room}/verify`, { headers }), env);

  it("answers a member with the verify report and refuses everyone else like the socket route", async () => {
    const bob = () => mint({ sub: BOB_SUB });
    const room = await create(await bob());
    expect((await get(room, {})).status).toBe(401);
    expect((await get(room, { "Cf-Access-Jwt-Assertion": await mint() })).status).toBe(403);
    expect((await get(unminted(), { "Cf-Access-Jwt-Assertion": await bob() })).status).toBe(403);
    const res = await get(room, { "Cf-Access-Jwt-Assertion": await bob() });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, anchor: null, commands: { checked: 0, verified: 0, failed: [] } });
  });
});

describe("wf-app agent route (issue #38)", () => {
  const admit = (method: string, room: string, token: string) =>
    worker.fetch(new Request(`https://wf.example/rooms/${room}/agent`, { method, headers: { "Cf-Access-Jwt-Assertion": token } }), env);

  it("admits the real agent with the calling member as its sponsor, renews its grant on repeat, and refuses non-members", async () => {
    // BOB creates: ANN's room-create budget is spent by the tests above.
    const bob = () => mint({ sub: BOB_SUB });
    const room = await create(await bob());
    expect((await admit("POST", unminted(), await bob())).status).toBe(403);
    expect((await admit("POST", room, await mint())).status).toBe(403);
    expect((await admit("GET", room, await bob())).status).toBe(405);
    expect((await admit("POST", room, await bob())).status).toBe(204);
    expect((await admit("POST", room, await bob())).status).toBe(204);
    const rows = await runInDurableObject(env.ROOM.getByName(room), (_i, state) => state.storage.sql.exec<EventRow>(
      "SELECT * FROM events WHERE kind IN ('member.joined', 'grant.issued') AND seq > 2 ORDER BY seq").toArray());
    expect(rows.map((e) => [e.kind, e.actor])).toEqual([["member.joined", `user:${BOB_SUB}`], ["grant.issued", `user:${BOB_SUB}`], ["grant.issued", `user:${BOB_SUB}`]]);
    expect(rows[0]!.subject).toBe("agent:lark");
  });
});

describe("wf-app fixture route (issue #36)", () => {
  const fx = (method: string, room: string, token: string, e: Env, query = "") =>
    worker.fetch(new Request(`https://wf.example/rooms/${room}/fixture${query}`, { method, headers: { "Cf-Access-Jwt-Assertion": token } }), e);

  it("is 404 unless WF_FIXTURES is set; then a member starts the replay as its agents' sponsor and only they can stop it", async () => {
    const on = { ...env, WF_FIXTURES: "1" } as Env;
    const room = await create(await mint());
    expect((await fx("POST", room, await mint(), env)).status).toBe(404);
    expect((await fx("POST", unminted(), await mint(), on)).status).toBe(403);
    expect((await fx("POST", room, await mint({ sub: BOB_SUB }), on)).status).toBe(403);
    expect((await fx("GET", room, await mint(), on)).status).toBe(405);
    expect((await fx("POST", room, await mint(), on)).status).toBe(202);
    expect(await (await fx("POST", room, await mint(), on)).text()).toBe("already_started");
    const joined = await runInDurableObject(env.ROOM.getByName(room), (_i, state) => state.storage.sql.exec<EventRow>(
      "SELECT * FROM events WHERE kind = 'member.joined' AND subject LIKE 'agent:%' ORDER BY seq").toArray());
    expect(joined.map((e) => [e.actor, e.subject])).toEqual(
      ["kestrel", "thrush", "wren", "heron", "rook"].map((a) => [`user:${ANN_SUB}`, `agent:${a}`]));
    expect((await fx("DELETE", room, await mint(), on)).status).toBe(204);
    expect((await fx("DELETE", room, await mint(), on)).status).toBe(409);
  });
  it("has Quill propose only in a doc the room created (issue #87)", async () => {
    const on = { ...env, WF_FIXTURES: "1" } as Env;
    const sub = crypto.randomUUID();
    const room = await create(await mint({ sub }));
    const propose = async (doc: string) => worker.fetch(new Request(`https://wf.example/rooms/${room}/fixture/proposal`, {
      method: "POST", headers: { "Cf-Access-Jwt-Assertion": await mint({ sub }) }, body: JSON.stringify({ doc, find: "a", replace: "b" }) }), on);
    expect((await propose(crypto.randomUUID())).status).toBe(404);
    expect((await propose("not-a-doc")).status).toBe(400);
  });

  it("takes ?speed= as an integer from 1 to MAX_FIXTURE_SPEED and refuses anything else before starting", async () => {
    const on = { ...env, WF_FIXTURES: "1" } as Env;
    // A creator of its own: earlier tests spend Ann's hourly room-create limit.
    const sub = crypto.randomUUID();
    const room = await create(await mint({ sub }));
    for (const bad of ["0", "-1", "1.5", "1e3", "abc", "", String(MAX_FIXTURE_SPEED + 1), "01"]) {
      expect((await fx("POST", room, await mint({ sub }), on, `?speed=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
    }
    expect((await fx("POST", room, await mint({ sub }), on, `?speed=${MAX_FIXTURE_SPEED}`)).status).toBe(202);
    expect((await fx("DELETE", room, await mint({ sub }), on)).status).toBe(204);
  });
});

describe("wf-app passkeys (issue #84)", () => {
  const ORIGIN = "https://wf.example";
  const CAROL_SUB = "0c7e1f2a-3b4c-4d5e-8f6a-7b8c9d0e1f2a";
  const get = (path: string, token: string) => worker.fetch(new Request(`https://wf.example${path}`, { headers: { "Cf-Access-Jwt-Assertion": token } }), env);

  it("registers a first passkey only on a fresh Access sign-in, and a second only with an assertion from the first", async () => {
    const stale = await mint({ sub: CAROL_SUB, iat: Math.floor(Date.now() / 1000) - 600 });
    const res = await post("/passkeys/options", stale);
    expect([res.status, await res.text()]).toEqual([409, "reauth_required"]);
    const fresh = await mint({ sub: CAROL_SUB });
    const first = await newPasskey();
    const o1 = (await (await post("/passkeys/options", fresh)).json()) as { registration: never; authentication: null };
    expect(o1.authentication).toBeNull();
    const r1 = await post("/passkeys", fresh, { registration: await first.register(o1.registration, ORIGIN) });
    expect([r1.status, await r1.json()]).toEqual([201, { id: first.id, recovery_code: expect.stringMatching(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}-[0-9A-Z]{6}$/) }]);

    // A second one, even on a fresh sign-in, needs the first passkey's assertion; a stale sign-in can still add with it.
    const second = await newPasskey();
    const o2 = (await (await post("/passkeys/options", stale)).json()) as { registration: never; authentication: never };
    const r2 = await post("/passkeys", stale, { registration: await second.register(o2.registration, ORIGIN) });
    expect([r2.status, await r2.text()]).toEqual([409, "assertion_required"]);
    const o3 = (await (await post("/passkeys/options", stale)).json()) as { registration: never; authentication: never };
    const r3 = await post("/passkeys", stale, { registration: await second.register(o3.registration, ORIGIN), assertion: await second.assert(o3.authentication, ORIGIN) });
    expect([r3.status, await r3.text()]).toEqual([409, "assertion_required"]);
    const o4 = (await (await post("/passkeys/options", stale)).json()) as { registration: never; authentication: never };
    const r4 = await post("/passkeys", stale, { registration: await second.register(o4.registration, ORIGIN), assertion: await first.assert(o4.authentication, ORIGIN) });
    expect(r4.status).toBe(201);
    const list = (await (await get("/passkeys", stale)).json()) as { passkeys: { id: string }[] };
    expect(list.passkeys.map((p) => p.id).sort()).toEqual([first.id, second.id].sort());
    // A ceremony answers once, and only on the origin that opened it.
    const r5 = await post("/passkeys", stale, { registration: await second.register(o4.registration, ORIGIN), assertion: await first.assert(o4.authentication, ORIGIN) });
    expect([r5.status, await r5.text()]).toEqual([409, "no_ceremony"]);
  });

  it("re-checks the first-passkey rule after verifying, so a bootstrap ceremony can't add a key once one exists", async () => {
    const sub = "0d8f2a3b-4c5d-4e6f-8a7b-8c9d0e1f2a3b";
    const token = await mint({ sub });
    const attacker = await newPasskey();
    const o = (await (await post("/passkeys/options", token)).json()) as { registration: never };
    // The person registers theirs meanwhile (written straight in, as a concurrent ceremony would).
    await runInDurableObject(env.WORKSPACE.getByName("default"), (_i, st) => {
      st.storage.sql.exec("INSERT INTO passkeys (id, principal, public_key, transports, created_at) VALUES ('theirs', ?, 'k', '[]', 0)", `user:${sub}`);
    });
    const r = await post("/passkeys", token, { registration: await attacker.register(o.registration, ORIGIN) });
    expect([r.status, await r.text()]).toEqual([409, "assertion_required"]);
  });

  it("refuses a bad body, and step-up for a non-member like the socket route", async () => {
    const token = await mint({ sub: BOB_SUB });
    expect((await post("/passkeys", token, { registration: {}, extra: 1 })).status).toBe(400);
    const owner = await mint({ sub: "0e9a3b4c-5d6e-4f7a-8b8c-9d0e1f2a3b4c" });
    const room = await create(owner);
    expect((await post(`/rooms/${room}/decisions/d1/step-up`, token)).status).toBe(403);
    const res = await post(`/rooms/${room}/decisions/d1/step-up`, owner);
    expect([res.status, await res.text()]).toEqual([409, "no_such_decision"]);
    expect((await get(`/rooms/${room}/decisions/d1/step-up`, owner)).status).toBe(405);
  });
});

describe("wf-app passkey recovery (issue #110)", () => {
  const ORIGIN = "https://wf.example";
  const CODE = /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}-[0-9A-Z]{6}$/;
  const get = (path: string, token: string) => worker.fetch(new Request(`https://wf.example${path}`, { headers: { "Cf-Access-Jwt-Assertion": token } }), env);
  const stale = (sub: string) => mint({ sub, iat: Math.floor(Date.now() / 1000) - 600 });
  const workspaceDO = () => env.WORKSPACE.getByName("default");
  type Options = { registration: never; authentication: never };

  /** A new person with a first passkey: their sub, that passkey, and the recovery code it came with. */
  async function enrolled() {
    const sub = crypto.randomUUID();
    const pk = await newPasskey();
    const token = await mint({ sub });
    const o = (await (await post("/passkeys/options", token)).json()) as Options;
    const res = await post("/passkeys", token, { registration: await pk.register(o.registration, ORIGIN) });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const code = ((await res.json()) as { recovery_code: string }).recovery_code;
    expect(code).toMatch(CODE);
    return { sub, pk, code };
  }
  /** Adds a second passkey for `sub`, confirmed by `with_`. */
  async function addAnother(sub: string, with_: Awaited<ReturnType<typeof newPasskey>>) {
    const pk = await newPasskey();
    const token = await stale(sub);
    const o = (await (await post("/passkeys/options", token)).json()) as Options;
    const r = await post("/passkeys", token, { registration: await pk.register(o.registration, ORIGIN), assertion: await with_.assert(o.authentication, ORIGIN) });
    expect([r.status, ((await r.json()) as { recovery_code: unknown }).recovery_code]).toEqual([201, null]);
    return pk;
  }
  /** Runs a recovery for `sub` with `code`, registering `pk`. */
  async function recover(sub: string, code: string, pk: Awaited<ReturnType<typeof newPasskey>>, token?: string) {
    const t = token ?? await mint({ sub });
    const o = await post("/passkeys/recover/options", t);
    if (o.status !== 200) return o;
    const opts = (await o.json()) as Options;
    return post("/passkeys/recover", t, { code, registration: await pk.register(opts.registration, ORIGIN) });
  }
  async function confirm(sub: string, body: unknown, pk: Awaited<ReturnType<typeof newPasskey>>) {
    const token = await stale(sub);
    const o = (await (await post("/passkeys/confirm", token, body)).json()) as { authentication: never };
    return { token, assertion: await pk.assert(o.authentication, ORIGIN) };
  }
  const pending = () => runInDurableObject(workspaceDO(), (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM passkey_outbox").one().n);
  /** Waits until WorkspaceDO's alarm has delivered or dropped every queued passkey notice, running it early so a retry
   *  doesn't wait out PASSKEY_NOTICE_RETRY_MS. The alarm also fires on its own, so this never counts runs. */
  async function deliver() {
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(workspaceDO());
      expect(await pending()).toBe(0);
    }, { timeout: 4_000, interval: 50 });
  }
  const ids = async (sub: string) => ((await (await get("/passkeys", await stale(sub))).json()) as { passkeys: { id: string }[] }).passkeys.map((p) => p.id).sort();

  it("issues a code with the first passkey only, stores just its hash, and says so on GET /passkeys", async () => {
    const { sub, pk, code } = await enrolled();
    await addAnother(sub, pk);
    expect(await (await get("/passkeys", await stale(sub))).json()).toMatchObject({ recovery_code: true });
    const stored = await runInDurableObject(workspaceDO(), (_i, st) =>
      st.storage.sql.exec<{ code_hash: string }>("SELECT code_hash FROM passkey_recovery WHERE principal = ?", `user:${sub}`).one().code_hash);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toContain(code.replace(/-/g, ""));
  });

  it("recovers with the code on a fresh sign-in: every old passkey goes, the new one works, and the old code is spent", async () => {
    const { sub, pk, code } = await enrolled();
    const second = await addAnother(sub, pk);
    const fresh = await newPasskey();
    expect(await (await recover(sub, code, fresh, await stale(sub))).text()).toBe("reauth_required");
    expect(await (await recover(sub, "0".repeat(26), fresh)).text()).toBe("wrong_code");
    expect(await (await recover(sub, "not a code", fresh)).text()).toBe("wrong_code");
    // Case, spaces, dashes and Crockford's look-alikes don't matter.
    const typed = code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
    const res = await recover(sub, typed, fresh);
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { id: string; recovery_code: string; removed: number };
    expect([body.id, body.removed]).toEqual([fresh.id, 2]);
    expect(body.recovery_code).toMatch(CODE);
    expect(body.recovery_code).not.toBe(code);
    expect(await ids(sub)).toEqual([fresh.id]);
    expect(await (await recover(sub, code, await newPasskey())).text()).toBe("wrong_code");
    // The old passkeys can't confirm anything; the new one can.
    const o = (await (await post("/passkeys/options", await stale(sub))).json()) as Options;
    const late = await post("/passkeys", await stale(sub), { registration: await (await newPasskey()).register(o.registration, ORIGIN), assertion: await second.assert(o.authentication, ORIGIN) });
    expect(await late.text()).toBe("assertion_required");
    await addAnother(sub, fresh);
  });

  it("answers a recovery ceremony once, and never with no code on file", async () => {
    const sub = crypto.randomUUID();
    const pk = await newPasskey();
    expect(await (await recover(sub, "0".repeat(26), pk)).text()).toBe("wrong_code");
    const token = await mint({ sub });
    const opts = (await (await post("/passkeys/recover/options", token)).json()) as Options;
    await post("/passkeys/recover", token, { code: "x", registration: await pk.register(opts.registration, ORIGIN) });
    const again = await post("/passkeys/recover", token, { code: "x", registration: await pk.register(opts.registration, ORIGIN) });
    expect(await again.text()).toBe("no_ceremony");
  });

  it("tells each of the person's rooms: a member.passkeys_reset event, and their open step-ups dropped", async () => {
    const { sub, code } = await enrolled();
    const token = await mint({ sub });
    const room = await create(token);
    const stub = env.ROOM.getByName(room) as DurableObjectStub<RoomDO>;
    await runInDurableObject(stub, (_i, st) => {
      st.storage.sql.exec("INSERT INTO step_ups (actor, decision, challenge, payload_digest, origin, rp_id, creds, expires_at) VALUES (?, 'd1', 'c', 'p', ?, 'wf.example', '[]', ?)",
        `user:${sub}`, ORIGIN, Date.now() + 60_000);
    });
    expect((await recover(sub, code, await newPasskey())).status).toBe(201);
    await deliver();
    const after = await runInDurableObject(stub, (_i, st) => ({
      steps: st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM step_ups").one().n,
      events: st.storage.sql.exec<EventRow>("SELECT * FROM events WHERE kind = 'member.passkeys_reset'").toArray(),
    }));
    expect(after.steps).toBe(0);
    expect(after.events.map((e) => [e.actor, e.subject, e.tier, JSON.parse(e.body)])).toEqual([
      [`user:${sub}`, `user:${sub}`, "know", { member: `user:${sub}`, method: "code", removed: 1 }],
    ]);
    expect((await stub.verify()).ok).toBe(true);
  });

  it("removes a passkey with an assertion bound to that removal, but never the last one", async () => {
    const { sub, pk } = await enrolled();
    const last = await post("/passkeys/confirm", await stale(sub), { purpose: "remove", id: pk.id });
    expect([last.status, await last.text()]).toEqual([409, "last_passkey"]);
    const second = await addAnother(sub, pk);
    // A confirmation opened to replace the code can't remove anything.
    const forCode = await confirm(sub, { purpose: "code" }, pk);
    expect(await (await post("/passkeys/remove", forCode.token, { id: second.id, assertion: forCode.assertion })).text()).toBe("no_ceremony");
    const other = await confirm(sub, { purpose: "remove", id: pk.id }, second);
    expect(await (await post("/passkeys/remove", other.token, { id: second.id, assertion: other.assertion })).text()).toBe("no_ceremony");
    // The passkey being removed can't vouch for its own removal: it isn't offered, and its assertion is refused.
    const opened = (await (await post("/passkeys/confirm", await stale(sub), { purpose: "remove", id: second.id })).json()) as { authentication: { allowCredentials: { id: string }[] } };
    expect(opened.authentication.allowCredentials.map((c) => c.id)).toEqual([pk.id]);
    const self = await confirm(sub, { purpose: "remove", id: second.id }, second);
    expect(await (await post("/passkeys/remove", self.token, { id: second.id, assertion: self.assertion })).text()).toBe("same_passkey");
    const ok = await confirm(sub, { purpose: "remove", id: second.id }, pk);
    expect((await post("/passkeys/remove", ok.token, { id: second.id, assertion: ok.assertion })).status).toBe(204);
    expect(await ids(sub)).toEqual([pk.id]);
    expect(await (await post("/passkeys/confirm", await stale(sub), { purpose: "remove", id: second.id })).text()).toBe("unknown_passkey");
    expect((await post("/passkeys/confirm", await stale(sub), { purpose: "remove" })).status).toBe(400);
  });

  it("replaces the code with an assertion; only the new one recovers", async () => {
    const { sub, pk, code } = await enrolled();
    const c = await confirm(sub, { purpose: "code" }, pk);
    const res = await post("/passkeys/recovery-code", c.token, { assertion: c.assertion });
    expect([res.status, res.headers.get("Cache-Control")]).toEqual([201, "no-store"]);
    const next = ((await res.json()) as { recovery_code: string }).recovery_code;
    expect(next).toMatch(CODE);
    expect(await (await post("/passkeys/recovery-code", c.token, { assertion: c.assertion })).text()).toBe("no_ceremony");
    expect(await (await recover(sub, code, await newPasskey())).text()).toBe("wrong_code");
    expect((await recover(sub, next, await newPasskey())).status).toBe(201);
  });

  it("sends a room the index gains a person in after their recovery their generation but not the reset, and a room logs each reset once", async () => {
    const { sub, code } = await enrolled();
    const principal = `user:${sub}`;
    expect((await recover(sub, code, await newPasskey())).status).toBe(201);
    await deliver();
    // An index sync that adds them to a room late, as a lagging push would.
    const token = await mint({ sub });
    const room = await create(token);
    // The sync that backfilled the room's notices scheduled their delivery: its alarm alone delivers them.
    await vi.waitFor(async () => expect(await pending()).toBe(0), { timeout: 4_000, interval: 50 });
    const stub = env.ROOM.getByName(room) as DurableObjectStub<RoomDO>;
    const resets = () => runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events WHERE kind = 'member.passkeys_reset'").one().n);
    // They joined after the reset, so the room never shows it; but it learns their generation.
    expect(await resets()).toBe(0);
    expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ gen: number }>("SELECT gen FROM passkey_gens WHERE actor = ?", principal).one().gen)).toBe(1);
    // A room told of a reset logs it once however often it is told.
    await stub.passkeysChanged(principal, 1, { removed: 1 });
    await stub.passkeysChanged(principal, 1, { removed: 1 });
    expect(await runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events WHERE kind = 'member.passkeys_reset'").one().n)).toBe(1);
  });

  it("refuses to add a passkey on an assertion from one that was dropped while the add was in flight", async () => {
    const { sub, pk } = await enrolled();
    const token = await stale(sub);
    const o = (await (await post("/passkeys/options", token)).json()) as Options;
    // A recovery lands meanwhile: pk is gone and another passkey is the person's only one.
    await runInDurableObject(workspaceDO(), (_i, st) => {
      st.storage.sql.exec("DELETE FROM passkeys WHERE principal = ?", `user:${sub}`);
      st.storage.sql.exec("INSERT INTO passkeys (id, principal, public_key, transports, created_at) VALUES (?, ?, 'k', '[]', 0)", `new-${sub}`, `user:${sub}`);
    });
    const r = await post("/passkeys", token, { registration: await (await newPasskey()).register(o.registration, ORIGIN), assertion: await pk.assert(o.authentication, ORIGIN) });
    expect([r.status, await r.text()]).toEqual([409, "assertion_required"]);
  });

  // Every verification succeeds against what it read, and then, before the caller decides, `change` runs, as a
  // recovery landing during the await would.
  const changeAfterVerify = (change: ((sql: SqlStorage) => void) | null) => runInDurableObject(workspaceDO(), (i: unknown, st) => {
    const w = i as { verifyOwn: (...a: unknown[]) => Promise<string | null>; __verifyOwn?: (...a: unknown[]) => Promise<string | null> };
    w.__verifyOwn ??= w.verifyOwn;
    const orig = w.__verifyOwn;
    w.verifyOwn = change ? async (...a: unknown[]) => {
      const key = await orig.apply(w, a);
      change(st.storage.sql);
      return key;
    } : orig;
  });

  for (const [what, change] of [
    // Left as is, a key swap alone would also move the generation; this case pins the key check on its own.
    ["re-registered its id under a new key", (id: string, _principal: string) => (sql: SqlStorage) => {
      sql.exec("UPDATE passkeys SET public_key = 'swapped' WHERE id = ?", id);
    }],
    ["re-registered it unchanged", (_id: string, principal: string) => (sql: SqlStorage) => {
      sql.exec("INSERT INTO passkey_gens (principal, gen) VALUES (?, 1) ON CONFLICT (principal) DO UPDATE SET gen = gen + 1", principal);
    }],
  ] as const) {
    it(`refuses an add, a new code or a removal confirmed by a passkey a recovery ${what} while it was verified`, async () => {
      const { sub, pk } = await enrolled();
      const second = await addAnother(sub, pk);
      const key = await runInDurableObject(workspaceDO(), (_i, st) => st.storage.sql.exec<{ public_key: string }>("SELECT public_key FROM passkeys WHERE id = ?", pk.id).one().public_key);
      const restore = () => runInDurableObject(workspaceDO(), (_i, st) => { st.storage.sql.exec("UPDATE passkeys SET public_key = ? WHERE id = ?", key, pk.id); });
      const codeBefore = await runInDurableObject(workspaceDO(), (_i, st) =>
        st.storage.sql.exec<{ code_hash: string }>("SELECT code_hash FROM passkey_recovery WHERE principal = ?", `user:${sub}`).one().code_hash);
      try {
        await changeAfterVerify(change(pk.id, `user:${sub}`));
        const token = await stale(sub);
        const o = (await (await post("/passkeys/options", token)).json()) as Options;
        const added = await post("/passkeys", token, { registration: await (await newPasskey()).register(o.registration, ORIGIN), assertion: await pk.assert(o.authentication, ORIGIN) });
        expect([added.status, await added.text()]).toEqual([409, "assertion_required"]);
        await restore();
        const c = await confirm(sub, { purpose: "code" }, pk);
        const coded = await post("/passkeys/recovery-code", c.token, { assertion: c.assertion });
        expect([coded.status, await coded.text()]).toEqual([409, "invalid"]);
        await restore();
        const rm = await confirm(sub, { purpose: "remove", id: second.id }, pk);
        const removed = await post("/passkeys/remove", rm.token, { id: second.id, assertion: rm.assertion });
        expect([removed.status, await removed.text()]).toEqual([409, "invalid"]);
        await restore();
      } finally {
        await changeAfterVerify(null);
      }
      expect(await ids(sub)).toEqual([pk.id, second.id].sort());
      // The code a recovery would have issued stands.
      expect(await runInDurableObject(workspaceDO(), (_i, st) =>
        st.storage.sql.exec<{ code_hash: string }>("SELECT code_hash FROM passkey_recovery WHERE principal = ?", `user:${sub}`).one().code_hash)).toBe(codeBefore);
    });
  }

  it("lets a code issued while a replacement was verified stand, so the slower one hands back no dead code", async () => {
    const { sub, pk } = await enrolled();
    const principal = `user:${sub}`;
    try {
      // Another replacement lands during this one's verification.
      await changeAfterVerify((sql) => { sql.exec("UPDATE passkey_recovery SET code_hash = ? WHERE principal = ?", "f".repeat(64), principal); });
      const c = await confirm(sub, { purpose: "code" }, pk);
      const res = await post("/passkeys/recovery-code", c.token, { assertion: c.assertion });
      expect([res.status, await res.text()]).toEqual([409, "invalid"]);
    } finally {
      await changeAfterVerify(null);
    }
    expect(await runInDurableObject(workspaceDO(), (_i, st) =>
      st.storage.sql.exec<{ code_hash: string }>("SELECT code_hash FROM passkey_recovery WHERE principal = ?", principal).one().code_hash)).toBe("f".repeat(64));
  });

  it("queues a notice for every room the person is in, past the GET /rooms listing cap, and delivers them in batches", async () => {
    const { sub, pk } = await enrolled();
    const second = await addAnother(sub, pk);
    await runInDurableObject(workspaceDO(), (_i, st) => {
      for (let n = 0; n < 205; n++) st.storage.sql.exec("INSERT INTO room_members (room, principal) VALUES (?, ?)", crypto.randomUUID(), `user:${sub}`);
    });
    const rm = await confirm(sub, { purpose: "remove", id: second.id }, pk);
    expect((await post("/passkeys/remove", rm.token, { id: second.id, assertion: rm.assertion })).status).toBe(204);
    // Queued in the removal's own transaction, before any room is told.
    expect(await pending()).toBeGreaterThan(PASSKEY_NOTICE_BATCH);
    await deliver();
  });

  it("arms delivery on startup for notices queued with no alarm, as when the isolate died before setting one", async () => {
    await deliver();
    await runInDurableObject(workspaceDO(), async (_i, st) => {
      st.storage.sql.exec("INSERT INTO passkey_outbox (principal, room, gen) VALUES (?, ?, 1)", `user:${crypto.randomUUID()}`, crypto.randomUUID());
      await st.storage.deleteAlarm();
    });
    await evictDurableObject(workspaceDO());
    // The first call after the restart runs the constructor, which sets the alarm; nothing else does.
    await vi.waitFor(async () => expect(await pending()).toBe(0), { timeout: 4_000, interval: 50 });
  });

  it("allows RECOVERY_RATE recoveries per RECOVERY_WINDOW_MS per person, then refuses before any passkey changes", async () => {
    const first = await enrolled();
    const sub = first.sub;
    let code = first.code;
    for (let n = 0; n < RECOVERY_RATE; n++) {
      const r = await recover(sub, code, await newPasskey());
      expect(r.status).toBe(201);
      code = ((await r.json()) as { recovery_code: string }).recovery_code;
    }
    const before = await ids(sub);
    const refused = await recover(sub, code, await newPasskey());
    expect([refused.status, await refused.text()]).toEqual([409, "recovery_limit"]);
    expect(await ids(sub)).toEqual(before);
    // Once the window has moved on, they can again.
    await runInDurableObject(workspaceDO(), (_i, st) => { st.storage.sql.exec("UPDATE passkey_recoveries SET at = at - ? WHERE principal = ?", RECOVERY_WINDOW_MS, `user:${sub}`); });
    expect((await recover(sub, code, await newPasskey())).status).toBe(201);
    await deliver();
  });

  it("keeps someone who held passkeys before #110 enrolled, with no code until they make one, and a fresh sign-in alone can't re-bootstrap", async () => {
    const sub = crypto.randomUUID();
    const principal = `user:${sub}`;
    await runInDurableObject(workspaceDO(), (_i, st) => {
      st.storage.sql.exec("INSERT INTO passkeys (id, principal, public_key, transports, created_at) VALUES (?, ?, 'k', '[]', 0)", `old-${sub}`, principal);
    });
    // The constructor's migration marks them enrolled; run it the way a restart would.
    await evictDurableObject(workspaceDO());
    expect(await (await get("/passkeys", await stale(sub))).json()).toMatchObject({ recovery_code: false });
    await runInDurableObject(workspaceDO(), (_i, st) => { st.storage.sql.exec("DELETE FROM passkeys WHERE principal = ?", principal); });
    const res = await post("/passkeys/options", await mint({ sub }));
    expect([res.status, await res.text()]).toEqual([409, "recovery_required"]);
  });

  // Last: a room RPC that throws inside WorkspaceDO's alarm leaves the test runtime unable to evict it afterwards.
  it("keeps a recovery's reset notice but replaces an undelivered removal's, and retries a failing room before dropping it", async () => {
    const principal = `user:${crypto.randomUUID()}`;
    const room = crypto.randomUUID();
    const rows = () => runInDurableObject(workspaceDO(), (_i, st) =>
      st.storage.sql.exec<{ gen: number; removed: number | null; attempts: number }>("SELECT gen, removed, attempts FROM passkey_outbox WHERE principal = ? ORDER BY gen", principal).toArray());
    await runInDurableObject(workspaceDO(), (i: unknown, st) => {
      st.storage.sql.exec("INSERT INTO room_members (room, principal) VALUES (?, ?)", room, principal);
      const w = i as { queueNotices(p: string, gen: number, reset: { removed: number } | null): void };
      w.queueNotices(principal, 1, null);
      w.queueNotices(principal, 2, { removed: 3 });
      w.queueNotices(principal, 3, null);
      w.queueNotices(principal, 4, null);
    });
    expect((await rows()).map((r) => [r.gen, r.removed])).toEqual([[2, 3], [4, null]]);
    // A notice the room refuses (here a generation it rejects) is retried, then dropped.
    await runInDurableObject(workspaceDO(), (_i, st) => {
      st.storage.sql.exec("DELETE FROM passkey_outbox WHERE principal = ?", principal);
      st.storage.sql.exec("INSERT INTO passkey_outbox (principal, room, gen, removed, attempts) VALUES (?, ?, -1, NULL, ?)",
        principal, room, PASSKEY_NOTICE_ATTEMPTS - 2);
      return st.storage.setAlarm(Date.now());
    });
    // It fails, stays with one more attempt counted and a retry scheduled, then its last attempt fails and it goes.
    await vi.waitFor(async () => expect((await rows())[0]?.attempts).toBe(PASSKEY_NOTICE_ATTEMPTS - 1), { timeout: 4_000, interval: 20 });
    // A change queued while that retry waits out its backoff doesn't wait with it.
    const other = `user:${crypto.randomUUID()}`;
    const alarm = await runInDurableObject(workspaceDO(), async (i: unknown, st) => {
      expect(await st.storage.getAlarm()).toBeGreaterThan(Date.now() + 1_000);
      st.storage.sql.exec("INSERT INTO room_members (room, principal) VALUES (?, ?)", crypto.randomUUID(), other);
      const w = i as { queueNotices(p: string, gen: number, reset: null): void; scheduleNotices(): Promise<void> };
      w.queueNotices(other, 1, null);
      await w.scheduleNotices();
      return st.storage.getAlarm();
    });
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now());
    await deliver();
  });
});

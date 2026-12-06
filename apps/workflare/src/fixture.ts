// FixtureDO: replays friday() into one minted room as its five agents (issue #36). Dev and preview only: the Worker's
// /rooms/:id/fixture route exists only when WF_FIXTURES is "1", so production never reaches this class.
// - One FixtureDO per room, named by the room id, and one replay per room, ever. start() claims it before any await.
// - The member who starts the replay sponsors all five agents. start() admits each with a key pair made for this
//   replay (RoomDO.addAgent) and grants it the kinds its steps send plus run.stop (RoomDO.grant). The fixture's people
//   are never minted, and their message.post steps are skipped: re-attributing them would put words in a real
//   member's name.
// - Each agent signs in on its own socket (issue #35) and sends each step as a signed command (issue #34). Steps go
//   one at a time in scenario order, each awaiting its ack, so the room appends them in that order. A decision.request
//   step sends its payload beside the body, with the body's payload_digest computed for this room and run (issue #83).
// - The alarm drives the replay. Its state lives in SQL, so an eviction loses only open sockets, which the next alarm
//   reopens. command_ids are fx-<nonce>-<step>, so a step re-sent after a lost ack gets the room's stored outcome.
// - The replay always ends: finished after its last step; failed on any refused command or refused socket (an agent
//   removed with its sponsor, issue #42), or after MAX_FAILURES alarms in a row that could not send; or stopped by its
//   starter. stop() deletes the alarm before any await, then sends
//   run.stop for each run the replay started. A finished replay leaves its runs as the scenario leaves them (Rook
//   drifting, Kestrel and Thrush waiting on decisions) until its starter stops it; grants last GRANT_HOLD_MS past the
//   last step for that, and when they lapse the room stops whatever is still open (grant_ended, issue #72).
// - Clock: event ts is the room's wall clock, and drift (issue #37) scores wall-clock minutes, unscaled. The route
//   replays at speed 1, so drift sees the scenario as written. Tests pass a higher speed to start() and score no drift.
// - Pacing: at most PACE_LIMIT commands per agent per PACE_WINDOW_MS, under RoomDO's RATE_LIMIT per RATE_WINDOW_MS with
//   margin for delivery delay. Send times are kept in SQL, so an eviction can't reset the pace.
// - Proposals (issue #87): propose() has one more agent, Quill (PROPOSER), outside the replay, propose a doc edit for
//   the member who asks, who sponsors it: it admits Quill once with its own key, grants it PROPOSER_ACTIONS for
//   PROPOSER_GRANT_MS (a fresh grant each call), then sends run.start, has the doc's DocDO stage the edit, and sends
//   decision.request {action: doc.edit} with payload {doc, update}. The run waits on that decision like any other.
import { DurableObject } from "cloudflare:workers";
import { DOC_EDIT_ACTION, commandDigest, decisionDigest, sha256Hex, signingPayload } from "@workflare/events";
import { friday, timeline } from "@workflare/fixtures";
import { AgentSocket, b64url } from "./agent-socket.ts";
import { ROOM_ID } from "./ids.ts";
import { RATE_LIMIT, RATE_WINDOW_MS } from "./limits.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS replay (id INTEGER PRIMARY KEY CHECK (id = 1), room TEXT NOT NULL, sponsor TEXT NOT NULL,
  speed REAL NOT NULL, started_at INTEGER NOT NULL, nonce TEXT NOT NULL, state TEXT NOT NULL, played INTEGER NOT NULL,
  failures INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, key_id TEXT NOT NULL, private_jwk TEXT NOT NULL,
  grant_id TEXT NOT NULL, grant_rev INTEGER NOT NULL, run TEXT, sent TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS proposer (id TEXT PRIMARY KEY, key_id TEXT NOT NULL, public_key TEXT NOT NULL, private_jwk TEXT NOT NULL, sponsor TEXT NOT NULL);
`;
/** The agent that proposes doc edits on request (issue #87), and what its grant allows. */
export const PROPOSER = "agent:quill";
const PROPOSER_ACTIONS = ["run.start", "decision.request", "run.stop", "run.finish"];
const PROPOSER_GRANT_MS = 2 * 3_600_000;
export type Proposed = { ok: true; decision: string } | { ok: false; reason: string };

const FRIDAY = friday();
const MAX_SPEED = 10_000;
const PACE_LIMIT = RATE_LIMIT - 5;
const PACE_WINDOW_MS = RATE_WINDOW_MS + 1_000;
const GRANT_HOLD_MS = 3_600_000;
const RETRY_MS = 5_000;
const MAX_FAILURES = 5;

type State = "starting" | "running" | "finished" | "stopped" | "failed";
type Replay = { room: string; sponsor: string; speed: number; started_at: number; nonce: string; state: State; played: number; failures: number };
type AgentRow = { id: string; key_id: string; private_jwk: string; grant_id: string; grant_rev: number; run: string | null; sent: string };
type Sent = { outcome: "applied" | "rejected"; reason?: string; run?: string };
export type ReplayStart = { ok: true } | { ok: false; reason: string };

/** friday()'s agent steps with their wall-clock due times. People's steps have no run and are skipped. */
const agentSteps = (r: Replay) => timeline(FRIDAY, { startAt: r.started_at, speed: r.speed }).filter((st) => st.run !== null);

/** When `agent` may next send, given its send times. */
function paceFree(sent: number[], now: number): number {
  const recent = sent.filter((t) => now - t < PACE_WINDOW_MS);
  return recent.length < PACE_LIMIT ? now : recent[recent.length - PACE_LIMIT]! + PACE_WINDOW_MS;
}

/** The room refused an agent's socket: the agent is no longer a live member, so no later alarm can send as it. */
class Refused extends Error {}

export class FixtureDO extends DurableObject<Env> {
  private queue: Promise<void> = Promise.resolve();
  private readonly sockets = new Map<string, AgentSocket>();
  private readonly keys = new Map<string, CryptoKey>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { ctx.storage.sql.exec(SCHEMA); });
  }

  /** Starts the replay in `room`, with `sponsor` sponsoring its agents. Server-only RPC: the Worker passes the caller's
   *  Access principal, never a client-named one. RoomDO refuses a sponsor who isn't a user member. */
  async start(room: string, sponsor: string, opts: { speed: number } = { speed: 1 }): Promise<ReplayStart> {
    if (!ROOM_ID.test(room) || this.ctx.id.name !== room) throw new Error("not this room's runner");
    if (!(opts.speed >= 1 && opts.speed <= MAX_SPEED)) throw new Error("bad speed");
    const sql = this.ctx.storage.sql;
    if (this.replay() !== null) return { ok: false, reason: "already_started" };
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)).buffer);
    sql.exec("INSERT INTO replay (id, room, sponsor, speed, started_at, nonce, state, played, failures) VALUES (1, ?, ?, ?, 0, ?, 'starting', 0, 0)",
      room, sponsor, opts.speed, nonce);
    try {
      return await this.enroll(room, sponsor, opts.speed);
    } catch (e) {
      this.failStart("enroll failed");
      throw e;
    }
  }

  /** Admits and grants each agent for `sponsor`, then sets the first alarm. */
  private async enroll(room: string, sponsor: string, speed: number): Promise<ReplayStart> {
    const sql = this.ctx.storage.sql;
    const stub = this.env.ROOM.getByName(room);
    const span = Math.max(...FRIDAY.steps.map((st) => st.at)) / speed;
    for (const a of FRIDAY.agents) {
      const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
      const key = { id: a.id, key_id: "fx-k1", public_key: b64url(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer) };
      const admitted = await stub.addAgent(sponsor, key);
      if (!admitted.ok) return this.failStart(admitted.reason);
      const actions = [...new Set([...FRIDAY.steps.filter((st) => st.actor === a.id).map((st) => st.cmd.kind), "run.stop"])];
      const issued = await stub.grant(sponsor, { principal: a.id, actions, expires_at: Date.now() + span + GRANT_HOLD_MS });
      if (!issued.ok) return this.failStart(issued.reason);
      sql.exec("INSERT INTO agents (id, key_id, private_jwk, grant_id, grant_rev, run, sent) VALUES (?, ?, ?, ?, ?, NULL, '[]')",
        a.id, key.key_id, JSON.stringify(await crypto.subtle.exportKey("jwk", kp.privateKey)), issued.grant.id, issued.grant.rev);
    }
    const now = Date.now();
    sql.exec("UPDATE replay SET state = 'running', started_at = ?", now);
    await this.ctx.storage.setAlarm(now);
    return { ok: true };
  }

  /** Stops the replay for the member who started it: no step is sent after this returns, and each run it started gets
   *  run.stop. False if `principal` didn't start it or it is not running or finished. */
  async stop(principal: string): Promise<boolean> {
    const r = this.replay();
    if (!r || r.sponsor !== principal || (r.state !== "running" && r.state !== "finished")) return false;
    this.ctx.storage.sql.exec("UPDATE replay SET state = 'stopped'");
    void this.ctx.storage.deleteAlarm();
    // After any alarm still sending: it checks the state before each step, so its current step is its last.
    await this.enqueue("stop", async () => {
      for (const a of this.agents().filter((x) => x.run !== null)) {
        const sent = await this.send(r, a, `fx-${r.nonce}-stop-${a.id.slice(6)}`, "run.stop", `run:${a.run}`, { reason: "replay_stopped" })
          .catch((e: unknown) => ({ outcome: "rejected", reason: String(e) }) as Sent);
        if (sent.outcome !== "applied") console.error(`run.stop for ${a.id} refused: ${sent.reason}`);
      }
      this.closeSockets();
    });
    return true;
  }

  /** Has Quill propose `edit` to doc `edit.doc` in `room`, sponsored by `sponsor` (issue #87). Server-only RPC: the
   *  Worker passes the caller's Access principal. RoomDO refuses a sponsor who isn't a user member, or isn't Quill's. */
  async propose(room: string, sponsor: string, edit: { doc: string; find: string; replace: string }): Promise<Proposed> {
    if (!ROOM_ID.test(room) || this.ctx.id.name !== room) throw new Error("not this room's runner");
    let out: Proposed = { ok: false, reason: "unavailable" };
    await this.enqueue("proposal", async () => {
      const stub = this.env.ROOM.getByName(room);
      const sql = this.ctx.storage.sql;
      let row = sql.exec<{ id: string; key_id: string; public_key: string; private_jwk: string; sponsor: string }>("SELECT * FROM proposer").toArray()[0];
      if (!row) {
        const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
        row = { id: PROPOSER, key_id: "fx-k1", public_key: b64url(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer),
          private_jwk: JSON.stringify(await crypto.subtle.exportKey("jwk", kp.privateKey)), sponsor };
      }
      const admitted = await stub.addAgent(sponsor, { id: row.id, key_id: row.key_id, public_key: row.public_key });
      if (!admitted.ok && admitted.reason !== "already_member") { out = { ok: false, reason: admitted.reason }; return; }
      // Quill's sponsor is fixed when the room admits it, so only the member who first had it propose may again.
      if (row.sponsor !== sponsor) { out = { ok: false, reason: "not_sponsor" }; return; }
      sql.exec("INSERT OR IGNORE INTO proposer (id, key_id, public_key, private_jwk, sponsor) VALUES (?, ?, ?, ?, ?)",
        row.id, row.key_id, row.public_key, row.private_jwk, row.sponsor);
      const issued = await stub.grant(sponsor, { principal: row.id, actions: PROPOSER_ACTIONS, expires_at: Date.now() + PROPOSER_GRANT_MS });
      if (!issued.ok) { out = { ok: false, reason: issued.reason }; return; }
      const agent: AgentRow = { id: row.id, key_id: row.key_id, private_jwk: row.private_jwk, grant_id: issued.grant.id, grant_rev: issued.grant.rev, run: null, sent: "[]" };
      const r = { room } as Replay;
      const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)).buffer);
      // A fresh grant signs on the existing socket too: the room checks each command's grant, not the socket's.
      const started = await this.send(r, agent, `fx-${nonce}-start`, "run.start", `room:${room}`,
        { brief_digest: await sha256Hex(`${edit.find}\u0000${edit.replace}`), budget_micros: 0 });
      if (started.outcome !== "applied" || started.run === undefined) { out = { ok: false, reason: started.reason ?? "run_refused" }; return; }
      const subject = `run:${started.run}`;
      const staged = await this.env.DOC.getByName(`${room}:${edit.doc}`).stageProposal({ find: edit.find, replace: edit.replace });
      if (!staged.ok) {
        await this.send(r, agent, `fx-${nonce}-stop`, "run.stop", subject, { reason: staged.reason.slice(0, 32) });
        out = { ok: false, reason: staged.reason };
        return;
      }
      const payload = { doc: edit.doc, update: staged.digest };
      const decision = `fx-${nonce}-ask`;
      const asked = await this.send(r, agent, decision, "decision.request", subject, { action: DOC_EDIT_ACTION, blast_radius: 1, reversible: true, payload,
        payload_digest: await decisionDigest({ room, action: DOC_EDIT_ACTION, subject, payload }) });
      if (asked.outcome !== "applied") {
        await this.send(r, agent, `fx-${nonce}-stop`, "run.stop", subject, { reason: "proposal_refused" });
        out = { ok: false, reason: asked.reason ?? "proposal_refused" };
        return;
      }
      out = { ok: true, decision };
    });
    return out;
  }

  status(): { state: State; played: number; total: number } | null {
    const r = this.replay();
    return r && { state: r.state, played: r.played, total: agentSteps(r).length };
  }

  override async alarm(): Promise<void> {
    await this.enqueue("replay", () => this.play());
  }

  /** Sends every step that is due and paced, then sets the alarm for the next one. */
  private async play(): Promise<void> {
    const r = this.replay();
    if (!r || r.state !== "running") return;
    const steps = agentSteps(r);
    const sql = this.ctx.storage.sql;
    let next = Date.now();
    try {
      while (r.played < steps.length) {
        if (this.replay()?.state !== "running") return;
        const step = steps[r.played]!;
        const agent = this.agents().find((a) => a.id === step.actor)!;
        const now = Date.now();
        const sent = JSON.parse(agent.sent) as number[];
        next = Math.max(step.due, paceFree(sent, now));
        if (next > now) break;
        const subject = step.cmd.kind === "run.start" ? `room:${r.room}` : `run:${agent.run}`;
        // A decision's payload rides beside its body, and its digest names this room and run (issue #83).
        const body = step.payload === undefined ? step.cmd.body : { ...step.cmd.body, payload: step.payload,
          payload_digest: await decisionDigest({ room: r.room, action: step.cmd.body["action"] as string, subject, payload: step.payload }) };
        const out = await this.send(r, agent, `fx-${r.nonce}-${r.played}`, step.cmd.kind, subject, body);
        if (out.outcome !== "applied") return this.fail(`step ${r.played} refused: ${out.reason}`);
        sql.exec("UPDATE agents SET sent = ?, run = coalesce(?, run) WHERE id = ?",
          JSON.stringify([...sent.filter((t) => now - t < PACE_WINDOW_MS), now]), out.run ?? null, agent.id);
        sql.exec("UPDATE replay SET played = ?, failures = 0", ++r.played);
      }
    } catch (e) {
      if (e instanceof Refused || ++r.failures >= MAX_FAILURES) return this.fail(`step ${r.played}: ${String(e)}`);
      console.error(`replay step ${r.played} failed; retrying`, e);
      sql.exec("UPDATE replay SET failures = ?", r.failures);
      this.closeSockets();
      next = Date.now() + RETRY_MS;
    }
    if (this.replay()?.state !== "running") return;
    if (r.played === steps.length) {
      sql.exec("UPDATE replay SET state = 'finished'");
      this.closeSockets();
      return;
    }
    await this.ctx.storage.setAlarm(next);
  }

  /** Sends one signed command as `agent` and waits for its ack. For an applied run.start, `run` is the run the room minted. */
  private async send(r: Replay, agent: AgentRow, command_id: string, kind: string, subject: string, body: Record<string, unknown>): Promise<Sent> {
    const c = await this.socket(r.room, agent);
    const cmd = { kind, subject, body };
    const cmd_digest = await commandDigest({ command_id, ...cmd });
    const payload = signingPayload({ room_id: r.room, command_id, cmd_digest, grant_id: agent.grant_id, grant_rev: agent.grant_rev });
    const sig = b64url(await crypto.subtle.sign("Ed25519", await this.key(agent), payload));
    c.runs.clear();
    const answer = c.next((f) => (f.t === "ack" || f.t === "err") && f.command_id === command_id ? { v: f } : undefined);
    c.ws.send(JSON.stringify({ t: "cmd", command_id, cmd, auth: { grant_id: agent.grant_id, grant_rev: agent.grant_rev, sig } }));
    const a = await answer;
    if (a.t === "err") return { outcome: "rejected", reason: a.code };
    if (a.t !== "ack" || a.outcome !== "applied" || kind !== "run.start") return { outcome: a.outcome, ...(a.reason ? { reason: a.reason } : {}) };
    const seq = a.seqs[0]!;
    let run = c.runs.get(seq);
    // A re-sent run.start is answered from the room's commands table with no event; ask for the event it appended.
    if (run === undefined) {
      const ev = c.next((f) => f.t === "ev" && f.ev.seq === seq ? { v: f.ev.run } : undefined);
      c.ws.send(JSON.stringify({ t: "catchup", after: seq - 1 }));
      run = await ev;
    }
    if (run === null) throw new Error("run.started without a run");
    return { outcome: "applied", run };
  }

  /** `agent`'s open socket, or a new one signed in to the room's challenge. */
  private async socket(room: string, agent: AgentRow): Promise<AgentSocket> {
    const held = this.sockets.get(agent.id);
    if (held && !held.closed) return held;
    // after = MAX_SAFE_INTEGER: no catch-up page, only events appended from now on.
    const res = await this.env.ROOM.getByName(room).fetch(`https://wf-app/rooms/${room}/ws?after=${Number.MAX_SAFE_INTEGER}`, {
      headers: { Upgrade: "websocket", "x-wf-room": room, "x-wf-agent": agent.id },
    });
    if (!res.webSocket) throw res.status === 403 ? new Refused(`${agent.id} is not a live member`) : new Error(`agent socket refused: ${res.status}`);
    const c = new AgentSocket(res.webSocket);
    await c.signIn(room, agent.id, agent.key_id, await this.key(agent));
    this.sockets.set(agent.id, c);
    return c;
  }

  private async key(agent: AgentRow): Promise<CryptoKey> {
    let k = this.keys.get(agent.id);
    if (!k) this.keys.set(agent.id, k = await crypto.subtle.importKey("jwk", JSON.parse(agent.private_jwk) as JsonWebKey, { name: "Ed25519" }, false, ["sign"]));
    return k;
  }

  private failStart(reason: string): ReplayStart {
    this.ctx.storage.sql.exec("UPDATE replay SET state = 'failed'");
    return { ok: false, reason };
  }

  private fail(why: string): void {
    console.error(`replay failed: ${why}`);
    this.ctx.storage.sql.exec("UPDATE replay SET state = 'failed' WHERE state = 'running'");
    this.closeSockets();
  }

  private closeSockets(): void {
    for (const c of this.sockets.values()) c.close("replay over");
    this.sockets.clear();
  }

  private replay(): Replay | null {
    return this.ctx.storage.sql.exec<Replay>("SELECT * FROM replay").toArray()[0] ?? null;
  }

  private agents(): AgentRow[] {
    return this.ctx.storage.sql.exec<AgentRow>("SELECT * FROM agents ORDER BY rowid").toArray();
  }

  private enqueue(what: string, fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn);
    this.queue = run.catch((e: unknown) => console.error(`${what} failed`, e));
    return run;
  }
}

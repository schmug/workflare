import { describe, expect, it } from "vitest";
import { evaluate, initialState, type DriftState } from "@workflare/drift";
import { COMMAND_EVENTS } from "@workflare/events";
import { friday, MIN } from "@workflare/fixtures";
import { decisions, lapsedGrants, rail, runDetail, statusLine, stopNotices, timeline, type LogEvent, type Roster } from "../src/index.ts";

const s = friday();
const NOW = s.start_ts + 18 * MIN; // 3:42pm
const roster: Roster = {
  people: s.people,
  agents: s.agents.map(({ id, name, sponsor }) => ({ id, name, sponsor })),
};

/** The room log for the fixture up to `untilMin`: every command's event, plus system:drift events from the 60 s loop. */
function logUntil(untilMin: number): LogEvent[] {
  const evs: LogEvent[] = s.steps
    .filter((st) => st.at <= untilMin * MIN)
    .map((st) => ({
      ts: s.start_ts + st.at, kind: COMMAND_EVENTS[st.cmd.kind], actor: st.actor, run: st.run,
      subject: st.run ? `run:${st.run}` : `room:${s.room}`, body: JSON.stringify(st.cmd.body),
      cost_micros: typeof st.cmd.body["cost_micros"] === "number" ? st.cmd.body["cost_micros"] : null,
    }));
  for (const a of s.agents) {
    let state: DriftState = initialState();
    for (let m = 1; m <= untilMin; m++) {
      const now = s.start_ts + m * MIN;
      const r = evaluate(state, evs.filter((e) => e.run === a.run && e.ts <= now), now);
      state = r.state;
      if (r.emit) evs.push({ ts: now, kind: r.emit.kind, actor: "system:drift", run: a.run, subject: `run:${a.run}`, body: JSON.stringify(r.emit.body), cost_micros: null });
    }
  }
  return evs.sort((x, y) => x.ts - y.ts);
}
const log = logUntil(18);

describe("rail", () => {
  it("derives each agent's dot from the log alone: waiting on a decision, drifting, or running", () => {
    const r = rail(log, roster, NOW);
    expect(Object.fromEntries(r.agents.map((a) => [a.name, a.state]))).toEqual({
      Kestrel: "needs", Thrush: "needs", Wren: "running", Heron: "running", Rook: "drift",
    });
    expect(r.people.map((p) => p.name)).toEqual(["Schmug", "Dana", "Priya", "Marcus"]);
  });

  it("shows Rook running, not drifting, before the scorer has flagged it", () => {
    const early = logUntil(10);
    expect(rail(early, roster, s.start_ts + 10 * MIN).agents.find((a) => a.name === "Rook")!.state).toBe("running");
  });
});

describe("status line", () => {
  it("reads N running · M waiting on you · $X today · Supervising k of 5 from the log", () => {
    const line = statusLine(log, roster, { viewer: "user:marcus", now: NOW, budget: 5 });
    const spent = log.reduce((sum, e) => sum + (e.cost_micros ?? 0), 0);
    expect(line).toEqual({ running: 3, waiting: 2, spentMicros: spent, supervising: 1, budget: 5 });
    expect(line.running).toBe(3);
  });

  it("counts a model call that lands after the last clock tick toward today's spend", () => {
    const call: LogEvent = {
      ts: NOW + 5_000, kind: "run.model_called", actor: "agent:lark", run: "r-late", subject: "run:r-late", body: "{}", cost_micros: 30,
    };
    const before = statusLine(log, roster, { viewer: "user:marcus", now: NOW, budget: 5 }).spentMicros;
    expect(statusLine([...log, call], roster, { viewer: "user:marcus", now: NOW, budget: 5 }).spentMicros).toBe(before + 30);
  });
});

describe("timeline", () => {
  it("draws Rook's whole run as activity without output, with a tick per tool call", () => {
    const lane = timeline(log, roster, NOW).find((l) => l.name === "Rook")!;
    expect(lane.segments).toHaveLength(1);
    expect(lane.segments[0]).toMatchObject({ kind: "activity", from: s.start_ts, to: NOW });
    expect(lane.segments[0]!.ticks).toHaveLength(23);
  });

  it("draws a short open stretch as running, so only a long silence reads as activity without output", () => {
    const wren = timeline(logUntil(17), roster, s.start_ts + 17 * MIN).find((l) => l.name === "Wren")!;
    expect(wren.segments.map((g) => g.kind)).toEqual(["output", "output", "output", "output", "running"]);
    const rookAt4 = timeline(logUntil(4), roster, s.start_ts + 4 * MIN).find((l) => l.name === "Rook")!;
    expect(rookAt4.segments.map((g) => g.kind)).toEqual(["running"]);
  });

  it("draws Heron as output segments ending at each slide, and Kestrel's tail as waiting", () => {
    const lanes = timeline(log, roster, NOW);
    const heron = lanes.find((l) => l.name === "Heron")!;
    expect(heron.segments.filter((g) => g.kind === "output")).toHaveLength(6);
    const kestrel = lanes.find((l) => l.name === "Kestrel")!;
    expect(kestrel.segments.map((g) => g.kind)).toEqual(["output", "waiting"]);
  });

  it("leaves only Rook drawn as activity once the replay has ended (issue #75)", () => {
    const later = s.start_ts + s.steps.at(-1)!.at + 30 * MIN;
    const lanes = timeline(log, roster, later);
    const tail = (name: string) => lanes.find((l) => l.name === name)!.segments.at(-1)!.kind;
    expect(tail("Wren")).not.toBe("activity");
    expect(tail("Rook")).toBe("activity");
  });
});

describe("run detail", () => {
  it("opens Rook's run with the repeated reads, the spend, no output, and who authorized it", () => {
    const d = runDetail(log, roster, "run-rook-1", NOW);
    expect(d).toMatchObject({
      agent: "Rook", sponsor: "Marcus", startedAt: s.start_ts, toolCalls: 23, outputs: 0,
      spentMicros: 4_100_000, lastOutputAt: null, state: "drift",
    });
    expect(d.repeated).toEqual([{ target: "package-lock.json", count: 3 }, { target: "npm test", count: 2 }]);
    expect(d.lastCalls.map((c) => c.target)).toEqual(["src/module-23.ts", "src/module-22.ts", "src/module-21.ts"]);
    expect(d.actions).toEqual(["watch", "ask", "stop"]);
  });
});

describe("member stop (issue #50)", () => {
  // Dana stops Rook's drifting run at 3:43pm; Rook is Marcus's agent.
  const stopAt = NOW + MIN;
  const stopped: LogEvent[] = [...log, { ts: stopAt, kind: "run.stopped", actor: "user:dana", sponsor: "user:marcus", run: "run-rook-1",
    subject: "run:run-rook-1", body: JSON.stringify({ reason: "stopped_by_member" }), cost_micros: null }];

  it("tells the run's sponsor who stopped it and why, and no one else", () => {
    expect(stopNotices(stopped, roster, "user:marcus")).toEqual([{ run: "run-rook-1", agent: "Rook", by: "Dana", reason: "stopped_by_member", ts: stopAt }]);
    expect(stopNotices(stopped, roster, "user:dana")).toEqual([]);
    expect(stopNotices(stopped, roster, "user:priya")).toEqual([]);
    expect(stopNotices(log, roster, "user:marcus")).toEqual([]);
  });

  it("shows the run as stopped, by whom, with no actions left", () => {
    const d = runDetail(stopped, roster, "run-rook-1", stopAt);
    expect(d.state).toBe("idle");
    expect(d.stopped).toEqual({ by: "Dana", reason: "stopped_by_member", at: stopAt });
    expect(d.actions).toEqual([]);
    expect(runDetail(log, roster, "run-rook-1", NOW).stopped).toBeNull();
  });
});

describe("model-only run (issue #68)", () => {
  // Lark's run on the deployed app: one model call, one reply, then run.finish.
  const T = 1_790_000_000_000;
  const larkRoster: Roster = { people: [{ id: "user:schmug", name: "Schmug" }], agents: [{ id: "agent:lark", name: "Lark", sponsor: "user:schmug" }] };
  const ev = (dt: number, kind: string, body: Record<string, unknown> = {}, extra: Partial<LogEvent> = {}): LogEvent =>
    ({ ts: T + dt, kind, actor: "agent:lark", run: "r1", subject: "run:r1", body: JSON.stringify(body), cost_micros: null, ...extra });
  const model = (cost: number | null) => ev(1, "run.model_called", { model: "workers-ai/@cf/meta/llama-3.1-8b-instruct", tokens: 68, cost_micros: cost, gateway_log_id: "g1" }, { cost_micros: cost });
  const larkRun = (cost: number | null) => [ev(0, "run.started"), model(cost), ev(2, "run.output", { artifact: "reply:c1", digest: "d" }, { text: "4" }), ev(3, "run.finished")];

  it("lists the model call by model, counts its cost, and shows the reply text and the finish", () => {
    const d = runDetail(larkRun(25), larkRoster, "r1", T + 60_000);
    expect(d).toMatchObject({ calls: 1, toolCalls: 0, modelCalls: 1, spentMicros: 25, unreportedCost: 0, outputs: 1, lastOutputText: "4", ended: { kind: "finished", at: T + 3 } });
    expect(d.lastModelCalls).toEqual([{ ts: T + 1, model: "workers-ai/@cf/meta/llama-3.1-8b-instruct", costMicros: 25 }]);
  });

  it("reports a model call with no cost as unreported, not as zero", () => {
    const d = runDetail(larkRun(null), larkRoster, "r1", T + 60_000);
    expect(d).toMatchObject({ spentMicros: 0, unreportedCost: 1 });
    expect(d.lastModelCalls[0]!.costMicros).toBeNull();
  });

  it("says a stopped run ended by stopping", () => {
    const stopped = [ev(0, "run.started"), model(null), ev(2, "run.stopped", { reason: "model_failed" })];
    expect(runDetail(stopped, larkRoster, "r1", T + 60_000).ended).toEqual({ kind: "stopped", at: T + 2 });
    expect(runDetail(stopped.slice(0, 2), larkRoster, "r1", T + 60_000).ended).toBeNull();
  });
});

describe("decisions (issue #85)", () => {
  const T = s.start_ts;
  const DIGEST = "a".repeat(64);
  const asked = (id: string, run: string, at: number, extra: Record<string, unknown> = {}): LogEvent => ({
    ts: T + at, kind: "decision.requested", actor: "agent:thrush", sponsor: "user:dana", run, subject: `decision:${id}`, cost_micros: null,
    body: JSON.stringify({ action: "mail.send", payload_digest: DIGEST, blast_radius: 40, reversible: false, risk_tier: 2, grant_rev: 3, ...extra }),
  });
  const resolved = (id: string, run: string, at: number, outcome: string, actor = "user:dana"): LogEvent => ({
    ts: T + at, kind: "decision.resolved", actor, sponsor: "user:dana", run, subject: `decision:${id}`, cost_micros: null,
    body: JSON.stringify({ decision: id, outcome, payload_digest: DIGEST, grant_rev: 3, step_up: false }),
  });

  it("reads each decision's action, tier, blast radius, digest and grant revision from the log as the room wrote them", () => {
    expect(decisions([asked("d1", "r1", 1)], roster)).toEqual([{
      id: "d1", run: "r1", agent: "agent:thrush", agentName: "Thrush", sponsor: "user:dana", sponsorName: "Dana",
      action: "mail.send", blastRadius: 40, reversible: false, tier: 2, payloadDigest: DIGEST, grantRev: 3,
      requestedAt: T + 1, payload: null, state: "pending", resolved: null,
    }]);
  });

  it("carries the payload that rode beside the request (issue #87)", () => {
    const payload = { doc: "d0c", update: DIGEST };
    expect(decisions([{ ...asked("d1", "r1", 1, { action: "doc.edit" }), payload }], roster)[0]).toMatchObject({ action: "doc.edit", payload });
  });

  it("closes a decision on the decision.resolved naming it, and ignores a second one", () => {
    const ds = decisions([asked("d1", "r1", 1), asked("d2", "r2", 2), resolved("d1", "r1", 3, "denied"), resolved("d1", "r1", 4, "approved"),
      resolved("d2", "r2", 5, "expired", "system:decision")], roster);
    expect(ds.map((d) => [d.id, d.state, d.resolved])).toEqual([
      ["d1", "denied", { by: "Dana", at: T + 3 }],
      ["d2", "expired", { by: "system:decision", at: T + 5 }],
    ]);
  });

  it("leaves tier and grant revision null on a request logged before the room added them", () => {
    const [d] = decisions([{ ...asked("d1", "r1", 1), body: JSON.stringify({ action: "form.publish", payload_digest: DIGEST, blast_radius: 1, reversible: true }) }], roster);
    expect(d).toMatchObject({ tier: null, grantRev: null, reversible: true, blastRadius: 1 });
  });
});

describe("lapsed grants (issue #93)", () => {
  const LARK = "agent:lark";
  const grant = (ts: number, actor: string, id: string, expires_at: number): LogEvent => ({
    ts, kind: "grant.issued", actor, run: null, subject: `grant:${id}`, cost_micros: null,
    body: JSON.stringify({ grant: id, rev: 1, principal: LARK, actions: ["run.start"], expires_at }),
  });
  const lark: Roster = { people: roster.people, agents: [{ id: LARK, name: "Lark", sponsor: "user:dana" }] };
  const T = 1_000_000;

  it("tells the sponsor once their newest grant to an agent has expired, and no one else", () => {
    const evs = [grant(T, "user:dana", "g1", T + 10)];
    expect(lapsedGrants(evs, lark, "user:dana", T + 9)).toEqual([]);
    expect(lapsedGrants(evs, lark, "user:dana", T + 10)).toEqual([{ agent: LARK, name: "Lark", lapsedAt: T + 10 }]);
    expect(lapsedGrants(evs, lark, "user:marcus", T + 10)).toEqual([]);
  });

  it("goes quiet once a fresh grant is issued, and says nothing about a revoked one", () => {
    const renewed = [grant(T, "user:dana", "g1", T + 10), grant(T + 20, "user:dana", "g2", T + 100)];
    expect(lapsedGrants(renewed, lark, "user:dana", T + 50)).toEqual([]);
    const revoked = [grant(T, "user:dana", "g1", T + 10),
      { ts: T + 5, kind: "grant.revoked", actor: "user:dana", run: null, subject: "grant:g1", cost_micros: null, body: JSON.stringify({ grant: "g1", rev: 1 }) }];
    expect(lapsedGrants(revoked, lark, "user:dana", T + 50)).toEqual([]);
  });
});


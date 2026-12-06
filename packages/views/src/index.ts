// View folds for the M1 UI: rail dots, status line, timeline lanes and run detail, all derived from the
// room's event log alone (M1 acceptance: every dot's state survives a reload because it comes from the log).
// Pure and deterministic; the caller passes `now`.
//
// Definitions (M1; revisit with real use):
// - An agent's state comes from its latest run: "needs" when its last decision.* event is decision.requested (any
//   decision.resolved ends it), else "drift" when its last drift.* event is drift.suspected, else "running" while the
//   run is started and not finished or stopped, else "idle". A paused run without a pending decision is "idle".
// - Status line: running counts running + drift; waiting counts "needs" (only the run's sponsor can decide, issue #83);
//   supervising counts the viewer's own agents (sponsor = viewer) that are not idle; spend is the sum of
//   cost_micros on events in the current UTC day. "Current" is max(now, newest event ts): the web client ticks its
//   clock every 30 s, so an event that lands between ticks still counts, and the day rolls over on it.
// - Timeline: each run is cut at its productive events. A stretch ending in output is "output"; the open tail is
//   "waiting" when paused or awaiting a decision; "running" when it holds calls but is shorter than
//   RUNNING_GRACE_MS (normal cadence between outputs); "activity" when it holds calls and is longer (ran without
//   producing); else "idle". Ticks mark tool calls inside activity stretches. Zero-length stretches are dropped.
// - Decisions (issue #85): one per decision.requested, keyed by its subject decision:<id>, closed by the
//   decision.resolved naming it. Its fields come from the requested body as the room wrote it (risk_tier and grant_rev
//   are the room's, never the agent's). Only its sponsor may act on it; the room enforces that too.
// - Stop notices (issue #50): a run.stopped whose actor is a person other than the viewer and whose sponsor is the
//   viewer tells the viewer who stopped their agent's run and why. An agent stopping its own run tells no one.
// - Lapsed grants (issue #93): an agent's grant is its newest grant.issued. When the viewer issued it, no
//   grant.revoked names it, and `now` is at or past its expires_at, the viewer is told the agent won't act until they
//   renew it. A revoked grant tells no one, since someone ended it on purpose.
import { PRODUCTIVE_KINDS } from "@workflare/drift";

export interface LogEvent {
  ts: number;
  kind: string;
  actor: string;
  run: string | null;
  /** The run's agent's sponsor, on run events; absent where the source doesn't carry it. */
  sponsor?: string | null;
  subject: string;
  body: string;
  cost_micros: number | null;
  /** Text that rode along with the event (message.posted, or a run.output reply); never in `body`. */
  text?: string;
  /** A decision.requested's payload, which rode along beside it (issue #87); never in `body`. */
  payload?: Record<string, unknown>;
}

export interface Roster {
  people: { id: string; name: string }[];
  agents: { id: string; name: string; sponsor: string }[];
}

export type AgentState = "needs" | "drift" | "running" | "idle";

const DAY = 86_400_000;
const field = (body: string, key: string): unknown => {
  try { return (JSON.parse(body) as Record<string, unknown>)[key]; } catch { return undefined; }
};
const last = <T>(xs: readonly T[], pred: (x: T) => boolean): T | undefined => {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i]!)) return xs[i];
  return undefined;
};

function latestRun(log: readonly LogEvent[], agentId: string): string | null {
  return last(log, (e) => e.kind === "run.started" && e.actor === agentId)?.run ?? null;
}

function runEvents(log: readonly LogEvent[], run: string): LogEvent[] {
  return log.filter((e) => e.run === run);
}

function runState(evs: readonly LogEvent[]): AgentState {
  if (!evs.some((e) => e.kind === "run.started")) return "idle";
  const decision = last(evs, (e) => e.kind.startsWith("decision."));
  if (decision?.kind === "decision.requested") return "needs";
  const lifecycle = last(evs, (e) => ["run.started", "run.paused", "run.resumed", "run.stopped", "run.finished"].includes(e.kind));
  if (lifecycle && ["run.stopped", "run.finished", "run.paused"].includes(lifecycle.kind)) return "idle";
  const drift = last(evs, (e) => e.kind.startsWith("drift."));
  if (drift?.kind === "drift.suspected") return "drift";
  return "running";
}

function agentState(log: readonly LogEvent[], agentId: string): AgentState {
  const run = latestRun(log, agentId);
  return run ? runState(runEvents(log, run)) : "idle";
}

export function rail(log: readonly LogEvent[], roster: Roster, _now: number) {
  return {
    people: roster.people.map((p) => ({ id: p.id, name: p.name })),
    agents: roster.agents.map((a) => ({ id: a.id, name: a.name, state: agentState(log, a.id) })),
  };
}

export function statusLine(log: readonly LogEvent[], roster: Roster, opts: { viewer: string; now: number; budget: number }) {
  const states = roster.agents.map((a) => ({ a, state: agentState(log, a.id) }));
  const now = log.reduce((m, e) => Math.max(m, e.ts), opts.now);
  const dayStart = Math.floor(now / DAY) * DAY;
  return {
    running: states.filter((x) => x.state === "running" || x.state === "drift").length,
    waiting: states.filter((x) => x.state === "needs").length,
    spentMicros: log.reduce((sum, e) => (e.ts >= dayStart && e.cost_micros ? sum + e.cost_micros : sum), 0),
    supervising: states.filter((x) => x.a.sponsor === opts.viewer && x.state !== "idle").length,
    budget: opts.budget,
  };
}

export type SegmentKind = "output" | "running" | "activity" | "waiting" | "idle";

/** An open stretch with calls but no output reads as normal work until it is this long. */
export const RUNNING_GRACE_MS = 5 * 60_000;
export interface Segment { kind: SegmentKind; from: number; to: number; ticks: number[] }

function segmentsOf(evs: readonly LogEvent[], now: number): Segment[] {
  const start = evs.find((e) => e.kind === "run.started");
  if (!start) return [];
  const end = last(evs, (e) => e.kind === "run.finished" || e.kind === "run.stopped")?.ts ?? now;
  const segs: Segment[] = [];
  let from = start.ts;
  for (const e of evs) {
    if (e.ts <= from || !PRODUCTIVE_KINDS.has(e.kind)) continue;
    segs.push({ kind: "output", from, to: e.ts, ticks: [] });
    from = e.ts;
  }
  if (end > from) {
    const tail = evs.filter((e) => e.ts > from && e.ts <= end);
    const state = runState(evs);
    const calls = tail.filter((e) => e.kind === "run.tool_called").map((e) => e.ts);
    const busy = calls.length > 0 || tail.some((e) => e.kind === "run.model_called");
    const kind: SegmentKind = state === "needs" || last(evs, (e) => e.kind === "run.paused" || e.kind === "run.resumed")?.kind === "run.paused"
      ? "waiting" : busy ? (end - from < RUNNING_GRACE_MS ? "running" : "activity") : "idle";
    segs.push({ kind, from, to: end, ticks: kind === "activity" ? calls : [] });
  }
  return segs;
}

export function timeline(log: readonly LogEvent[], roster: Roster, now: number) {
  return roster.agents.map((a) => {
    const run = latestRun(log, a.id);
    return { id: a.id, name: a.name, run, segments: run ? segmentsOf(runEvents(log, run), now) : [] };
  });
}

const nameIn = (roster: Roster, id: string) => roster.people.find((p) => p.id === id)?.name ?? roster.agents.find((a) => a.id === id)?.name ?? id;

/** The run.stopped events that tell `viewer` a person stopped a run they sponsor, oldest first. */
export function stopNotices(log: readonly LogEvent[], roster: Roster, viewer: string) {
  return log.filter((e) => e.kind === "run.stopped" && e.run !== null && e.sponsor === viewer && e.actor.startsWith("user:") && e.actor !== viewer)
    .map((e) => {
      const started = log.find((x) => x.kind === "run.started" && x.run === e.run);
      return { run: e.run!, agent: started ? nameIn(roster, started.actor) : "an agent", by: nameIn(roster, e.actor), reason: String(field(e.body, "reason") ?? ""), ts: e.ts };
    });
}

export function runDetail(log: readonly LogEvent[], roster: Roster, run: string, now: number) {
  const evs = runEvents(log, run);
  const started = evs.find((e) => e.kind === "run.started");
  const agent = roster.agents.find((a) => a.id === started?.actor);
  const sponsor = roster.people.find((p) => p.id === agent?.sponsor);
  const calls = evs.filter((e) => e.kind === "run.tool_called");
  const models = evs.filter((e) => e.kind === "run.model_called");
  const outputs = evs.filter((e) => PRODUCTIVE_KINDS.has(e.kind));
  const byDigest = new Map<string, { target: string; count: number; first: number }>();
  calls.forEach((e, i) => {
    const d = String(field(e.body, "args_digest") ?? "");
    const hit = byDigest.get(d) ?? { target: String(field(e.body, "target") ?? ""), count: 0, first: i };
    hit.count++;
    byDigest.set(d, hit);
  });
  const state = runState(evs);
  const stop = last(evs, (e) => e.kind === "run.stopped");
  const end = last(evs, (e) => e.kind === "run.finished" || e.kind === "run.stopped");
  return {
    run,
    agent: agent?.name ?? started?.actor ?? "unknown",
    sponsor: sponsor?.name ?? agent?.sponsor ?? null,
    startedAt: started?.ts ?? null,
    calls: calls.length + models.length,
    toolCalls: calls.length,
    modelCalls: models.length,
    outputs: outputs.length,
    /** The sum of reported costs; `unreportedCost` counts model calls whose cost is null, which are never guessed. */
    spentMicros: evs.reduce((sum, e) => sum + (e.cost_micros ?? 0), 0),
    unreportedCost: models.filter((e) => e.cost_micros === null).length,
    lastOutputAt: outputs.at(-1)?.ts ?? null,
    lastOutputText: outputs.at(-1)?.text ?? null,
    state,
    repeated: [...byDigest.values()].filter((r) => r.count > 1).sort((x, y) => y.count - x.count || x.first - y.first)
      .map(({ target, count }) => ({ target, count })),
    lastCalls: calls.slice(-3).reverse().map((e) => ({ ts: e.ts, tool: String(field(e.body, "tool") ?? ""), target: String(field(e.body, "target") ?? "") })),
    lastModelCalls: models.slice(-3).reverse().map((e) => ({ ts: e.ts, model: String(field(e.body, "model") ?? ""), costMicros: e.cost_micros })),
    actions: state === "idle" ? [] : (["watch", "ask", "stop"] as const),
    ended: end ? { kind: end.kind === "run.finished" ? ("finished" as const) : ("stopped" as const), at: end.ts } : null,
    stopped: stop ? { by: nameIn(roster, stop.actor), reason: String(field(stop.body, "reason") ?? ""), at: stop.ts } : null,
    asOf: now,
  };
}

export type DecisionState = "pending" | "approved" | "denied" | "expired" | "withdrawn";

export interface Decision {
  /** The decision's id: its decision.request's command_id, as in subject decision:<id>. */
  id: string;
  run: string | null;
  agent: string;
  agentName: string;
  sponsor: string | null;
  sponsorName: string | null;
  action: string;
  blastRadius: number | null;
  reversible: boolean | null;
  /** The room's risk tier; null on a request logged before the room added it. */
  tier: number | null;
  payloadDigest: string;
  /** The grant revision the agent asked under; null on a request logged before the room added it (issue #85). */
  grantRev: number | null;
  requestedAt: number;
  /** What the agent asked to act on, as it rode beside the request; null if it didn't. For doc.edit, {doc, update}. */
  payload: Record<string, unknown> | null;
  state: DecisionState;
  resolved: { by: string; at: number } | null;
}

const num = (v: unknown) => (typeof v === "number" ? v : null);

/** Every decision in the log, oldest first, with its current state. */
export function decisions(log: readonly LogEvent[], roster: Roster): Decision[] {
  const byId = new Map<string, Decision>();
  for (const e of log) {
    if (!e.subject.startsWith("decision:")) continue;
    const id = e.subject.slice("decision:".length);
    if (e.kind === "decision.requested") {
      const sponsor = e.sponsor ?? null;
      const reversible = field(e.body, "reversible");
      byId.set(id, {
        id, run: e.run, agent: e.actor, agentName: nameIn(roster, e.actor), sponsor, sponsorName: sponsor === null ? null : nameIn(roster, sponsor),
        action: String(field(e.body, "action") ?? ""), blastRadius: num(field(e.body, "blast_radius")),
        reversible: typeof reversible === "boolean" ? reversible : null, tier: num(field(e.body, "risk_tier")),
        payloadDigest: String(field(e.body, "payload_digest") ?? ""), grantRev: num(field(e.body, "grant_rev")),
        requestedAt: e.ts, payload: e.payload ?? null, state: "pending", resolved: null,
      });
    } else if (e.kind === "decision.resolved") {
      const d = byId.get(id);
      const outcome = field(e.body, "outcome");
      if (d && d.state === "pending" && (outcome === "approved" || outcome === "denied" || outcome === "expired" || outcome === "withdrawn")) {
        d.state = outcome;
        d.resolved = { by: nameIn(roster, e.actor), at: e.ts };
      }
    }
  }
  return [...byId.values()];
}

/** The agents whose newest grant `viewer` issued and has now lapsed, in the order those grants were issued. */
export function lapsedGrants(log: readonly LogEvent[], roster: Roster, viewer: string, now: number) {
  const newest = new Map<string, LogEvent>();
  const revoked = new Set<unknown>();
  for (const e of log) {
    const principal = e.kind === "grant.issued" ? field(e.body, "principal") : undefined;
    if (typeof principal === "string") { newest.delete(principal); newest.set(principal, e); }
    if (e.kind === "grant.revoked") revoked.add(field(e.body, "grant"));
  }
  return [...newest].flatMap(([agent, e]) => {
    const expires = field(e.body, "expires_at");
    if (e.actor !== viewer || typeof expires !== "number" || now < expires || revoked.has(field(e.body, "grant"))) return [];
    return [{ agent, name: nameIn(roster, agent), lapsedAt: expires }];
  });
}

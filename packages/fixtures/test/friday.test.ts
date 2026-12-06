import { describe, expect, it } from "vitest";
import { evaluate, initialState, scoreRun, type DriftState } from "@workflare/drift";
import { AGENT_BODIES, COMMAND_EVENTS, isAgentCommand, type AgentCommand } from "@workflare/events";
import { friday, runEvents, timeline, MIN } from "../src/index.ts";

const s = friday();
const agent = (name: string) => s.agents.find((a) => a.name === name)!;

/** Evaluate one run every 60 s over [1, untilMin], the way RoomDO will. */
function flagsFor(name: string, untilMin: number) {
  const evs = runEvents(s, agent(name).run);
  let state: DriftState = initialState();
  const emitted: { minute: number; kind: string }[] = [];
  for (let m = 1; m <= untilMin; m++) {
    const now = s.start_ts + m * MIN;
    const r = evaluate(state, evs.filter((e) => e.ts <= now), now);
    state = r.state;
    if (r.emit) emitted.push({ minute: m, kind: r.emit.kind });
  }
  return emitted;
}

describe("Friday 3:42pm fixture", () => {
  it("gives Rook the plan's shape: 23 tool calls, the lockfile read three times, no output, $4.10", () => {
    const evs = runEvents(s, agent("Rook").run);
    const calls = evs.filter((e) => e.kind === "run.tool_called");
    expect(calls).toHaveLength(23);
    expect(calls.filter((e) => JSON.parse(e.body).target === "package-lock.json")).toHaveLength(3);
    expect(evs.some((e) => ["run.output", "message.posted", "proposal.created", "artifact.versioned"].includes(e.kind))).toBe(false);
    expect(evs.reduce((sum, e) => sum + (e.cost_micros ?? 0), 0)).toBe(4_100_000);
    expect(Math.max(...evs.map((e) => e.ts)) - s.start_ts).toBeLessThanOrEqual(18 * MIN);
  });

  it("scores Rook at 0.64 at 3:42pm, as the plan works it", () => {
    const { score, signals } = scoreRun(runEvents(s, agent("Rook").run), s.start_ts + 18 * MIN);
    expect(signals).toEqual({ noOutput: 1, repetition: 0.3, cost: 1, errorLoop: 0 });
    expect(score).toBeCloseTo(0.64, 10);
  });

  it("drives the drift scorer to flag Rook by minute 15, and never Heron or Wren", () => {
    const rook = flagsFor("Rook", 18);
    expect(rook.map((e) => e.kind)).toEqual(["drift.suspected"]);
    expect(rook[0]!.minute).toBeLessThanOrEqual(15);
    expect(flagsFor("Heron", 18)).toEqual([]);
    expect(flagsFor("Wren", 18)).toEqual([]);
  });

  it("parks Kestrel and Thrush on decisions, Thrush's to 40 client contacts and irreversible", () => {
    const decisions = s.steps.filter((st) => st.cmd.kind === "decision.request");
    expect(decisions.map((d) => [s.agents.find((a) => a.id === d.actor)!.name, d.cmd.body])).toEqual([
      ["Kestrel", expect.objectContaining({ action: "form.publish", blast_radius: 1, reversible: true })],
      ["Thrush", expect.objectContaining({ action: "mail.send", blast_radius: 40, reversible: false })],
    ]);
    // The request itself pauses the run (issue #83), so it is each run's last event, and it carries a payload to approve.
    for (const name of ["Kestrel", "Thrush"]) expect(runEvents(s, agent(name).run).at(-1)!.kind).toBe("decision.requested");
    expect(decisions.every((d) => d.payload !== undefined)).toBe(true);
    expect(s.steps.filter((st) => st.payload !== undefined)).toEqual(decisions);
  });

  it("is well formed: ordered steps, declared actors, agents only in their own run, known commands", () => {
    const ids = new Set([...s.people.map((p) => p.id), ...s.agents.map((a) => a.id)]);
    expect(s.people.map((p) => p.name)).toEqual(["Schmug", "Dana", "Priya", "Marcus"]);
    expect(s.agents.map((a) => a.name)).toEqual(["Kestrel", "Thrush", "Wren", "Heron", "Rook"]);
    for (const a of s.agents) expect(s.people.map((p) => p.id)).toContain(a.sponsor);
    s.steps.forEach((st, i) => {
      expect(ids.has(st.actor)).toBe(true);
      expect(COMMAND_EVENTS[st.cmd.kind]).toBeDefined();
      if (i > 0) expect(st.at).toBeGreaterThanOrEqual(s.steps[i - 1]!.at);
      if (st.actor.startsWith("agent:")) expect(st.run).toBe(s.agents.find((a) => a.id === st.actor)!.run);
    });
  });

  it("sends only agent commands RoomDO accepts, with bodies that pass their kind's schema (issue #34)", () => {
    for (const st of s.steps.filter((x) => x.actor.startsWith("agent:"))) {
      expect(isAgentCommand(st.cmd.kind)).toBe(true);
      expect(AGENT_BODIES[st.cmd.kind as AgentCommand]?.safeParse(st.cmd.body).success, `${st.cmd.kind} ${JSON.stringify(st.cmd.body)}`).toBe(true);
    }
  });

  it("replays on an accelerated clock", () => {
    const t = timeline(s, { startAt: 1_000, speed: 60 });
    expect(t.at(-1)!.due).toBe(1_000 + s.steps.at(-1)!.at / 60);
    expect(t.every((x, i) => i === 0 || x.due >= t[i - 1]!.due)).toBe(true);
  });
});

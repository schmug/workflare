import { describe, expect, it } from "vitest";
import { DEFAULTS, evaluate, initialState, scoreRun, step, type DriftState, type RunEvent } from "../src/index.ts";

const MIN = 60_000;
const T0 = 1_790_000_000_000;
const at = (m: number) => T0 + Math.round(m * MIN);
const started = (): RunEvent => ({ kind: "run.started", ts: at(0), body: "{}", cost_micros: null });
const call = (m: number, digest: string): RunEvent => ({ kind: "run.tool_called", ts: at(m), body: JSON.stringify({ tool: "read", args_digest: digest }), cost_micros: null });
const ret = (m: number, ok: boolean): RunEvent => ({ kind: "run.tool_returned", ts: at(m), body: JSON.stringify({ ok }), cost_micros: null });
const model = (m: number, usd: number): RunEvent => ({ kind: "run.model_called", ts: at(m), body: "{}", cost_micros: Math.round(usd * 1e6) });
const output = (m: number): RunEvent => ({ kind: "run.output", ts: at(m), body: "{}", cost_micros: null });

/** Rook: a tool call every 45 s, re-reading package-lock.json every third call, $0.23/min, no output. */
function rook(untilMin: number): RunEvent[] {
  const evs: RunEvent[] = [started()];
  for (let i = 0; i * 0.75 <= untilMin; i++) evs.push(call(i * 0.75, i > 0 && i % 3 === 0 ? "lockfile" : i === 1 ? "lockfile" : `d${i}`));
  for (let m = 1; m <= untilMin; m++) evs.push(model(m, 0.23));
  return evs.sort((a, b) => a.ts - b.ts);
}

/** Runs the 60 s evaluation loop over [1, untilMin] and returns what it emitted, by minute. */
function loop(events: RunEvent[], untilMin: number) {
  let state: DriftState = initialState();
  const emitted: { minute: number; kind: string; score: number }[] = [];
  let maxScore = 0;
  for (let m = 1; m <= untilMin; m++) {
    const r = evaluate(state, events.filter((e) => e.ts <= at(m)), at(m));
    state = r.state;
    maxScore = Math.max(maxScore, r.score);
    if (r.emit) emitted.push({ minute: m, kind: r.emit.kind, score: r.emit.body.score });
  }
  return { emitted, maxScore };
}

describe("scoreRun", () => {
  it("scores the plan's Rook example at minute 18 as 0.35 + 0.09 + 0.20 = 0.64", () => {
    const evs: RunEvent[] = [started()];
    const digests = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "a", "b", "c"];
    digests.forEach((d, i) => evs.push(call(i * 0.75, d)));
    evs.push(model(17, 4.1));
    const { score, signals } = scoreRun(evs, at(18));
    expect(signals).toEqual({ noOutput: 1, repetition: 0.3, cost: 1, errorLoop: 0 });
    expect(score).toBeCloseTo(0.64, 10);
  });

  it("measures no-output and cost from the last productive event, not from activity", () => {
    const evs = [started(), model(5, 1.5), output(10), call(12, "x"), model(14, 0.5)];
    const { signals } = scoreRun(evs, at(16));
    expect(signals.noOutput).toBeCloseTo(6 / 15, 10);
    expect(signals.cost).toBeCloseTo(0.25, 10);
  });

  it("counts only the trailing run of failed tool returns as an error loop", () => {
    const evs = [started(), ret(1, false), ret(2, false), ret(3, false), ret(4, true), ret(5, false), ret(6, false)];
    expect(scoreRun(evs, at(7)).signals.errorLoop).toBeCloseTo(2 / 5, 10);
  });
});

describe("hysteresis", () => {
  it("flags only after two evaluations at or above 0.6, and clears below 0.35", () => {
    let s = initialState();
    const seq = [0.7, 0.5, 0.65, 0.61, 0.62, 0.4, 0.34];
    const out = seq.map((score) => { const r = step(s, { score, productiveSinceLastEval: false }); s = r.state; return r.emit; });
    expect(out).toEqual([null, null, null, "drift.suspected", null, null, "drift.cleared"]);
  });

  it("clears a flagged run on any productive event, whatever the score", () => {
    const flagged: DriftState = { flagged: true, highStreak: 2, lastEvalAt: at(10) };
    expect(step(flagged, { score: 0.9, productiveSinceLastEval: true }).emit).toBe("drift.cleared");
  });
});

describe("evaluate over the fixture shapes", () => {
  it("flags Rook once, between minutes 12 and 15 of its no-output stretch", () => {
    const { emitted } = loop(rook(18), 18);
    expect(emitted.map((e) => e.kind)).toEqual(["drift.suspected"]);
    expect(emitted[0]!.minute).toBeGreaterThanOrEqual(12);
    expect(emitted[0]!.minute).toBeLessThanOrEqual(15);
    expect(emitted[0]!.score).toBeGreaterThanOrEqual(DEFAULTS.flagAt);
  });

  it("clears Rook within one evaluation of it producing output", () => {
    const evs = [...rook(19), output(19.5)];
    const { emitted } = loop(evs, 20);
    expect(emitted.map((e) => [e.kind, e.minute]).at(-1)).toEqual(["drift.cleared", 20]);
  });

  it("never flags Heron, who produces a slide every 3 minutes, over 30 minutes", () => {
    const evs: RunEvent[] = [started()];
    for (let m = 0.5; m <= 30; m += 0.5) evs.push(call(m, `h${m}`));
    for (let m = 1; m <= 30; m++) evs.push(model(m, 0.05));
    for (let m = 3; m <= 30; m += 3) evs.push(output(m));
    const { emitted, maxScore } = loop(evs.sort((a, b) => a.ts - b.ts), 30);
    expect(emitted).toEqual([]);
    expect(maxScore).toBeLessThan(0.1);
  });
});

describe("paused time (issue #72)", () => {
  const paused = (m: number): RunEvent => ({ kind: "run.paused", ts: at(m), body: "{}", cost_micros: null });
  const asked = (m: number): RunEvent => ({ kind: "decision.requested", ts: at(m), body: "{}", cost_micros: null });
  const resumed = (m: number): RunEvent => ({ kind: "run.resumed", ts: at(m), body: "{}", cost_micros: null });
  // Spend and a repeated call before the pause; alone they score 0.20 + 0.15, under flagAt.
  const before = (): RunEvent[] => [started(), call(0.2, "x"), call(0.4, "x"), model(0.5, 4.1)];

  it("doesn't count time spent paused toward no-output", () => {
    for (const pause of [paused, asked]) {
      const evs = [...before(), pause(1), resumed(21)];
      expect(scoreRun(evs, at(22)).signals.noOutput).toBeCloseTo(2 / 15, 6);
    }
  });

  it("doesn't flag a run on its first evaluation after a pause longer than noOutputMs", () => {
    const evs = [...before(), asked(1), resumed(21)];
    // One high evaluation already counted before the pause; a second would flag it.
    const r = evaluate({ flagged: false, highStreak: 1, lastEvalAt: at(1) }, evs, at(22));
    expect(r.emit).toBeNull();
    expect(r.score).toBeLessThan(DEFAULTS.flagAt);
  });

  it("counts every pause after the last output, and only the part after it", () => {
    const evs = [started(), paused(1), resumed(4), output(5), paused(6), resumed(8), paused(9), resumed(10)];
    // Since the output at 5: 7 minutes, of which 3 paused.
    expect(scoreRun(evs, at(12)).signals.noOutput).toBeCloseTo(4 / 15, 6);
  });
});
